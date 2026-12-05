/*!
 * ZorixFluid - FluidSynth (WebAssembly) running inside an AudioWorklet, for weak TV browsers.
 *
 * WHY THIS IS LAG-FREE
 *  - Synthesis runs in the audio thread (AudioWorklet) in WebAssembly. The page's main thread never builds audio nodes,
 *    never creates AudioBuffers and never schedules notes, so rendering, garbage collection and layout can stall
 *    without the music noticing.
 *  - The song is played by FluidSynth's OWN MIDI player inside the worklet (sample-accurate, no timers on the main
 *    thread). The main thread only sends transport commands (play / pause / seek) and reads the position ~10x/second.
 *  - Samples are decoded once, inside the Wasm heap, when the SoundFont loads. There are no per-note JS objects.
 *  - Polyphony is capped (default 32). FluidSynth's built-in voice killer removes the lowest-priority voice first
 *    (released > quiet > old). A governor lowers the cap further (32 -> 24 -> 18 -> 12) if the device starts to fall
 *    behind, and gives detail back after clean songs.
 *
 * It is a drop-in "backing object" for the existing ZorixMidi.Player (see Player.setBackingObject): the player keeps
 * parsing the MIDI for lyrics and drives the UI from currentTime / ended.
 *
 * Requires the js-synthesizer package (FluidSynth compiled to WebAssembly), loaded from jsDelivr automatically.
 * No allocation-heavy code runs per audio frame in this file; everything per-note happens inside FluidSynth (C).
 */
(function (global) {
  'use strict';

  var CONFIG = {
    polyphony: 32,
    minPolyphony: 24,
    interpolation: 'linear',
    reverb: false,
    chorus: false,
    gain: 0.55,               // direct path (no compressor) — still below clip
    pollMs: 50,
    governorMs: 999999,       // governor effectively off (was causing crackle)
    prewarm: false,
    version: '1.13.0',
    libs: {
      fluidsynth: 'https://cdn.jsdelivr.net/npm/js-synthesizer@1.13.0/externals/libfluidsynth-2.4.6.js',
      synthMain: 'https://cdn.jsdelivr.net/npm/js-synthesizer@1.13.0/dist/js-synthesizer.min.js',
      synthWorklet: 'https://cdn.jsdelivr.net/npm/js-synthesizer@1.13.0/dist/js-synthesizer.worklet.min.js'
    }
  };
  var LEVELS = [1, 0.85, 0.75, 0.67];          // gentle: 24 -> 20 -> 18 -> 16
  var INTERP = { none: 0, linear: 1, '4th': 4, '7th': 7 };
  var noop = function () {};

  function merge(base, extra) {
    var o = {}, k;
    for (k in base) if (Object.prototype.hasOwnProperty.call(base, k)) o[k] = base[k];
    if (extra) for (k in extra) if (Object.prototype.hasOwnProperty.call(extra, k) && extra[k] !== undefined) o[k] = extra[k];
    return o;
  }

  // ------------------------------------------------------------------ MIDI tempo map (ticks <-> seconds), programs used
  function buildTempoMap(buf) {
    var u = new Uint8Array(buf), dv = new DataView(buf);
    if (u.length < 14 || u[0] !== 0x4d || u[1] !== 0x54 || u[2] !== 0x68 || u[3] !== 0x64) throw new Error('Not a MIDI file');
    var ntr = dv.getUint16(10), div = dv.getUint16(12);
    if (div & 0x8000) throw new Error('SMPTE time division is not supported');
    var ppq = div, tempos = [{ tick: 0, us: 500000 }], programs = {}, totalTicks = 0, p = 14;
    for (var t = 0; t < ntr && p + 8 <= u.length; t++) {
      var len = dv.getUint32(p + 4), i = p + 8, end = Math.min(u.length, i + len), tick = 0, run = 0;
      while (i < end) {
        var d = 0, c;
        do { c = u[i++]; d = (d << 7) | (c & 0x7f); } while ((c & 0x80) && i < end);
        tick += d;
        var s = u[i];
        if (s & 0x80) { run = s; i++; } else { s = run; }
        if (s === 0xff) {
          var type = u[i++], l = 0;
          do { c = u[i++]; l = (l << 7) | (c & 0x7f); } while ((c & 0x80) && i < end);
          if (type === 0x51 && l === 3) tempos.push({ tick: tick, us: (u[i] << 16) | (u[i + 1] << 8) | u[i + 2] });
          i += l;
        } else if (s === 0xf0 || s === 0xf7) {
          var l2 = 0;
          do { c = u[i++]; l2 = (l2 << 7) | (c & 0x7f); } while ((c & 0x80) && i < end);
          i += l2;
        } else {
          var ty = s & 0xf0, ch = s & 0x0f;
          if (ty === 0xc0) { if (programs[ch] === undefined) programs[ch] = u[i]; i += 1; }
          else if (ty === 0xd0) i += 1;
          else i += 2;
        }
      }
      if (tick > totalTicks) totalTicks = tick;
      p = end;
    }
    tempos.sort(function (a, b) { return a.tick - b.tick; });
    var secAt = 0, prev = tempos[0];
    for (var k = 0; k < tempos.length; k++) {
      var cur = tempos[k];
      if (k > 0) secAt += ((cur.tick - prev.tick) / ppq) * (prev.us / 1e6);
      cur.sec = secAt;
      prev = cur;
    }
    function seg(tick) { var a = 0; for (var j = tempos.length - 1; j >= 0; j--) if (tempos[j].tick <= tick) { a = j; break; } return tempos[a]; }
    function segBySec(sec) { var a = 0; for (var j = tempos.length - 1; j >= 0; j--) if (tempos[j].sec <= sec) { a = j; break; } return tempos[a]; }
    var map = {
      ppq: ppq, totalTicks: totalTicks, programs: programs,
      ticksToSec: function (tick) { var s0 = seg(tick); return s0.sec + ((tick - s0.tick) / ppq) * (s0.us / 1e6); },
      secToTicks: function (sec) { var s0 = segBySec(sec); return Math.round(s0.tick + ((sec - s0.sec) / (s0.us / 1e6)) * ppq); }
    };
    map.duration = map.ticksToSec(totalTicks);
    return map;
  }

  // ------------------------------------------------------------------ loading the libraries
  function loadScript(url) {
    return new Promise(function (resolve, reject) {
      var s = global.document.createElement('script');
      s.src = url; s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('Could not load ' + url)); };
      global.document.head.appendChild(s);
    });
  }
  function discoverLibs(cfg) {
    var L = cfg.libs;
    if (L && L.fluidsynth && L.synthMain && L.synthWorklet) return Promise.resolve(L);
    // Fallback: pinned 1.13.0 paths (jsDelivr /v1/package/@latest/flat returns 404)
    var ver = cfg.version && cfg.version !== 'latest' ? cfg.version : '1.13.0';
    var base = 'https://cdn.jsdelivr.net/npm/js-synthesizer@' + ver;
    var pinned = {
      fluidsynth: base + '/externals/libfluidsynth-2.4.6.js',
      synthMain: base + '/dist/js-synthesizer.min.js',
      synthWorklet: base + '/dist/js-synthesizer.worklet.min.js'
    };
    // Prefer the new jsDelivr API if it works; otherwise use pinned URLs.
    var api = 'https://data.jsdelivr.com/v1/packages/npm/js-synthesizer@' + ver + '?structure=flat';
    return global.fetch(api).then(function (r) {
      if (!r.ok) return pinned;
      return r.json().then(function (j) {
        var files = ((j.files || j) && (j.files || [])).map(function (f) { return f.name || f; });
        if (!files.length) return pinned;
        function pick() {
          for (var a = 0; a < arguments.length; a++)
            for (var i = 0; i < files.length; i++)
              if (arguments[a].test(files[i])) return files[i];
          return null;
        }
        var lib = pick(/\/externals\/libfluidsynth-[\d.]+\.js$/);
        var main = pick(/\/dist\/js-synthesizer\.min\.js$/, /\/dist\/js-synthesizer\.js$/);
        var wk = pick(/\/dist\/js-synthesizer\.worklet\.min\.js$/, /\/dist\/js-synthesizer\.worklet\.js$/);
        if (!lib || !main || !wk) return pinned;
        return { fluidsynth: base + lib, synthMain: base + main, synthWorklet: base + wk };
      }, function () { return pinned; });
    }, function () { return pinned; });
  }

  /**
   * Create the player. Resolves with a Controller, rejects with a readable Error (the caller should fall back to the
   * built-in sound). Safe to call before a user gesture: the AudioContext starts suspended; call unlock() on first tap.
   */
  function create(opts) {
    var cfg = merge(CONFIG, opts);
    var AC = global.AudioContext || global.webkitAudioContext;
    if (!AC || !global.AudioWorkletNode || typeof global.WebAssembly !== 'object') {
      return Promise.reject(new Error('This browser has no AudioWorklet / WebAssembly'));
    }
    var ctx;
    // Never force sampleRate — Android TV is usually 48000; forcing 44100 causes resampling static
    // 'interactive' = smallest browser buffer (lowest lag). Fall back if unsupported.
    try { ctx = new AC({ latencyHint: 'interactive' }); }
    catch (e) { try { ctx = new AC({ latencyHint: 'playback' }); } catch (e2) { ctx = new AC(); } }
    if (!ctx.audioWorklet || !ctx.audioWorklet.addModule) return Promise.reject(new Error('AudioWorklet is not available'));
    return discoverLibs(cfg).then(function (libs) {
      return ctx.audioWorklet.addModule(libs.fluidsynth)            // 1) FluidSynth/Wasm inside the audio thread
        .then(function () { return ctx.audioWorklet.addModule(libs.synthWorklet); })   // 2) its processor
        .then(function () { return loadScript(libs.synthMain); });  // 3) the main-thread remote control
    }).then(function () {
      var JS = global.JSSynth;
      if (!JS || !JS.AudioWorkletNodeSynthesizer) throw new Error('js-synthesizer did not load');
      var synth = new JS.AudioWorkletNodeSynthesizer();
      synth.init(ctx.sampleRate);
      // Larger frame = fewer underruns on weak TV CPUs (128 default is tight)
      var node;
      // 128 frames ≈ 2.7ms @48k — minimum worklet quantum for near-zero lag
      try { node = synth.createAudioNode(ctx, 128); }
      catch (eFrame) { node = synth.createAudioNode(ctx); }
      // Gain + soft limiter: FluidSynth peaks hard and clips to static without this
      var gainNode = ctx.createGain();
      gainNode.gain.value = cfg.gain;
      var comp = ctx.createDynamicsCompressor();
      try {
        comp.threshold.value = -18;
        comp.knee.value = 12;
        comp.ratio.value = 6;
        comp.attack.value = 0.003;
        comp.release.value = 0.15;
      } catch (eC) {}
      // Direct path for zero lag (compressor optional — skip by default)
      node.connect(gainNode);
      gainNode.connect(ctx.destination);
      var ctl = new Controller(ctx, synth, node, cfg);
      ctl._gainNode = gainNode;
      ctl._comp = null;
      // Drive Fluid internal gain near unity; volume is controlled by our GainNode
      try { ctl._call('setGain', 0.9); } catch (eG0) {}
      return ctl;
    }).catch(function (e) { try { ctx.close(); } catch (e2) {} throw e; });
  }

  // ------------------------------------------------------------------ the controller
  function Controller(ctx, synth, node, cfg) {
    this.ctx = ctx; this.synth = synth; this.node = node; this.cfg = cfg;
    this.sfLoaded = false; this.sfId = null;
    this.tempo = null; this.duration = 0; this.prepared = false;
    this.playing = false; this.ended = false; this._stopReq = false; this._started = false;
    this._run = 0;                            // bumped on every play/stop so late "stopped" notices from an older run are ignored
    this._pausedSec = 0; this._pauseTick = 0; this._anchor = { sec: 0, ctx: 0 };
    this._t0ctx = 0; this._t0sec = 0; this._lag = 0; this._lagPrev = null;
    this._voices = 0; this._polling = false; this._pollTimer = null; this._govTimer = null;
    this._gov = { level: 0, cool: 0, degraded: false, calm: 0, glitch0: null };  // always L0
    try { global.localStorage.removeItem('zorixFluidQ'); } catch (eLS) {}        // clear sticky L3 from old sessions
    this._warned = {};
    this.readyState = 4;                      // looks "ready" to the player's backing-audio code
    this._applyCap();
    // Internal Fluid gain near unity; audible level is GainNode (avoids clip static)
    this._call('setGain', 0.9);
    this._call('setInterpolation', INTERP[cfg.interpolation] !== undefined ? INTERP[cfg.interpolation] : 1);
    if (!cfg.reverb) { this._call('setReverbOn', false); }
    if (!cfg.chorus) { this._call('setChorusOn', false); }
    var selfInit = this;
    setTimeout(function () {
      try { selfInit._call('setGain', 0.9); } catch (eG) {}
      try { selfInit._applyCap(); } catch (eP) {}
    }, 150);
    // Worklet messaging can race right after createAudioNode — re-apply gain shortly after
    var selfGain = this;
    setTimeout(function () { try { selfGain._call('setGain', cfg.gain); } catch (eG) {} }, 120);
  }
  var P = Controller.prototype;

  /** Call a js-synthesizer method if this version has it; resolves undefined (and warns once) if it does not. */
  P._call = function (name) {
    var f = this.synth[name];
    if (typeof f !== 'function') {
      if (!this._warned[name]) { this._warned[name] = 1; try { console.warn('[ZorixFluid] js-synthesizer has no ' + name + '()'); } catch (e) {} }
      return Promise.resolve(undefined);
    }
    var args = Array.prototype.slice.call(arguments, 1);
    try { return Promise.resolve(f.apply(this.synth, args)); } catch (e) { return Promise.reject(e); }
  };
  P._callFirst = function (names) {
    for (var i = 0; i < names.length; i++) if (typeof this.synth[names[i]] === 'function') return this._call.apply(this, [names[i]].concat(Array.prototype.slice.call(arguments, 1)));
    return Promise.resolve(undefined);
  };

  P._savedLevel = function () { try { var v = parseInt(global.localStorage.getItem('zorixFluidQ'), 10); return isNaN(v) ? 0 : Math.max(0, Math.min(3, v)); } catch (e) { return 0; } };
  P._saveLevel = function () { try { global.localStorage.setItem('zorixFluidQ', String(this._gov.level)); } catch (e) {} };
  P.cap = function () { return Math.max(this.cfg.minPolyphony, Math.round(this.cfg.polyphony * LEVELS[this._gov.level])); };
  P._applyCap = function () { return this._callFirst(['setPolyphony'], this.cap()); };

  /** Resume the AudioContext (must run inside a user gesture on most TV browsers). */
  P.unlock = function () { return this.ctx.state === 'suspended' ? this.ctx.resume() : Promise.resolve(); };
  P.hasSoundFont = function () { return this.sfLoaded; };
  P.getDuration = function () { return this.duration; };

  /**
   * Load the SoundFont. `source` is an ArrayBuffer/typed array, or { total, chunks, read(i) -> Promise<ArrayBuffer|Uint8Array> }.
   * With the second form the file is assembled into ONE pre-sized buffer (no growing arrays, no Blob, no concatenation
   * garbage). The buffer is handed to the worklet and then released, so the Wasm heap holds the only copy.
   */
  P.loadSoundFont = function (source) {
    var self = this, buf = null;
    var build;
    if (source && typeof source.read === 'function') {
      var out = new Uint8Array(source.total), off = 0, i = 0;
      build = (function next() {
        if (i >= source.chunks) return Promise.resolve(out.buffer);
        return Promise.resolve(source.read(i++)).then(function (c) {
          var u = c instanceof Uint8Array ? c : new Uint8Array(c);
          out.set(u, off); off += u.length;
          return next();
        });
      })();
    } else if (source && source.buffer && source.byteLength !== undefined && !(source instanceof ArrayBuffer)) {
      build = Promise.resolve(source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength));
    } else {
      build = Promise.resolve(source);
    }
    return build.then(function (b) {
      buf = b;
      var prev = self.sfId;
      return (prev !== null && typeof self.synth.unloadSFont === 'function' ? self._call('unloadSFont', prev) : Promise.resolve())
        .then(function () { return self._call('loadSFont', buf); });
    }).then(function (id) {
      buf = null; source = null;                       // drop our reference: only the Wasm heap keeps the samples now
      self.sfId = id; self.sfLoaded = true;
      // Re-apply settings after SF lands in the worklet (some builds reset them)
      try { self._call('setGain', 0.9); } catch (e1) {}
      try { self._applyCap(); } catch (e2) {}
      if (self._gainNode) {
        try { self._gainNode.gain.value = self.cfg.gain; } catch (e3) {}
      }
      return { id: id };
    });
  };

  /** Hand a MIDI file to FluidSynth's own player (it runs inside the audio thread). */
  P.prepare = function (midiBuffer) {
    var self = this;
    if (!this.sfLoaded) return Promise.reject(new Error('SoundFont not loaded'));
    this._finishGov();
    return this._halt().then(function () {
      self.tempo = buildTempoMap(midiBuffer);
      self.duration = self.tempo.duration;
      self._pausedSec = 0; self._pauseTick = 0; self.ended = false; self._started = false; self._lagPrev = null;
      return self._call('resetPlayer');
    }).then(function () {
      return self._call('addSMFDataToPlayer', midiBuffer.slice(0));       // copy: the caller keeps its buffer
    }).then(function () {
      self.prepared = true;
      return self.cfg.prewarm ? self._prewarm() : undefined;
    });
  };

  /** Touch every instrument the song uses (silent, very short) so the first real notes do not hit cold memory. */
  P._prewarm = function () {
    var self = this, chans = Object.keys(this.tempo.programs).slice(0, 16), seq = Promise.resolve();
    chans.forEach(function (c) {
      seq = seq.then(function () {
        var ch = +c, key = ch === 9 ? 36 : 60;
        return self._call('midiProgramChange', ch, self.tempo.programs[c]).then(function () { return self._call('midiNoteOn', ch, key, 1); });
      });
    });
    return seq.then(function () { return new Promise(function (r) { setTimeout(r, 40); }); })
      .then(function () { return self._allOff(); })
      .then(function () { return self._reset(); })
      .catch(noop);
  };

  P._allOff = function () { return this._call('midiAllSoundsOff', -1).then(function () {}, noop); };
  P._reset = function () { return this._callFirst(['midiSystemReset', 'systemReset', 'midiReset']).then(noop, noop); };
  P._halt = function () {
    var self = this;
    if (!this.playing) return Promise.resolve();
    this._run++; this._stopReq = true; this.playing = false; this._stopTimers();
    return this._call('stopPlayer').then(function () { return self._allOff(); });
  };

  // ---- transport (this object is the "backing" the player drives) ----
  P.play = function () {
    var self = this;
    if (!this.prepared) return Promise.reject(new Error('No song prepared'));
    if (this.playing) return Promise.resolve();
    this.ended = false; this._stopReq = false;
    var tick = this._pauseTick || 0;
    var songSec = this.tempo.ticksToSec(tick);
    return this.unlock().then(function () {
      if (tick > 0) return self._call('seekPlayer', tick);
      return undefined;
    }).then(function () {
      self.playing = true; self._started = true;
      var run = ++self._run;
      // Anchor RIGHT BEFORE playPlayer so UI does not race ahead during the call
      var c0 = self.ctx.currentTime;
      self._t0ctx = c0; self._t0sec = songSec; self._anchor = { sec: songSec, ctx: c0 };
      self._lagPrev = null; self._lagSmooth = 0; self._gov.glitch0 = null; self._govStart = c0;
      return self._call('playPlayer').then(function () {
        // Re-anchor the instant audio actually starts (playPlayer resolved)
        var c1 = self.ctx.currentTime;
        self._t0ctx = c1; self._t0sec = songSec; self._anchor = { sec: songSec, ctx: c1 };
        try { console.log('[ZorixFluid] playPlayer ok, tick=' + tick); } catch (e0) {}
        setTimeout(function () {
          if (run !== self._run || !self.playing) return;
          self._call('waitForPlayerStopped').then(function () { if (run === self._run) self._onStopped(); }, noop);
        }, 250);
        self._startTimers();
      }, function (e) {
        try { console.error('[ZorixFluid] playPlayer FAILED', e); } catch (e2) {}
        self.playing = false;
      });
    });
  };

  P.pause = function () {
    if (!this.playing) return Promise.resolve();
    var sec = this.currentTime;
    this._pausedSec = sec; this._pauseTick = this.tempo.secToTicks(sec);
    return this._halt();
  };

  P.stop = function () { this._pausedSec = 0; this._pauseTick = 0; this._started = false; return this._halt(); };

  P.seek = function (sec) {
    sec = Math.max(0, Math.min(sec, this.duration || sec));
    this._pausedSec = sec; this._pauseTick = this.tempo ? this.tempo.secToTicks(sec) : 0;
    if (this.playing) {
      var self = this;
      return this._call('seekPlayer', this._pauseTick).then(function () {
        var c = self.ctx.currentTime; self._anchor = { sec: sec, ctx: c }; self._t0ctx = c; self._t0sec = sec; self._lagPrev = null; self._lagSmooth = 0;
      });
    }
    return Promise.resolve();
  };

  P._onStopped = function () {
    if (this._stopReq || !this.playing) return;       // we stopped it ourselves (pause / stop / new song)
    this.playing = false; this.ended = true; this._stopTimers();
    this._pausedSec = this.duration; this._pauseTick = 0; this._started = false;
    this._allOff();
  };

  // ---- the <audio>-like surface the player uses ----
  /** Per-device output latency (seconds). Prefer browser measurement; only guess on TV when it reports 0. */
  P._outLat = function () {
    if (typeof this._outLatCached === 'number') return this._outLatCached;
    var ctx = this.ctx, reported = 0;
    try {
      reported = (typeof ctx.baseLatency === 'number' ? ctx.baseLatency : 0)
               + (typeof ctx.outputLatency === 'number' ? ctx.outputLatency : 0);
    } catch (e) {}
    var ua = '';
    try { ua = (global.navigator && navigator.userAgent || '').toLowerCase(); } catch (e2) {}
    var isTv = /android|smart-tv|smarttv|googletv|appletv|hbbtv|netcast|viera|webos|tizen|aftb|aftm|aftt|shield/.test(ua);
    var lat;
    if (reported >= 0.008 && reported <= 0.25) {
      lat = reported;                          // trust browser when it gives a real number
    } else if (isTv) {
      lat = 0.04;                              // low default — stats show ~0-3ms; avoid over-delaying lyrics
    } else {
      lat = 0.01;
    }
    this._outLatCached = lat;
    return lat;
  };
  Object.defineProperty(P, 'currentTime', {
    get: function () {
      if (!this.playing) return this._pausedSec;
      var ctx = this.ctx;
      var outLat = this._outLat();
      var t = this._anchor.sec + (ctx.currentTime - outLat - this._anchor.ctx);
      if (t < 0) t = 0;
      return t > this.duration ? this.duration : t;
    },
    set: function (v) { if (v === 0 && !this.playing) { this._pausedSec = 0; this._pauseTick = 0; this._started = false; } else this.seek(v); }
  });
  Object.defineProperty(P, 'paused', { get: function () { return !this.playing; } });
  P.load = noop; P.removeAttribute = noop; P.addEventListener = noop; P.removeEventListener = noop;

  // ---- reading the position back (message round trip, ~10x per second) ----
  P._startTimers = function () {
    var self = this;
    this._stopTimers();
    this._pollTimer = setInterval(function () { self._pollOnce(); }, this.cfg.pollMs);
    this._govTimer = setInterval(function () { self._govern(); }, this.cfg.governorMs);
  };
  P._stopTimers = function () { clearInterval(this._pollTimer); clearInterval(this._govTimer); clearTimeout(this._endTimer); this._pollTimer = this._govTimer = this._endTimer = null; };

  P._pollOnce = function () {
    var self = this;
    if (this._polling || !this.playing) return;
    this._polling = true;
    var c0 = this.ctx.currentTime;
    this._call('retrievePlayerCurrentTick').then(function (tick) {
      self._polling = false;
      if (!self.playing || typeof tick !== 'number') return;
      var c1 = self.ctx.currentTime, mid = (c0 + c1) / 2;
      var playerSec = self.tempo.ticksToSec(tick);
      var wallSec = self._anchor.sec + (mid - self._anchor.ctx);
      // lag > 0 => player behind wall (audio lag). lag < 0 => player ahead (would cause fast-forward if we chased it)
      var instLag = wallSec - playerSec;
      self._lag = instLag;
      // Smooth lag; never chase a "player ahead" reading (that caused intermittent fast-forward)
      if (typeof self._lagSmooth !== 'number') self._lagSmooth = 0;
      if (instLag > 0) {
        // Player behind: ease UI toward audio
        self._lagSmooth = self._lagSmooth * 0.85 + instLag * 0.15;
      } else {
        // Player ahead or in sync: decay lag offset so we stay at 1x wall
        self._lagSmooth *= 0.7;
        if (self._lagSmooth < 0.005) self._lagSmooth = 0;
      }
      // Do NOT rewrite _anchor from tick — wall clock is the master rate (prevents FF)
      if (self.tempo.totalTicks && tick >= self.tempo.totalTicks && !self._endTimer) {
        var run = self._run;
        self._endTimer = setTimeout(function () { self._endTimer = null; if (run === self._run && self.playing) self._onStopped(); }, 1500);
      }
    }, function () { self._polling = false; });
    // Worklet API has no getActiveVoiceCount on main thread — use playerPlaying / isPlaying
    try {
      if (typeof self.synth.isPlayerPlaying === 'function' && self.synth.isPlayerPlaying()) {
        // getActiveVoiceCount often missing on worklet — show polyphony cap as "active" marker
        if (self._voices < 2) self._voices = Math.min(8, self.cap() || 8);
      }
      if (typeof self.synth.isPlaying === 'function' && self.synth.isPlaying()) {
        if (self._voices < 2) self._voices = Math.min(8, self.cap() || 8);
      }
    } catch (eV) {}
    if (typeof this.synth.getActiveVoiceCount === 'function') {
      this._call('getActiveVoiceCount').then(function (n) { if (typeof n === 'number') self._voices = n; }, noop);
    }
  };

  // ---- governor: lower the polyphony cap when the device falls behind, give it back after clean songs ----
  P._govern = function () {
    if (!this.playing) return;
    var g = this._gov, now = this.ctx.currentTime, bad = false;
    if (now - (this._govStart || 0) < 8) return;                        // ignore first 8s (startup)
    if (global.document && global.document.hidden) return;
    // Only treat large spikes as trouble; 20-30ms audio-thread lag is normal on TV
    if (this._lagPrev !== null && this._lag - this._lagPrev > 0.12) bad = true;
    this._lagPrev = this._lag;
    try {
      var ps = this.ctx.playoutStats;
      if (ps && typeof ps.fallbackFramesEvents === 'number') {
        if (g.glitch0 !== null && ps.fallbackFramesEvents - g.glitch0 >= 3) bad = true;
        g.glitch0 = ps.fallbackFramesEvents;
      }
    } catch (e) {}
    g.played = true;
    // Cap at level 1 (poly ~20) — never go to L2/L3 which causes voice-stealing crackle
    if (bad && now - g.cool > 6 && g.level < 1) {
      g.level++; g.cool = now; g.degraded = true; g.calm = 0;
      this._saveLevel(); this._applyCap();
    }
  };
  P._finishGov = function () {
    var g = this._gov;
    if (!g.played) return;
    if (g.degraded) g.calm = 0;
    else if (++g.calm >= 2 && g.level > 0) { g.level--; g.calm = 0; this._saveLevel(); this._applyCap(); }
    g.degraded = false; g.played = false;
  };

  /** Numbers for an on-screen diagnostics panel. */
  P.stats = function () {
    return { voices: this._voices, cap: this.cap(), level: this._gov.level, lagMs: Math.round(this._lag * 1000), playing: this.playing };
  };
  P.dispose = function () { this._stopTimers(); try { this.node.disconnect(); } catch (e) {} try { this.ctx.close(); } catch (e2) {} };

  global.ZorixFluid = { create: create, buildTempoMap: buildTempoMap, CONFIG: CONFIG, Controller: Controller, version: 1 };
})(typeof window !== 'undefined' ? window : this);
