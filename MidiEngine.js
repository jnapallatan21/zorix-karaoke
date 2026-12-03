/**
 * Zorix MidiEngine — pure browser MIDI parse + play + lyrics (no CDN, no external APIs).
 * SMF Type 0/1, tempo map, lyric/text/KAR meta.
 * V3: SoundFont (.sf2) sample synth — program/bank select, volume/expression/pan, pitch bend,
 *     sustain pedal, reverb, drum kit, loops + envelopes. Oscillator synth stays as fallback.
 * V2: word end-times, optional singer (male/female/duet) from track/markers or LyricsJson.
 */
(function (global) {
  'use strict';

  function readVLQ(view, o) {
    var v = 0, b;
    do {
      b = view.getUint8(o.i++);
      v = (v << 7) | (b & 0x7f);
    } while (b & 0x80);
    return v;
  }

  function ticksToSeconds(tick, tempoMap, division) {
    var sec = 0, prev = 0, us = 500000, i;
    for (i = 0; i < tempoMap.length; i++) {
      var p = tempoMap[i];
      if (p.tick > tick) break;
      sec += ((p.tick - prev) / division) * (us / 1e6);
      prev = p.tick;
      us = p.us;
    }
    sec += ((tick - prev) / division) * (us / 1e6);
    return sec;
  }

  /** Fast tick→seconds converter (binary search over precomputed tempo segments). */
  function makeTickConverter(tempoMap, division) {
    var segs = [], sec = 0, prev = 0, us = 500000, i;
    for (i = 0; i < tempoMap.length; i++) {
      var p = tempoMap[i];
      sec += ((p.tick - prev) / division) * (us / 1e6);
      prev = p.tick; us = p.us;
      segs.push({ tick: p.tick, sec: sec, us: us });
    }
    return function (tick) {
      var lo = 0, hi = segs.length - 1, best = 0;
      while (lo <= hi) {
        var mid = (lo + hi) >> 1;
        if (segs[mid].tick <= tick) { best = mid; lo = mid + 1; } else hi = mid - 1;
      }
      var sg = segs[best];
      return sg.sec + ((tick - sg.tick) / division) * (sg.us / 1e6);
    };
  }

  function guessSingerFromText(s) {
    s = String(s || '').toLowerCase();
    if (!s) return '';
    if (/\b(female|woman|girl|lady|soprano|alto|she|her)\b/.test(s)) return 'female';
    if (/\b(male|man|boy|tenor|bass|baritone|he|him)\b/.test(s)) return 'male';
    if (/\b(duet|both|chorus|choir|ensemble)\b/.test(s)) return 'duet';
    return '';
  }

  /**
   * Parse ArrayBuffer → { division, format, events, tempoMap, lyrics, duration, hasWordTiming, trackSingers }
   */
  function parseMidi(buffer) {
    var view = new DataView(buffer);
    var o = { i: 0 };
    function str(n) {
      var s = '', j;
      for (j = 0; j < n; j++) s += String.fromCharCode(view.getUint8(o.i++));
      return s;
    }
    function u32() { var v = view.getUint32(o.i); o.i += 4; return v; }
    function u16() { var v = view.getUint16(o.i); o.i += 2; return v; }

    if (str(4) !== 'MThd') throw new Error('Not a Standard MIDI File (missing MThd)');
    var hdrLen = u32();
    var format = u16();
    var ntrks = u16();
    var division = u16();
    if (hdrLen > 6) o.i += hdrLen - 6;
    if (division & 0x8000) division = 480;

    var tempoMap = [{ tick: 0, us: 500000 }];
    var lyricsRaw = [];
    var trackSingers = {};
    var all = [];

    for (var t = 0; t < ntrks; t++) {
      if (o.i + 8 > view.byteLength) break;
      if (str(4) !== 'MTrk') throw new Error('Invalid MIDI track header');
      var trackLen = u32();
      var trackEnd = o.i + trackLen;
      var absTick = 0;
      var running = 0;
      try {
      while (o.i < trackEnd && o.i < view.byteLength) {
        var delta = readVLQ(view, o);
        absTick += delta;
        if (o.i >= trackEnd) break;
        var status = view.getUint8(o.i);
        if (status & 0x80) {
          running = status;
          o.i++;
        } else {
          status = running;
        }
        if (!status) break;

        if (status === 0xff) {
          var meta = view.getUint8(o.i++);
          var mlen = readVLQ(view, o);
          var mstart = o.i;
          if (meta === 0x51 && mlen === 3) {
            var us = (view.getUint8(o.i) << 16) | (view.getUint8(o.i + 1) << 8) | view.getUint8(o.i + 2);
            tempoMap.push({ tick: absTick, us: us });
          } else if (meta === 0x03 || meta === 0x01 || meta === 0x04) {
            // Track name (0x03) / text (0x01) / instrument (0x04)
            // NEVER treat title or singer/artist names as lyrics.
            var tn = '';
            for (var c0 = 0; c0 < mlen; c0++) tn += String.fromCharCode(view.getUint8(o.i + c0));
            var gs = guessSingerFromText(tn);
            if (gs) trackSingers[t] = gs;
            // Track name + instrument name are never lyrics
            // Text meta (0x01) is often title/artist — only keep short syllable-like fragments
            if (meta === 0x01 && mlen > 0 && mlen < 80) {
              var tns = String(tn || '').trim();
              var isHeader = !tns
                || /^(copyright|track\s*name|title|artist|singer|by\b|karaoke|soft\s*karaoke|sequence|instrument)\b/i.test(tns)
                || /^@|^%|^T[A-Z]:/i.test(tns)
                || /^\d{3,6}(\s+|$)/.test(tns)
                || absTick === 0  // text at the very start is almost always title/credits
                || (tns.length > 18 && !/[\/\\]/.test(tns)); // long unbroken text = title line
              if (!isHeader) {
                lyricsRaw.push({
                  tick: absTick,
                  text: tns,
                  raw: tn,
                  type: meta,
                  track: t,
                  singer: trackSingers[t] || ''
                });
              }
            }
          } else if (meta === 0x05 || meta === 0x06) {
            // Lyric (0x05) / Marker (0x06) — still skip title/artist tags
            var text = '';
            for (var c = 0; c < mlen; c++) text += String.fromCharCode(view.getUint8(o.i + c));
            var ts = String(text || '').trim();
            // A lyric event that is only a CR/LF is the file's own "new line" marker — keep it as a break.
            if (!ts && meta === 0x05 && /[\r\n]/.test(text)) {
              lyricsRaw.push({ tick: absTick, text: '/', raw: '/', type: meta, track: t, singer: trackSingers[t] || '' });
            }
            var skip = !ts
              || /^@|^%|^T[A-Z]:/i.test(ts)
              || /^(copyright|track\s*name|title|artist|singer|by\b|karaoke|soft\s*karaoke)\b/i.test(ts)
              || /^\d{3,6}\s+\S+/.test(ts)
              || (meta === 0x06 && absTick === 0 && mlen > 0);   // markers at tick 0 are the title / credits ("Title - Artist")
            if (!skip) {
              lyricsRaw.push({
                tick: absTick,
                text: ts,
                raw: text,
                type: meta,
                track: t,
                singer: trackSingers[t] || ''
              });
            }
          }
          o.i = mstart + mlen;
        } else if ((status & 0xf0) === 0xf0) {
          if (status === 0xf0 || status === 0xf7) {
            var syx = readVLQ(view, o);
            o.i += syx;
          } else if (status === 0xf2) o.i += 2;
          else if (status === 0xf3) o.i += 1;
        } else {
          var type = status & 0xf0;
          var ch = status & 0x0f;
          if (type === 0x80 || type === 0x90 || type === 0xa0 || type === 0xb0 || type === 0xe0) {
            var a = view.getUint8(o.i++);
            var b = view.getUint8(o.i++);
            if (type === 0x90 && b > 0) {
              all.push({ tick: absTick, kind: 'on', note: a, vel: b, ch: ch });
            } else if (type === 0x80 || (type === 0x90 && b === 0)) {
              all.push({ tick: absTick, kind: 'off', note: a, vel: b, ch: ch });
            } else if (type === 0xb0) {
              all.push({ tick: absTick, kind: 'cc', ctl: a, val: b, ch: ch });
            } else if (type === 0xe0) {
              all.push({ tick: absTick, kind: 'pb', val: ((b << 7) | a) - 8192, ch: ch });
            }
          } else if (type === 0xc0 || type === 0xd0) {
            var pv = view.getUint8(o.i++);
            if (type === 0xc0) all.push({ tick: absTick, kind: 'pc', prog: pv, ch: ch });
          }
        }
      }
      } catch (trackErr) { /* truncated / damaged track: keep what was parsed */ }
      o.i = trackEnd;
    }

    tempoMap.sort(function (a, b) { return a.tick - b.tick; });
    for (var si = 0; si < all.length; si++) all[si].seq = si;
    var KIND_PRI = { pc: 0, cc: 0, pb: 0, off: 1, on: 2 };
    all.sort(function (a, b) {
      return (a.tick - b.tick) || (KIND_PRI[a.kind] - KIND_PRI[b.kind]) || (a.seq - b.seq);
    });
    var conv = makeTickConverter(tempoMap, division);
    for (var ti = 0; ti < all.length; ti++) all[ti].time = conv(all[ti].tick);
    lyricsRaw.sort(function (a, b) { return a.tick - b.tick || a.track - b.track; });

    var maxTick = 0;
    for (var i = 0; i < all.length; i++) if (all[i].tick > maxTick) maxTick = all[i].tick;
    for (var j = 0; j < lyricsRaw.length; j++) if (lyricsRaw[j].tick > maxTick) maxTick = lyricsRaw[j].tick;

    var duration = ticksToSeconds(maxTick, tempoMap, division);
    var lyrics = buildLyricLines(lyricsRaw, tempoMap, division);

    return {
      format: format,
      division: division,
      tempoMap: tempoMap,
      events: all,
      lyricsRaw: lyricsRaw,
      lyrics: lyrics,
      duration: duration,
      trackSingers: trackSingers,
      hasWordTiming: lyrics.some(function (L) {
        return L.words && L.words.length > 1 && L.words.some(function (w) { return Number(w.t) > 0; });
      })
    };
  }

  /**
   * Remove section / cue markers that some karaoke MIDIs mix into the lyric stream:
   * single letters sent one per event (A,A,A  /  B,B,B  /  G,T,G,T) or as one event (AAA, GTGTGT).
   * Sing-along fillers (la la, na na, oh, ...) are kept.
   */
  function stripMarkerEvents(raw) {
    var EXC = /^(LA|NA|HA|DA|DO|OH|OO|AH|O|U|I|E|Y)$/;
    function isRep(str) {
      var m = /^([A-Z]{1,3})\1+$/.exec(str);
      return !!m && !EXC.test(m[1]);
    }
    function one(ev) { return /^[A-Z]$/.test(String(ev.text || '').trim()); }
    var drop = [], i = 0;
    while (i < raw.length) {
      if (one(raw[i])) {
        var j = i, run = '';
        while (j < raw.length && one(raw[j])) { run += String(raw[j].text).trim(); j++; }
        var k = 0;
        while (k < run.length) {
          var best = 0;
          for (var len = run.length - k; len >= 2; len--) {
            if (isRep(run.substr(k, len))) { best = len; break; }
          }
          if (best) { for (var q = 0; q < best; q++) drop[i + k + q] = true; k += best; } else k++;
        }
        i = j;
        continue;
      }
      if (isRep(String(raw[i].text || '').trim())) drop[i] = true;
      i++;
    }
    // The same short ALL-CAPS cue sent 2+ times at the same tick (e.g. GT GT GT) is a section marker, not a lyric
    var seenCue = {};
    raw.forEach(function (ev, idx) {
      var tx = String(ev.text || '').trim();
      if (/^[A-Z]{1,3}$/.test(tx) && !EXC.test(tx)) { var k = ev.tick + '|' + tx; (seenCue[k] = seenCue[k] || []).push(idx); }
    });
    Object.keys(seenCue).forEach(function (k) { if (seenCue[k].length >= 2) seenCue[k].forEach(function (ix) { drop[ix] = true; }); });
    return raw.filter(function (ev, idx) { return !drop[idx]; });
  }

  function buildLyricLines(raw, tempoMap, division) {
    if (!raw.length) return [];
    raw = stripMarkerEvents(raw);
    if (!raw.length) return [];
    var out = [];
    // Does this file mark word breaks with spaces (leading or trailing) inside its lyric events?
    var spaced = raw.some(function (ev) { return /^[ \t]|[ \t]$/.test(String(ev.raw != null ? ev.raw : '')); });
    // Some files send one whole line per event ("a few words") with no break markers at all
    var multiWord = 0;
    raw.forEach(function (ev) { if (/\S\s+\S/.test(String(ev.text || '').trim())) multiWord++; });
    var lineEvents = raw.length >= 4 && multiWord / raw.length >= 0.6;
    var explicitBreaks = 0;   // how many explicit line breaks (/, \\, newline, lone "-") the file itself contains
    var line = '';
    var lineTick = null;
    var lineSinger = '';
    var wordParts = [];

    function flush() {
      var text = String(line || '').replace(/\s+/g, ' ').trim();
      text = text.replace(/^[/\\]+/, '').trim();
      if (!text) { line = ''; lineTick = null; lineSinger = ''; wordParts = []; return; }
      if (/^@|^%|^T[A-Z]:/i.test(text)) { line = ''; lineTick = null; lineSinger = ''; wordParts = []; return; }
      // Drop title / singer / artist / credits — never show as singable lyrics
      var atStart = out.length < 4;   // credits/headers only ever appear before the first real lyrics
      if (atStart && /^(copyright|track\s*name|sequence|instrument(\s*name)?|karaoke|soft\s*karaoke|file\s*name)\b|^(title|artist|singer|by)\s*[:\-]/i.test(text)) {
        line = ''; lineTick = null; lineSinger = ''; wordParts = []; return;
      }
      // Catalog header: "000123 Title Artist"
      if (atStart && /^\d{3,6}(\s+\S+)?/.test(text) && text.length < 100 && !/[\/\\]/.test(text) && !/[.!?]$/.test(text)) {
        // pure code or code+name with no lyric punctuation → header
        if (/^\d{3,6}$/.test(text) || /^\d{3,6}\s+\S+/.test(text)) {
          line = ''; lineTick = null; lineSinger = ''; wordParts = []; return;
        }
      }
      var t0 = lineTick != null ? ticksToSeconds(lineTick, tempoMap, division) : 0;
      var words = [];
      if (wordParts.length >= 1) {
        var prevTrail = true, prevHyphen = false;
        wordParts.forEach(function (wp, wi) {
          var rawT = String(wp.text || '');
          var w = rawT.replace(/\s+/g, ' ').trim();
          if (!w) { if (/\s/.test(rawT)) prevTrail = true; return; }
          // sp = this event starts a NEW word (true) or continues the previous one (false)
          var sp = spaced ? (prevTrail || /^\s/.test(rawT)) : !prevHyphen;
          prevTrail = /\s$/.test(rawT);
          prevHyphen = /-$/.test(w);
          var wt = ticksToSeconds(wp.tick, tempoMap, division);
          var wEnd;
          if (wi + 1 < wordParts.length) {
            wEnd = ticksToSeconds(wordParts[wi + 1].tick, tempoMap, division);
          } else {
            wEnd = wt + Math.max(0.35, Math.min(1.8, w.length * 0.12));
          }
          if (wEnd <= wt) wEnd = wt + 0.25;
          words.push({
            t: wt,
            end: wEnd,
            text: w,
            sp: sp,
            singer: wp.singer || lineSinger || ''
          });
        });
      }
      var lineEnd = words.length ? words[words.length - 1].end : (t0 + 2);
      out.push({
        t: t0,
        end: lineEnd,
        text: text,
        singer: lineSinger || (words[0] && words[0].singer) || '',
        words: words
      });
      line = '';
      lineTick = null;
      lineSinger = '';
      wordParts = [];
    }

    raw.forEach(function (ev) {
      var s = String(ev.text || '');
      if (!s) return;
      if (/^[-\u2010-\u2015]{1,2}$/.test(s)) { flush(); explicitBreaks++; return; }   // lone "-" marks a new line in this style of file
      if (/^(copyright|track\s*name|sequence|instrument|karaoke|soft\s*karaoke)\b/i.test(s)) return;
      if (out.length < 4 && /^\d{3,6}\s+\S+/.test(s) && s.length < 90 && !/[\/\\]/.test(s)) return;

      var rawS = String(ev.raw != null ? ev.raw : s);
      if (/^\s*[-\u2010-\u2015](?=[A-Z])/.test(rawS)) { flush(); explicitBreaks++; rawS = rawS.replace(/^(\s*)[-\u2010-\u2015]/, '$1'); }
      var parts = rawS.split(/([/\\\r\n])/);
      for (var p = 0; p < parts.length; p++) {
        var part = parts[p];
        if (part === '/' || part === '\\' || part === '\r' || part === '\n') {
          flush();
          explicitBreaks++;
          continue;
        }
        if (!part) continue;
        if (lineTick == null) {
          lineTick = ev.tick;
          lineSinger = ev.singer || '';
        }
        line += part;
        wordParts.push({ tick: ev.tick, text: part, singer: ev.singer || lineSinger || '' });
      }
      if (lineEvents) { flush(); explicitBreaks++; }
    });
    flush();

    // Group tiny syllable events into short lines when gaps are small
    if (out.length > 1 && explicitBreaks < 3) {
      var grouped = [];
      var buf = '';
      var startT = out[0].t;
      var wbuf = [];
      var singerBuf = out[0].singer || '';
      out.forEach(function (row, i) {
        if (!buf) {
          startT = row.t;
          wbuf = [];
          singerBuf = row.singer || '';
        }
        var piece = row.text;
        var needsSpace = buf && !/\s$/.test(buf) && piece && !/^\s|^[,.';!?]/.test(piece);
        buf += (needsSpace ? ' ' : '') + piece;
        if (row.words && row.words.length) wbuf = wbuf.concat(row.words);
        else wbuf.push({ t: row.t, end: row.end || (row.t + 0.4), text: piece, singer: row.singer || '' });
        if (row.singer) singerBuf = row.singer;
        var next = out[i + 1];
        var gap = next ? (next.t - row.t) : 99;
        var soft = /[.!?…]$/.test(buf.trim());
        // Group syllables into phrase lines (not one word per row)
        if (gap > 0.85 || buf.length >= 42 || soft || !next) {
          var t = buf.replace(/\s+/g, ' ').trim();
          if (t) {
            var lend = wbuf.length ? wbuf[wbuf.length - 1].end : (startT + 2);
            grouped.push({ t: startT, end: lend, text: t, singer: singerBuf, words: wbuf.slice() });
          }
          buf = '';
          wbuf = [];
        }
      });
      if (grouped.length >= 2) out = grouped;
    }

    // Hard-wrap giant single lines; preserve relative word timing when possible
    var expanded = [];
    out.forEach(function (row) {
      var text = String(row.text || '').replace(/\s+/g, ' ').trim();
      if (!text) return;
      var wordsArr = text.split(/\s+/).filter(Boolean);
      var maxW = explicitBreaks >= 3 ? 999 : 6, maxC = explicitBreaks >= 3 ? 999 : 34;
      if (wordsArr.length <= maxW && text.length <= maxC) {
        expanded.push(row);
        return;
      }
      if (row.words && row.words.length > 1) {
        // Split existing timed words into chunks of ~6
        var chunk = [];
        row.words.forEach(function (w, wi) {
          chunk.push(w);
          if (chunk.length >= maxW || wi === row.words.length - 1) {
            expanded.push({
              t: chunk[0].t,
              end: chunk[chunk.length - 1].end,
              text: chunk.map(function (c) { return c.text; }).join(' '),
              singer: row.singer || chunk[0].singer || '',
              words: chunk.slice()
            });
            chunk = [];
          }
        });
        return;
      }
      var chunk2 = [];
      var consumed = 0;
      var t0 = row.t;
      var span = Math.max(1.2, wordsArr.length * 0.35);
      wordsArr.forEach(function (word, wi) {
        chunk2.push(word);
        var joined = chunk2.join(' ');
        if (joined.length >= 30 || chunk2.length >= 6 || wi === wordsArr.length - 1) {
          var wt = [];
          chunk2.forEach(function (cw, ci) {
            var st = t0 + (consumed + ci) / Math.max(1, wordsArr.length) * span;
            var en = t0 + (consumed + ci + 1) / Math.max(1, wordsArr.length) * span;
            wt.push({ t: st, end: en, text: cw, sp: true, singer: row.singer || '' });
          });
          expanded.push({
            t: t0 + (consumed / Math.max(1, wordsArr.length)) * span,
            end: wt[wt.length - 1].end,
            text: joined,
            singer: row.singer || '',
            words: wt
          });
          consumed += chunk2.length;
          chunk2 = [];
        }
      });
    });
    // Final pass: remove leading title / singer lines (no real lyric content)
    function isTitleOrSingerLine(row) {
      var s = String(row && row.text || '').replace(/\s+/g, ' ').trim();
      if (!s) return true;
      if (/^@|^%|^T[A-Z]:/i.test(s)) return true;
      if (/^(copyright|track\s*name|title|artist|singer|by|karaoke|soft\s*karaoke)\b/i.test(s)) return true;
      if (/^\d{3,6}(\s+|$)/.test(s)) return true;
      // Early proper-name header (singer/artist), e.g. "John Smith" or "The Beatles"
      if ((Number(row.t) || 0) < 0.5 && s.length < 36 && !/[\/\\,.!?]/.test(s)) {
        var ws = s.split(/\s+/).filter(Boolean);
        if (ws.length >= 1 && ws.length <= 3 && ws.every(function (w) { return /^[A-Z][a-zA-Z'.]*$/.test(w); })) {
          return true;
        }
      }
      // "SONG TITLE (Artist Name)" header baked into first lyric event
      if (/^.+\([^)]{2,40}\)\s*$/.test(s) && (Number(row.t) || 0) < 1.0 && s.length < 60) {
        return true;
      }
      return false;
    }
    var cleaned = (expanded.length ? expanded : out).slice();
    while (cleaned.length && isTitleOrSingerLine(cleaned[0])) cleaned.shift();
    // Also strip singer field from output lines (UI gets singer from queue, not MIDI)
    cleaned.forEach(function (row) {
      row.singer = '';
      if (row.words && row.words.length) {
        row.words.forEach(function (w) { w.singer = ''; });
      }
    });
    return cleaned;
  }

  // =====================================================================
  //  SoundFont 2 (.sf2) — parser
  //  Supports: presets/instruments/zones, global zones, key/velocity ranges,
  //  loops, volume envelope, low-pass filter, pan, tuning, exclusive classes.
  //  (SF3 / compressed fonts are not supported.)
  // =====================================================================
  var GEN_DEFAULT = {
    0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 12: 0, 45: 0, 50: 0,
    8: 13500, 9: 0, 16: 0, 17: 0,
    33: -12000, 34: -12000, 35: -12000, 36: -12000, 37: 0, 38: -12000,
    39: 0, 40: 0, 46: -1, 47: -1, 48: 0, 51: 0, 52: 0, 54: 0, 56: 100, 57: 0, 58: -1,
    5: 0, 6: 0, 7: 0, 10: 0, 11: 0, 21: -12000, 22: 0, 23: -12000, 24: 0,
    25: -12000, 26: -12000, 27: -12000, 28: -12000, 29: 0, 30: -12000
  };
  var GEN_NOT_ADDITIVE = { 41: 1, 43: 1, 44: 1, 53: 1, 54: 1, 57: 1, 58: 1, 46: 1, 47: 1,
    0: 1, 1: 1, 2: 1, 3: 1, 4: 1, 12: 1, 45: 1, 50: 1 };
  var GEN_UNSIGNED = { 41: 1, 53: 1, 54: 1, 57: 1 };

  function parseSF2(buffer) {
    var u8 = new Uint8Array(buffer);
    var dv = new DataView(buffer);
    function fcc(p) { return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]); }
    if (buffer.byteLength < 64 || fcc(0) !== 'RIFF' || fcc(8) !== 'sfbk') {
      throw new Error('Not a SoundFont 2 (.sf2) file');
    }
    var smplOff = -1, smplLen = 0, pd = {}, ver = { major: 2, minor: 0 }, bankName = '';
    var p = 12, end = Math.min(buffer.byteLength, 8 + dv.getUint32(4, true));
    while (p + 8 <= end) {
      var id = fcc(p), size = dv.getUint32(p + 4, true), body = p + 8;
      if (id === 'LIST') {
        var ltype = fcc(body), q = body + 4, qe = Math.min(body + size, buffer.byteLength);
        while (q + 8 <= qe) {
          var cid = fcc(q), csz = dv.getUint32(q + 4, true), cb = q + 8;
          if (ltype === 'INFO' && cid === 'ifil') {
            ver = { major: dv.getUint16(cb, true), minor: dv.getUint16(cb + 2, true) };
          } else if (ltype === 'INFO' && cid === 'INAM') {
            for (var k = 0; k < csz && u8[cb + k]; k++) bankName += String.fromCharCode(u8[cb + k]);
          } else if (ltype === 'sdta' && cid === 'smpl') {
            smplOff = cb; smplLen = Math.min(csz, buffer.byteLength - cb);
          } else if (ltype === 'pdta') {
            pd[cid] = { off: cb, len: Math.min(csz, buffer.byteLength - cb) };
          }
          q = cb + csz + (csz & 1);
        }
      }
      p = body + size + (size & 1);
    }
    if (ver.major >= 3) throw new Error('SF3 (compressed) soundfonts are not supported — please use a .sf2 file');
    if (smplOff < 0) throw new Error('SoundFont has no sample data (file incomplete?)');
    var need = ['phdr', 'pbag', 'pgen', 'inst', 'ibag', 'igen', 'shdr'];
    for (var ni = 0; ni < need.length; ni++) if (!pd[need[ni]]) throw new Error('SoundFont is missing the "' + need[ni] + '" table');

    var pcm;
    if ((smplOff & 1) === 0) pcm = new Int16Array(buffer, smplOff, smplLen >> 1);
    else pcm = new Int16Array(buffer.slice(smplOff, smplOff + (smplLen & ~1)));

    function nameAt(o) {
      var s = '';
      for (var i = 0; i < 20; i++) { var c = u8[o + i]; if (!c) break; s += String.fromCharCode(c); }
      return s;
    }
    function table(t, rec, fn) {
      var n = Math.floor(pd[t].len / rec), out = [];
      for (var i = 0; i < n; i++) out.push(fn(pd[t].off + i * rec));
      return out;
    }
    var phdr = table('phdr', 38, function (o) {
      return { name: nameAt(o), preset: dv.getUint16(o + 20, true), bank: dv.getUint16(o + 22, true), bag: dv.getUint16(o + 24, true) };
    });
    var pbag = table('pbag', 4, function (o) { return { gen: dv.getUint16(o, true) }; });
    var pgen = table('pgen', 4, function (o) { return { oper: dv.getUint16(o, true), lo: u8[o + 2], hi: u8[o + 3], s: dv.getInt16(o + 2, true), u: dv.getUint16(o + 2, true) }; });
    var inst = table('inst', 22, function (o) { return { name: nameAt(o), bag: dv.getUint16(o + 20, true) }; });
    var ibag = table('ibag', 4, function (o) { return { gen: dv.getUint16(o, true) }; });
    var igen = table('igen', 4, function (o) { return { oper: dv.getUint16(o, true), lo: u8[o + 2], hi: u8[o + 3], s: dv.getInt16(o + 2, true), u: dv.getUint16(o + 2, true) }; });
    var shdr = table('shdr', 46, function (o) {
      return {
        name: nameAt(o), start: dv.getUint32(o + 20, true), end: dv.getUint32(o + 24, true),
        sl: dv.getUint32(o + 28, true), el: dv.getUint32(o + 32, true), rate: dv.getUint32(o + 36, true),
        pitch: u8[o + 40], corr: dv.getInt8(o + 41), type: dv.getUint16(o + 44, true)
      };
    });

    // Split bag range into zones: { g:{oper:value}, kr:[lo,hi]|null, vr:[lo,hi]|null }
    function zones(bags, gens, from, to) {
      var out = [];
      for (var b = from; b < to; b++) {
        var gs = bags[b].gen, ge = (b + 1 < bags.length) ? bags[b + 1].gen : gens.length;
        var z = { g: {}, kr: null, vr: null };
        for (var gi = gs; gi < ge && gi < gens.length; gi++) {
          var G = gens[gi];
          if (G.oper === 43) z.kr = [G.lo, G.hi];
          else if (G.oper === 44) z.vr = [G.lo, G.hi];
          else z.g[G.oper] = GEN_UNSIGNED[G.oper] ? G.u : G.s;
        }
        out.push(z);
      }
      return out;
    }

    var nextRegionId = 0;
    var instCache = {};
    function instrumentRegions(ii) {
      if (instCache[ii]) return instCache[ii];
      var res = [];
      if (ii >= 0 && ii < inst.length - 1) {
        var zs = zones(ibag, igen, inst[ii].bag, inst[ii + 1].bag), glob = null;
        for (var z = 0; z < zs.length; z++) {
          var Z = zs[z];
          if (Z.g[53] === undefined) { if (z === 0) glob = Z; continue; }
          var g = {}, k;
          if (glob) for (k in glob.g) g[k] = glob.g[k];
          for (k in Z.g) g[k] = Z.g[k];
          res.push({ g: g, kr: Z.kr || (glob && glob.kr) || [0, 127], vr: Z.vr || (glob && glob.vr) || [0, 127] });
        }
      }
      instCache[ii] = res;
      return res;
    }

    function makeRegion(ig, pg, klo, khi, vlo, vhi) {
      var sh = shdr[ig[53]];
      if (!sh || sh.type & 0x8000 || sh.end <= sh.start) return null;
      var G = {}, k;
      for (k in GEN_DEFAULT) G[k] = GEN_DEFAULT[k];
      for (k in ig) G[k] = ig[k];
      for (k in pg) { if (!GEN_NOT_ADDITIVE[k]) G[k] = (G[k] || 0) + pg[k]; }
      var start = sh.start + G[0] + G[4] * 32768;
      var endp = sh.end + G[1] + G[12] * 32768;
      var sl = sh.sl + G[2] + G[45] * 32768;
      var el = sh.el + G[3] + G[50] * 32768;
      if (start < 0) start = 0;
      if (endp > pcm.length) endp = pcm.length;
      if (endp - start < 2) return null;
      var clampv = function (v, a, b) { return v < a ? a : (v > b ? b : v); };
      var stype = sh.type & 7;
      if (ig[17] === undefined && pg[17] === undefined) { if (stype === 4) G[17] = -500; else if (stype === 2) G[17] = 500; }
      var tcs = function (x) { return Math.pow(2, clampv(x, -12000, 8000) / 1200); };
      return {
        id: nextRegionId++,
        klo: klo, khi: khi, vlo: vlo, vhi: vhi,
        start: start, end: endp, sl: sl, el: el, rate: sh.rate || 44100,
        sampleRoot: (sh.pitch === 255 || sh.pitch > 127) ? 60 : sh.pitch,
        root: G[58], keynum: G[46], vel: G[47],
        tune: G[51] * 100 + G[52] + sh.corr, scale: G[56],
        mode: G[54] & 3,
        fc: clampv(G[8], 1500, 13500), q: clampv(G[9], 0, 960),
        pan: clampv(G[17], -500, 500),
        attn: clampv(G[48], 0, 1440),
        delay: Math.pow(2, clampv(G[33], -12000, 5000) / 1200),
        attack: Math.pow(2, clampv(G[34], -12000, 8000) / 1200),
        hold: G[35], decay: G[36], kh: G[39], kd: G[40],
        sus: clampv(G[37], 0, 1440),
        release: Math.pow(2, clampv(G[38], -12000, 8000) / 1200),
        ec: G[57] || 0,
        rev: clampv(G[16], 0, 1000),
        vibPitch: clampv(G[6], -12000, 12000), vibFreq: 8.176 * Math.pow(2, clampv(G[24], -16000, 4500) / 1200), vibDelay: tcs(G[23]),
        modLfoPitch: clampv(G[5], -12000, 12000), modLfoFc: clampv(G[10], -12000, 12000),
        modFreq: 8.176 * Math.pow(2, clampv(G[22], -16000, 4500) / 1200), modDelay: tcs(G[21]),
        menvPitch: clampv(G[7], -12000, 12000), menvFc: clampv(G[11], -12000, 12000),
        menv: { delay: tcs(G[25]), attack: tcs(G[26]), hold: tcs(G[27]), decay: tcs(G[28]), sus: clampv(G[29], 0, 1000), release: tcs(G[30]) }
      };
    }

    var presets = {}, presetCount = 0, firstDrum = null, firstMelodic = null;
    for (var pi = 0; pi < phdr.length - 1; pi++) {
      var ph = phdr[pi];
      var pzs = zones(pbag, pgen, ph.bag, phdr[pi + 1].bag), pglob = null, regions = [];
      for (var pz = 0; pz < pzs.length; pz++) {
        var PZ = pzs[pz];
        if (PZ.g[41] === undefined) { if (pz === 0) pglob = PZ; continue; }
        var pg = {}, kk;
        if (pglob) for (kk in pglob.g) pg[kk] = pglob.g[kk];
        for (kk in PZ.g) pg[kk] = PZ.g[kk];
        var pkr = PZ.kr || (pglob && pglob.kr) || [0, 127];
        var pvr = PZ.vr || (pglob && pglob.vr) || [0, 127];
        var iregs = instrumentRegions(PZ.g[41]);
        for (var ri = 0; ri < iregs.length; ri++) {
          var IR = iregs[ri];
          var klo = Math.max(IR.kr[0], pkr[0]), khi = Math.min(IR.kr[1], pkr[1]);
          var vlo = Math.max(IR.vr[0], pvr[0]), vhi = Math.min(IR.vr[1], pvr[1]);
          if (klo > khi || vlo > vhi) continue;
          var R = makeRegion(IR.g, pg, klo, khi, vlo, vhi);
          if (R) regions.push(R);
        }
      }
      if (!regions.length) continue;
      var P = { name: ph.name, bank: ph.bank, program: ph.preset, regions: regions, cache: {} };
      presets[(ph.bank << 7) | ph.preset] = P;
      presetCount++;
      if (ph.bank === 128 && !firstDrum) firstDrum = P;
      if (ph.bank !== 128 && !firstMelodic) firstMelodic = P;
    }
    if (!presetCount) throw new Error('SoundFont contains no playable presets');

    return new SoundFont({
      presets: presets, pcm: pcm, firstDrum: firstDrum, firstMelodic: firstMelodic,
      info: {
        name: bankName || 'SoundFont', presets: presetCount, samples: shdr.length - 1,
        sizeMB: Math.round(buffer.byteLength / 1048576 * 10) / 10, version: ver.major + '.' + ver.minor
      }
    });
  }

  function SoundFont(o) {
    this.presets = o.presets; this.pcm = o.pcm; this.info = o.info;
    this.firstDrum = o.firstDrum; this.firstMelodic = o.firstMelodic;
    this.bufCache = {}; this.lookup = {};
  }
  SoundFont.prototype.findPreset = function (bank, prog, drum) {
    var ck = (drum ? 'd' : 'm') + bank + ':' + prog;
    if (this.lookup.hasOwnProperty(ck)) return this.lookup[ck];
    var P = null, pr = this.presets;
    if (drum) {
      P = pr[(128 << 7) | prog] || pr[(128 << 7)] || this.firstDrum || null;
    } else {
      P = pr[(bank << 7) | prog] || pr[prog] || pr[(bank << 7)] || pr[0] || this.firstMelodic || null;
    }
    this.lookup[ck] = P;
    return P;
  };
  function presetMatch(P, key, vel) {
    var arr = P.cache[key];
    if (!arr) {
      arr = [];
      for (var i = 0; i < P.regions.length; i++) {
        var r = P.regions[i];
        if (key >= r.klo && key <= r.khi) arr.push(r);
      }
      P.cache[key] = arr;
    }
    var out = [];
    for (var j = 0; j < arr.length; j++) if (vel >= arr[j].vlo && vel <= arr[j].vhi) out.push(arr[j]);
    return out;
  }
  SoundFont.prototype.getBuffer = function (ac, r) {
    var key = r.start + ':' + r.end;
    var hit = this.bufCache[key];
    if (hit) return hit;
    var len = r.end - r.start;
    var rate = Math.max(8000, Math.min(96000, r.rate));
    var buf = ac.createBuffer(1, len, rate);
    var d = buf.getChannelData(0), pcm = this.pcm, s = r.start;
    for (var i = 0; i < len; i++) d[i] = pcm[s + i] / 32768;
    hit = { buf: buf, ratio: r.rate / rate };
    this.bufCache[key] = hit;
    return hit;
  };

  // =====================================================================
  //  Synth — SoundFont sample playback (oscillator fallback when no SF2)
  // =====================================================================
  var MAX_VOICES = 140;
  // Performance level: 0 = full, 1 = lite (phones), 2 = tv (weak Android TV / set-top boxes)
  function detectPerf() {
    try {
      var nav = navigator, ua = nav.userAgent || '';
      var tv = /\b(TV|BRAVIA|AFT[A-Z0-9]*|Large Screen|SMART-TV|SmartTV|Tizen|Web0S|WebOS|CrKey|HbbTV|SHIELD|MiBOX|Mi Box|Hisense|VIDAA|NetCast|AndroidTV)\b/i.test(ua);
      var android = /Android/i.test(ua);
      var big = (window.screen && Math.max(screen.width, screen.height) >= 1280);
      if (tv || (android && big && !(nav.maxTouchPoints > 0))) return 2;
      var mobile = /Android|iPhone|iPad|iPod|Mobile|Silk/i.test(ua) || (nav.maxTouchPoints > 1 && /Macintosh/.test(ua));
      var mem = nav.deviceMemory || 8;
      return (mobile || mem <= 2) ? 1 : 0;
    } catch (e) { return 0; }
  }
  var PERF_AUTO = detectPerf(), PERF = PERF_AUTO;

  function makeReverbIR(ac, seconds) {
    var rate = ac.sampleRate, len = Math.floor(rate * seconds);
    var ir = ac.createBuffer(2, len, rate);
    for (var c = 0; c < 2; c++) {
      var d = ir.getChannelData(c);
      for (var i = 0; i < len; i++) {
        var x = i / len;
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - x, 3.2);
      }
    }
    return ir;
  }

  function setPerfLevel(level) {
    PERF = (level === 'auto' || level == null) ? PERF_AUTO : Math.max(0, Math.min(2, level | 0));
    if (global.ZorixMidi) global.ZorixMidi.lite = PERF >= 1;
  }

  // Smoothness governor levels. 0 = full quality. Each step removes work that is hardest on a weak device:
  //   1 no vibrato/mod-LFO nodes, 80 voices   2 + no reverb, 48 voices   3 + no per-voice filter/panning, 28 voices
  var Q_VOICES = [MAX_VOICES, 80, 48, 28];
  function baseQuality() { return PERF >= 1 ? 1 : 0; }
  function savedQuality() {
    try { var v = parseInt(localStorage.getItem('zorixQ'), 10); return isNaN(v) ? 0 : Math.max(0, Math.min(3, v)); } catch (e) { return 0; }
  }
  function saveQuality(q) { try { localStorage.setItem('zorixQ', String(q)); } catch (e) {} }

  function Synth(ac) {
    this.ac = ac;
    this.volume = 0.8;
    this.perf = PERF;
    this.lite = false;            // full-quality audio on every device (performance levels only change scheduling + visuals)
    this.tv = false;
    this.maxVoices = MAX_VOICES;
    this.q = 0;
    this.noReverb = false;
    this.sf = null;
    this.useSF = true;
    this.voices = [];
    this.osc = {};
    var self = this;

    this.master = ac.createGain();
    this.master.gain.value = this.volume;
    this.comp = ac.createDynamicsCompressor();
    try {
      this.comp.threshold.value = -8; this.comp.knee.value = 14;
      this.comp.ratio.value = 3; this.comp.attack.value = 0.004; this.comp.release.value = 0.2;
    } catch (e) {}
    this.bus = ac.createGain();
    this.bus.connect(this.comp);
    this.comp.connect(this.master);
    this.master.connect(ac.destination);

    this.reverb = null;
    {                                                   // convolution reverb (the governor can switch it off per note, live)
      this.reverb = ac.createConvolver();
      try { this.reverb.buffer = makeReverbIR(ac, 2.1); } catch (e) {}
      this.revOut = ac.createGain();
      this.revOut.gain.value = 1.6;
      this.reverb.connect(this.revOut);
      this.revOut.connect(this.bus);
    }

    this.ch = [];
    for (var i = 0; i < 16; i++) {
      var inp = ac.createGain();
      var pan = (ac.createStereoPanner && !this.tv) ? ac.createStereoPanner() : null;
      var send = ac.createGain();
      send.gain.value = 0;
      if (pan) { inp.connect(pan); pan.connect(this.bus); pan.connect(send); }
      else { inp.connect(this.bus); inp.connect(send); }
      if (this.reverb) send.connect(this.reverb);
      this.ch.push({ inp: inp, pan: pan, send: send });
    }
    this.resetChannels();
    this.setQuality(Math.max(baseQuality(), savedQuality()));
  }

  /** Live quality step (0 full ... 3 lightest). Affects notes started from now on. */
  Synth.prototype.setQuality = function (level) {
    level = Math.max(0, Math.min(3, level | 0));
    this.q = level;
    this.lite = level >= 1;
    this.noReverb = level >= 2;
    this.tv = level >= 3;
    this.maxVoices = Q_VOICES[level];
  };

  Synth.prototype.resetChannels = function () {
    var t = this.ac.currentTime;
    this.allOff(true);
    this.state = [];
    for (var i = 0; i < 16; i++) {
      this.state.push({
        prog: 0, bank: 0, vol: 100, expr: 127, pan: 64, rev: 40, sustain: false,
        bend: 0, bendRange: 2, bendCents: 0, rpnM: 127, rpnL: 127, preset: null, held: []
      });
      this._applyStrip(i, t, true);
    }
  };

  Synth.prototype._applyStrip = function (c, t, now) {
    var st = this.state[c], strip = this.ch[c];
    var v = Math.pow(st.vol / 127, 2) * Math.pow(st.expr / 127, 2);
    try {
      if (now) {
        strip.inp.gain.setValueAtTime(v, t);
        if (strip.pan) strip.pan.pan.setValueAtTime((st.pan - 64) / 64, t);
      } else {
        strip.inp.gain.setTargetAtTime(v, t, 0.012);
        if (strip.pan) strip.pan.pan.setTargetAtTime(Math.max(-1, Math.min(1, (st.pan - 64) / 64)), t, 0.012);
      }
    } catch (e) {}
  };

  Synth.prototype.setSoundFont = function (sf) { this.sf = sf; for (var i = 0; i < 16; i++) if (this.state) this.state[i].preset = null; };
  Synth.prototype.setUseSoundFont = function (on) { this.useSF = !!on; };
  Synth.prototype.setVolume = function (v) {
    this.volume = Math.max(0, Math.min(1.5, v));
    this.master.gain.setTargetAtTime(this.volume, this.ac.currentTime, 0.02);
  };
  Synth.prototype.setReverb = function (v) {
    if (!this.revOut) return;
    this.revOut.gain.setTargetAtTime(Math.max(0, Math.min(3, v)), this.ac.currentTime, 0.05);
  };

  Synth.prototype.program = function (c, p) {
    var st = this.state[c]; st.prog = p & 127; st.preset = null;
  };
  Synth.prototype.bend = function (c, val, t) {
    var st = this.state[c];
    st.bend = val;
    st.bendCents = (val / 8192) * st.bendRange * 100;
    for (var i = 0; i < this.voices.length; i++) {
      var v = this.voices[i];
      if (v.ch === c && !v.dead) { try { v.src.detune.setValueAtTime(st.bendCents, t); } catch (e) {} }
    }
  };
  Synth.prototype.cc = function (c, n, val, t) {
    var st = this.state[c];
    switch (n) {
      case 0: st.bank = val; st.preset = null; break;
      case 7: st.vol = val; this._applyStrip(c, t); break;
      case 10: st.pan = val; this._applyStrip(c, t); break;
      case 11: st.expr = val; this._applyStrip(c, t); break;
      case 91: st.rev = val; break;
      case 101: st.rpnM = val; break;
      case 100: st.rpnL = val; break;
      case 6: if (st.rpnM === 0 && st.rpnL === 0) { st.bendRange = Math.max(1, Math.min(24, val)); this.bend(c, st.bend, t); } break;
      case 64:
        var down = val >= 64;
        if (st.sustain && !down) {
          var h = st.held; st.held = [];
          for (var i = 0; i < h.length; i++) this._release(h[i], t);
          this._releaseOsc(c, t);
        }
        st.sustain = down;
        break;
      case 120: this.channelOff(c, true); break;
      case 123: this.channelOff(c, false, t); break;
      case 121: st.expr = 127; st.bend = 0; st.bendCents = 0; st.sustain = false; this._applyStrip(c, t); break;
    }
  };
  Synth.prototype.channelOff = function (c, fast, t) {
    t = t || this.ac.currentTime;
    for (var i = 0; i < this.voices.length; i++) {
      if (this.voices[i].ch === c) this._release(this.voices[i], t, fast);
    }
    this.state[c].held = [];
    var k;
    for (k in this.osc) if (this.osc.hasOwnProperty(k) && this.osc[k].ch === c) this._oscStop(k, t, fast);
  };

  Synth.prototype.noteOn = function (note, vel, c, t) {
    var st = this.state[c];
    t = Math.max(t || 0, this.ac.currentTime);
    var drum = (c === 9);
    var P = null;
    if (this.sf && this.useSF) {
      P = st.preset || (st.preset = this.sf.findPreset(st.bank, st.prog, drum));
    }
    var regs = P ? presetMatch(P, note, vel) : [];
    if (!regs.length) { this._oscOn(note, vel, c, t); return; }

    // Same key re-struck without note-off: let the old one ring out
    for (var i = 0; i < this.voices.length; i++) {
      var o = this.voices[i];
      if (o.ch === c && o.note === note && !o.released) this._release(o, t);
    }
    for (var ri = 0; ri < regs.length; ri++) {
      var r = regs[ri];
      if (r.ec) {
        for (var j = 0; j < this.voices.length; j++) {
          var ov = this.voices[j];
          if (ov.ch === c && ov.ec === r.ec && !ov.released) this._release(ov, t, true);
        }
      }
      this._start(c, st, note, vel, r, t);
    }
  };

  Synth.prototype._start = function (c, st, note, vel, r, t) {
    var ac = this.ac, sb;
    try { sb = this.sf.getBuffer(ac, r); } catch (e) { return; }
    if (!sb) return;
    var v0 = r.vel >= 0 ? r.vel : vel;
    var amp = Math.pow(v0 / 127, 2) * Math.pow(10, -r.attn / 200);
    if (amp < 0.0004) return;

    var activeN = 0;
    for (var q = 0; q < this.voices.length; q++) if (!this.voices[q].released && !this.voices[q].dead) activeN++;
    if (activeN >= this.maxVoices) {
      for (var s = 0; s < this.voices.length; s++) {
        if (!this.voices[s].released && !this.voices[s].dead) { this._release(this.voices[s], t, true); break; }
      }
    }

    var key = r.keynum >= 0 ? r.keynum : note;
    var root = r.root >= 0 ? r.root : r.sampleRoot;
    var cents = (key - root) * r.scale + r.tune;

    var src = ac.createBufferSource();
    src.buffer = sb.buf;
    src.playbackRate.value = Math.pow(2, cents / 1200) * sb.ratio;
    try { src.detune.value = st.bendCents; } catch (e) {}
    if ((r.mode === 1 || r.mode === 3) && r.el - r.sl > 8) {
      var br = sb.buf.sampleRate;
      var ls = (r.sl - r.start) / br, le = (r.el - r.start) / br;
      if (ls >= 0 && le > ls && le <= sb.buf.duration + 0.0001) {
        src.loop = true; src.loopStart = ls; src.loopEnd = le;
      }
    }

    var node = src, filter = null;
    if (this.tv ? false : (this.lite ? (r.fc < 9000) : (r.fc < 13300 || r.modLfoFc || r.menvFc))) {
      filter = ac.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = Math.min(ac.sampleRate * 0.45, 8.176 * Math.pow(2, r.fc / 1200));
      filter.Q.value = Math.max(0, Math.min(30, r.q / 10));
      src.connect(filter); node = filter;
    }
    var g = ac.createGain();
    node.connect(g);
    var out = g, pan = null;
    if (ac.createStereoPanner && !this.tv && Math.abs(r.pan) > 4) {
      pan = ac.createStereoPanner();
      pan.pan.value = Math.max(-1, Math.min(1, r.pan / 500));
      g.connect(pan); out = pan;
    }
    out.connect(this.ch[c].inp);

    // Vibrato / modulation LFOs and modulation envelope (pitch + filter)
    var aux = [], menv = null, rs = null;
    var addLfo = function (freq, delay, target, cents) {
      var o = ac.createOscillator();
      o.type = 'triangle'; o.frequency.value = freq;
      var lg = ac.createGain();
      lg.gain.setValueAtTime(0, t);
      lg.gain.setValueAtTime(0, t + delay);
      lg.gain.linearRampToValueAtTime(cents, t + delay + 0.08);
      o.connect(lg); lg.connect(target); o.start(t);
      aux.push(o);
    };
    try {
      if (this.lite) { /* skip vibrato / mod-LFO / mod-envelope nodes on phones */ }
      else {
      if (r.vibPitch) addLfo(r.vibFreq, r.vibDelay, src.detune, r.vibPitch);
      if (r.modLfoPitch) addLfo(r.modFreq, r.modDelay, src.detune, r.modLfoPitch);
      if (filter && filter.detune && r.modLfoFc) addLfo(r.modFreq, r.modDelay, filter.detune, r.modLfoFc);
      if ((r.menvPitch || (filter && filter.detune && r.menvFc)) && ac.createConstantSource) {
        var cs = ac.createConstantSource(), me = r.menv, mo = cs.offset;
        var m1 = t + me.delay, m2 = m1 + Math.max(0.002, me.attack), m3 = m2 + Math.min(me.hold, 20);
        mo.setValueAtTime(0, t); mo.setValueAtTime(0, m1);
        mo.linearRampToValueAtTime(1, m2); mo.setValueAtTime(1, m3);
        var ms = Math.max(0, 1 - me.sus / 1000);
        if (ms < 1) mo.linearRampToValueAtTime(ms, m3 + Math.max(0.01, Math.min(60, me.decay * (1 - ms))));
        if (r.menvPitch) { var pg = ac.createGain(); pg.gain.value = r.menvPitch; cs.connect(pg); pg.connect(src.detune); aux.push(pg); }
        if (filter && filter.detune && r.menvFc) { var fg = ac.createGain(); fg.gain.value = r.menvFc; cs.connect(fg); fg.connect(filter.detune); aux.push(fg); }
        cs.start(t);
        aux.push(cs);
        menv = { cs: cs, rel: me.release };
      }
      }
    } catch (eMod) {}

    // Reverb send = region reverb amount + MIDI CC91 (as in the SF2 default modulator)
    var revAmt = Math.max(0, Math.min(1, (r.rev + (st.rev / 127) * 200) / 1000));
    if (revAmt > 0.002 && this.reverb && !this.noReverb) {
      rs = ac.createGain();
      rs.gain.value = revAmt * Math.pow(st.vol / 127, 2) * Math.pow(st.expr / 127, 2);
      g.connect(rs); rs.connect(this.reverb);
    }

    // Volume envelope (delay → attack → hold → decay → sustain)
    var kd = (60 - key);
    var hold = Math.pow(2, (r.hold + r.kh * kd) / 1200);
    var decay = Math.pow(2, (r.decay + r.kd * kd) / 1200);
    var attack = Math.max(0.004, r.attack);
    var t1 = t + r.delay, t2 = t1 + attack, t3 = t2 + Math.min(hold, 20);
    var gp = g.gain;
    gp.setValueAtTime(0.0, t);
    gp.setValueAtTime(0.0, t1);
    gp.linearRampToValueAtTime(amp, t2);
    gp.setValueAtTime(amp, t3);
    var autoStop = 0;
    if (r.sus > 0) {
      var sus = Math.max(0.00002, amp * Math.pow(10, -r.sus / 200));
      var dt = Math.max(0.01, Math.min(60, decay * Math.min(r.sus, 1000) / 1000));
      gp.exponentialRampToValueAtTime(sus, t3 + dt);
      var AUD = 0.00025;                                  // about -72 dB: inaudible under any mix
      if (sus < AUD && amp > AUD) {                       // the tail is inaudible from here on -> free the voice
        var tau = dt * Math.log(AUD / amp) / Math.log(sus / amp);
        autoStop = t3 + Math.max(0.02, tau) + 0.05;
        try { src.stop(autoStop); } catch (eS) {}
      }
    }

    var v = { src: src, g: g, filter: filter, pan: pan, r: r, ch: c, note: note, ec: r.ec, released: false, dead: false, aux: aux, menv: menv, rs: rs, autoStop: autoStop };
    var self = this;
    src.onended = function () {
      v.dead = true;
      try { src.disconnect(); if (filter) filter.disconnect(); g.disconnect(); if (pan) pan.disconnect(); if (rs) rs.disconnect(); } catch (e) {}
      for (var ai = 0; ai < aux.length; ai++) { try { aux[ai].stop(); } catch (e1) {} try { aux[ai].disconnect(); } catch (e2) {} }
      var ix = self.voices.indexOf(v);
      if (ix >= 0) self.voices.splice(ix, 1);
      var h = self.state[c].held, hx = h.indexOf(v);
      if (hx >= 0) h.splice(hx, 1);
    };
    src.start(t);
    this.voices.push(v);
  };

  Synth.prototype._release = function (v, t, fast) {
    if (v.released || v.dead) return;
    v.released = true;
    var ac = this.ac;
    t = Math.max(t || 0, ac.currentTime);
    var rel = fast ? 0.035 : Math.min(8, Math.max(0.06, v.r.release));
    var gp = v.g.gain;
    try {
      if (gp.cancelAndHoldAtTime) gp.cancelAndHoldAtTime(t);
      else gp.cancelScheduledValues(t);
      gp.setTargetAtTime(0, t, rel / 7);
      if (v.r.mode === 3) v.src.loop = false;
      v.src.stop(v.autoStop ? Math.min(t + rel * 1.15 + 0.05, v.autoStop) : t + rel * 1.15 + 0.05);
      if (v.menv) {
        var mp = v.menv.cs.offset;
        if (mp.cancelAndHoldAtTime) mp.cancelAndHoldAtTime(t); else mp.cancelScheduledValues(t);
        mp.setTargetAtTime(0, t, Math.min(v.menv.rel, rel) / 5 + 0.005);
      }
      if (v.aux) for (var ax = 0; ax < v.aux.length; ax++) { try { v.aux[ax].stop(t + rel * 1.15 + 0.06); } catch (e1) {} }
    } catch (e) {}
  };

  Synth.prototype.noteOff = function (note, c, t) {
    var st = this.state[c];
    t = t || this.ac.currentTime;
    for (var i = 0; i < this.voices.length; i++) {
      var v = this.voices[i];
      if (v.ch !== c || v.note !== note || v.released) continue;
      if (st.sustain) { if (st.held.indexOf(v) < 0) st.held.push(v); }
      else this._release(v, t);
    }
    var ok = c + ':' + note;
    if (this.osc[ok]) {
      if (st.sustain) this.osc[ok].held = true; else this._oscStop(ok, t);
    }
  };

  Synth.prototype.allOff = function (fast) {
    var t = this.ac.currentTime;
    for (var i = this.voices.length - 1; i >= 0; i--) this._release(this.voices[i], t, true);
    for (var k in this.osc) if (this.osc.hasOwnProperty(k)) this._oscStop(k, t, true);
    if (this.state) for (var c = 0; c < 16; c++) this.state[c].held = [];
  };

  // ---- oscillator fallback (used if no SF2 is loaded / no matching preset) ----
  Synth.prototype._oscOn = function (note, vel, c, t) {
    var key = c + ':' + note;
    if (this.osc[key]) this._oscStop(key, t, true);
    var freq = 440 * Math.pow(2, (note - 69) / 12);
    var ac = this.ac;
    var osc = ac.createOscillator(), gain = ac.createGain();
    if (c === 9) {
      osc.type = 'square';
      freq = 80 + (note % 12) * 20;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.01, (vel / 127) * 0.3), t + 0.005);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.15);
    } else {
      osc.type = note < 48 ? 'sawtooth' : (note > 72 ? 'triangle' : 'square');
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.01, (vel / 127) * 0.16), t + 0.01);
      gain.gain.setTargetAtTime(Math.max(0.01, (vel / 127) * 0.1), t + 0.08, 0.05);
    }
    osc.frequency.setValueAtTime(freq, t);
    osc.connect(gain);
    gain.connect(this.ch[c].inp);
    osc.start(t);
    var self = this;
    osc.onended = function () { try { gain.disconnect(); } catch (e) {} };
    this.osc[key] = { osc: osc, gain: gain, ch: c, held: false };
  };
  Synth.prototype._oscStop = function (key, t, fast) {
    var n = this.osc[key];
    if (!n) return;
    t = Math.max(t || 0, this.ac.currentTime);
    try {
      n.gain.gain.cancelScheduledValues(t);
      n.gain.gain.setTargetAtTime(0.0001, t, fast ? 0.01 : 0.04);
      n.osc.stop(t + (fast ? 0.05 : 0.25));
    } catch (e) {}
    delete this.osc[key];
  };
  Synth.prototype._releaseOsc = function (c, t) {
    for (var k in this.osc) if (this.osc.hasOwnProperty(k) && this.osc[k].ch === c && this.osc[k].held) this._oscStop(k, t);
  };

  // =====================================================================
  //  Player
  //  Transport uses performance.now(); notes are scheduled on the audio
  //  clock with a short look-ahead for tight timing.
  // =====================================================================
  var LOOKAHEAD = 0.16;

  function Player() {
    this.ac = null;
    this.synth = null;
    this.soundFont = null;
    this.useSoundFont = true;
    this.parsed = null;
    this.playing = false;
    this.paused = false;
    this.pauseAt = 0;
    this.seekOffset = 0;
    this.wallStartMs = 0;
    this.timer = null;
    this.raf = 0;
    this.eventIdx = 0;
    this._warmTok = 0;
    this._lastMs = 0;
    this._frozenMs = 0;
    this.onTime = null;
    this.onEnd = null;
    this.onLyric = null;
  }

  Player.prototype._ensureAudio = function () {
    if (!this.ac) {
      var AC = window.AudioContext || window.webkitAudioContext;
      this.ac = new AC({ latencyHint: PERF >= 1 ? 'playback' : 'interactive' });   // bigger audio buffer = no crackle on slow devices
      this.synth = new Synth(this.ac);
      if (this.soundFont) this.synth.setSoundFont(this.soundFont);
      this.synth.setUseSoundFont(this.useSoundFont);
    }
    if (this.ac.state === 'suspended') {
      try { this.ac.resume(); } catch (e) {}
    }
  };

  /** Load a .sf2 file (ArrayBuffer). Returns info {name, presets, samples, sizeMB, version}. */
  Player.prototype.loadSoundFont = function (arrayBuffer) {
    var sf = parseSF2(arrayBuffer);
    this.soundFont = sf;
    if (this.synth) this.synth.setSoundFont(sf);
    this._warm();
    return sf.info;
  };
  Player.prototype.hasSoundFont = function () { return !!this.soundFont; };
  /** Change the performance level (0 full, 1 lite, 2 tv, or 'auto'). Rebuilds the audio graph; loaded SoundFont is kept. */
  Player.prototype.setPerf = function (level) {
    setPerfLevel(level);
    var wasPlaying = this.playing, at = wasPlaying ? this.getCurrentTime() : 0;
    if (this.ac) {
      try { this.stop(); } catch (e) {}
      try { this.ac.close(); } catch (e2) {}
      this.ac = null; this.synth = null;
    }
    this.seekOffset = at;
    this._warm();
    if (wasPlaying) { try { this.play(); } catch (e3) {} }
  };
  Player.prototype.setUseSoundFont = function (on) {
    this.useSoundFont = !!on;
    if (this.synth) this.synth.setUseSoundFont(on);
  };
  Player.prototype.setReverb = function (v) { this._ensureAudio(); this.synth.setReverb(v); };

  /** Pre-decode the samples this song needs so there is no hiccup during playback. */
  /**
   * Smoothness governor: if the device stutters (main thread stalls, audio clock falls behind, or the browser reports
   * audio glitches) lower the detail by one step; it settles at the best level the device can hold.
   * After 2 clean songs in a row it tries one step better again. The level is remembered on this device.
   */
  Player.prototype._governor = function (nowMs, late, ac) {
    var g = this._gov || (this._gov = { t0: nowMs, lateMax: 0, drift0: null, glitch0: null, cool: 0, degraded: false, calm: 0, played: false });
    if (this._govStart === undefined) this._govStart = nowMs;
    g.played = true;
    if (late > g.lateMax) g.lateMax = late;
    if (nowMs - g.t0 < 1500) return;
    var st = this._stats || {}, drift = st.drift || 0, bad = false;
    var inGrace = (nowMs - this._govStart) < 5000 || (typeof document !== 'undefined' && document.hidden);   // song start decoding / hidden tab: ignore
    if (g.drift0 !== null && drift - g.drift0 < -90) bad = true;                // audio clock lost >90 ms within 1.5 s
    if (g.lateMax > 150) bad = true;                                           // main thread froze for >150 ms
    try {
      var ps = ac && ac.playoutStats;
      if (ps && typeof ps.fallbackFramesEvents === 'number') {                  // browser-reported audio glitches (Chrome)
        if (g.glitch0 !== null && ps.fallbackFramesEvents > g.glitch0) bad = true;
        g.glitch0 = ps.fallbackFramesEvents;
      }
    } catch (eP) {}
    g.drift0 = drift; g.lateMax = 0; g.t0 = nowMs;
    if (inGrace || !bad || !this.synth) return;
    if (nowMs - g.cool > 4000 && this.synth.q < 3) {
      this.synth.setQuality(this.synth.q + 1);
      g.cool = nowMs; g.degraded = true; g.calm = 0;
      saveQuality(this.synth.q);
    }
  };
  /** Called when a new song is loaded: clean songs earn back detail, one step at a time. */
  Player.prototype._finishGov = function () {
    var g = this._gov;
    if (!g || !g.played || !this.synth) { this._govStart = undefined; return; }
    if (g.degraded) g.calm = 0;
    else if (++g.calm >= 2 && this.synth.q > baseQuality()) { this.synth.setQuality(this.synth.q - 1); g.calm = 0; saveQuality(this.synth.q); }
    g.degraded = false; g.played = false; g.drift0 = null; g.glitch0 = null;
    this._govStart = undefined;
  };

  /** Live numbers for the on-screen diagnostics. */
  Player.prototype.getStats = function () {
    var st = this._stats || {};
    return { voices: this.synth ? this.synth.voices.length : 0, stallMs: Math.round(st.shown || 0), lookMs: Math.round(((PERF >= 2 ? 0.5 : (PERF === 1 ? 0.3 : LOOKAHEAD)) + (st.boost || 0)) * 1000),
             driftMs: Math.round(st.drift || 0), perf: PERF, q: this.synth ? this.synth.q : 0 };
  };

  Player.prototype._warm = function () {
    var self = this;
    if (!this.parsed || !this.soundFont) return;
    try { this._ensureAudio(); } catch (e) { return; }
    var tok = ++this._warmTok, sf = this.soundFont, ev = this.parsed.events;
    this._warmDone = false;
    var prog = [], bank = [], i;
    for (i = 0; i < 16; i++) { prog.push(0); bank.push(0); }
    var seen = {}, todo = [];
    for (i = 0; i < ev.length; i++) {
      var e = ev[i];
      if (e.kind === 'pc') prog[e.ch] = e.prog;
      else if (e.kind === 'cc' && e.ctl === 0) bank[e.ch] = e.val;
      else if (e.kind === 'on') {
        var P = sf.findPreset(bank[e.ch], prog[e.ch], e.ch === 9);
        if (!P) continue;
        var rs = presetMatch(P, e.note, e.vel);
        for (var k = 0; k < rs.length; k++) if (!seen[rs[k].id]) { seen[rs[k].id] = 1; todo.push(rs[k]); }
      }
    }
    try {
      var keep = {};
      for (var kk = 0; kk < todo.length; kk++) keep[todo[kk].start + ':' + todo[kk].end] = 1;
      for (var ck in sf.bufCache) if (sf.bufCache.hasOwnProperty(ck) && !keep[ck]) delete sf.bufCache[ck];
    } catch (eTrim) {}
    var idx = 0;
    (function step() {
      if (tok !== self._warmTok || !self.ac) return;
      var t0 = performance.now();
      while (idx < todo.length && performance.now() - t0 < 8) {
        try { sf.getBuffer(self.ac, todo[idx]); } catch (er) {}
        idx++;
      }
      if (idx < todo.length) setTimeout(step, 0); else self._warmDone = true;
    })();
  };

  /** Resolves when this song's samples are decoded (or after maxMs): starting playback before that makes the first notes stutter. */
  Player.prototype.whenWarm = function (maxMs) {
    var self = this;
    return new Promise(function (resolve) {
      var t0 = performance.now();
      (function chk() {
        if (self._warmDone || !self.soundFont || !self.parsed || performance.now() - t0 > maxMs) return resolve();
        setTimeout(chk, 40);
      })();
    });
  };

  /** Which SoundFont instrument each channel resolved to (for on-screen diagnostics). */
  Player.prototype.describe = function () {
    var out = [];
    if (!this.parsed) return out;
    var sf = this.soundFont, ev = this.parsed.events, prog = [], bank = [], first = {}, i;
    for (i = 0; i < 16; i++) { prog.push(0); bank.push(0); }
    for (i = 0; i < ev.length; i++) {
      var e = ev[i];
      if (e.kind === 'pc') prog[e.ch] = e.prog;
      else if (e.kind === 'cc' && e.ctl === 0) bank[e.ch] = e.val;
      else if (e.kind === 'on' && !first[e.ch]) {
        first[e.ch] = 1;
        var P = sf && this.useSoundFont ? sf.findPreset(bank[e.ch], prog[e.ch], e.ch === 9) : null;
        out.push({ ch: e.ch + 1, prog: prog[e.ch], bank: bank[e.ch], name: P ? P.name : '(basic synth)' });
      }
    }
    return out;
  };

  Player.prototype.load = function (arrayBuffer, opts) {
    this._finishGov();
    this.stop();
    this._clearBacking();
    this.parsed = parseMidi(arrayBuffer);
    this.seekOffset = 0;
    this.pauseAt = 0;
    this.eventIdx = 0;
    if (opts && opts.noSynth) this._warmDone = true;     // studio audio will play instead: nothing to decode
    else this._warm();
    return this.parsed;
  };

  // ---- Studio audio ("backing track"): a pre-rendered file plays instead of the synthesizer.
  // The MIDI is still parsed for lyrics / word timing; the audio element is the clock.
  Player.prototype.setBacking = function (url) {
    this._clearBacking();
    if (!url) return;
    var a = new Audio();
    a.preload = 'auto';
    a.src = url;
    this.backing = a;
  };
  /** Use any object that behaves like an <audio> element (play/pause/currentTime/ended) as the sound source. */
  Player.prototype.setBackingObject = function (obj) { this._clearBacking(); this.backing = obj || null; };
  Player.prototype.hasBacking = function () { return !!this.backing; };
  Player.prototype._clearBacking = function () {
    if (this.backing) {
      try { this.backing.pause(); } catch (e) {}
      try { this.backing.removeAttribute('src'); this.backing.load(); } catch (e2) {}
    }
    this.backing = null;
  };
  /** Resolves when the audio can start without stalling (or after maxMs / on error). */
  Player.prototype.backingReady = function (maxMs) {
    var a = this.backing;
    return new Promise(function (resolve) {
      if (!a) return resolve(false);
      var done = false, t = null;
      function fin(ok) { if (done) return; done = true; clearTimeout(t); a.removeEventListener('canplaythrough', onOk); a.removeEventListener('loadeddata', onOk); a.removeEventListener('error', onErr); resolve(ok); }
      function onOk() { fin(true); }
      function onErr() { fin(false); }
      if (a.readyState >= 3) return resolve(true);
      a.addEventListener('canplaythrough', onOk); a.addEventListener('loadeddata', onOk); a.addEventListener('error', onErr);
      t = setTimeout(function () { fin(a.readyState >= 2); }, maxMs || 8000);
      try { a.load(); } catch (e) {}
    });
  };
  Player.prototype._tickBacking = function () {
    var a = this.backing;
    if (!a || !this.playing) return;
    var t = a.currentTime || 0;
    try { if (this.onTime) this.onTime(t); } catch (e1) {}
    try { if (this.onLyric) this.onLyric(t); } catch (e2) {}
    if (a.ended) {
      this.playing = false; this.paused = false;
      this._clearTimer();
      try { if (this.onEnd) this.onEnd(); } catch (e3) {}
    }
  };

  Player.prototype.getDuration = function () { return this.parsed ? this.parsed.duration : 0; };
  Player.prototype.getLyrics = function () { return this.parsed ? this.parsed.lyrics : []; };

  Player.prototype.getCurrentTime = function () {
    if (this.backing) return this.backing.currentTime || 0;
    if (!this.playing && this.paused) return this.pauseAt;
    if (!this.playing) return this.seekOffset;
    var elapsed = (performance.now() - this.wallStartMs) / 1000;
    return Math.max(0, this.seekOffset + elapsed);
  };

  Player.prototype.setVolume = function (v) { this._ensureAudio(); this.synth.setVolume(v); };

  Player.prototype._clearTimer = function () {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
  };

  Player.prototype.play = function () {
    var self = this;
    if (!this.parsed) return;
    if (this.backing) {                                   // studio audio: no synthesizer at all
      this.playing = true; this.paused = false;
      this._clearTimer();
      var pr = null;
      try { pr = this.backing.play(); } catch (eP) {}
      if (pr && pr.catch) pr.catch(function (err) { try { if (self.onBlocked) self.onBlocked(err); } catch (e) {} });
      this.timer = setInterval(function () { self._tickBacking(); }, 33);
      this._tickBacking();
      return;
    }
    this._ensureAudio();
    if (this.paused) {
      this.seekOffset = this.pauseAt;
      this.paused = false;
    }
    this.playing = true;
    this.wallStartMs = performance.now();
    this._lastMs = this.wallStartMs;
    this._frozenMs = 0;
    this._acBase = undefined;               // restart the audio-clock drift measurement
    this._govStart = performance.now(); if (this._gov) { this._gov.drift0 = null; this._gov.t0 = this._govStart; }
    this._rebuildEventIdx(this.seekOffset);
    this._clearTimer();
    this.timer = setInterval(function () { self._tick(); }, PERF >= 2 ? 40 : (PERF === 1 ? 30 : 20));
    this._tick();
  };

  Player.prototype.pause = function () {
    if (this.backing) {
      try { this.backing.pause(); } catch (e) {}
      this.pauseAt = this.backing.currentTime || 0;
      this.playing = false; this.paused = true;
      this._clearTimer();
      return;
    }
    if (!this.playing) return;
    this.pauseAt = this.getCurrentTime();
    this.seekOffset = this.pauseAt;
    this.playing = false;
    this.paused = true;
    this._clearTimer();
    if (this.synth) this.synth.allOff();
  };

  Player.prototype.stop = function () {
    if (this.backing) {
      try { this.backing.pause(); this.backing.currentTime = 0; } catch (e) {}
    }
    this.playing = false;
    this.paused = false;
    this.seekOffset = 0;
    this.pauseAt = 0;
    this.eventIdx = 0;
    this._clearTimer();
    if (this.synth) this.synth.allOff();
  };

  Player.prototype.seek = function (sec) {
    if (this.backing) {
      try { this.backing.currentTime = Math.max(0, sec); } catch (e) {}
      if (this.onTime) this.onTime(sec);
      if (this.onLyric) this.onLyric(sec);
      return;
    }
    sec = Math.max(0, Math.min(sec, this.getDuration() || sec));
    var was = this.playing;
    if (this.playing) this.pause();
    this.seekOffset = sec;
    this.pauseAt = sec;
    this._rebuildEventIdx(sec);
    if (this.onTime) this.onTime(sec);
    if (this.onLyric) this.onLyric(sec);
    if (was) this.play();
  };

  /** Re-apply program/controller/bend state up to `sec`, then position the event cursor. */
  Player.prototype._rebuildEventIdx = function (sec) {
    if (!this.parsed) return;
    var events = this.parsed.events, syn = this.synth, i = 0, t = syn ? syn.ac.currentTime : 0;
    if (syn) syn.resetChannels();
    for (; i < events.length; i++) {
      var e = events[i];
      if (e.time >= sec - 0.001) break;
      if (!syn) continue;
      if (e.kind === 'pc') syn.program(e.ch, e.prog);
      else if (e.kind === 'cc') syn.cc(e.ch, e.ctl, e.val, t);
      else if (e.kind === 'pb') syn.bend(e.ch, e.val, t);
    }
    this.eventIdx = i;
  };

  Player.prototype._tick = function () {
    if (!this.playing || !this.parsed) return;
    var nowMs = performance.now();
    var ac = this.ac, syn = this.synth;

    // If the browser hasn't let audio start yet, hold the transport briefly instead of bursting notes.
    var running = ac.state === 'running';
    if (!running) {
      try { ac.resume(); } catch (e) {}
      if (this._frozenMs < 1500) {
        var dt = nowMs - this._lastMs;
        this._frozenMs += dt;
        this.wallStartMs += dt;
      }
    }
    this._lastMs = nowMs;

    var now = this.getCurrentTime();
    var events = this.parsed.events;
    // main-thread stall detector -> adaptive look-ahead (bigger safety margin only while the device is struggling)
    var interval = PERF >= 2 ? 40 : (PERF === 1 ? 30 : 20), st = this._stats || (this._stats = { maxLate: 0, win: nowMs, shown: 0, boost: 0, lastTick: nowMs });
    var late = Math.max(0, nowMs - st.lastTick - interval);
    st.lastTick = nowMs;
    if (late > st.maxLate) st.maxLate = late;
    if (late > 45) st.boost = Math.min(1.1, Math.max(st.boost, 0.25 + late / 1000 * 1.6));
    else st.boost = Math.max(0, st.boost - 0.0015);
    if (nowMs - st.win > 3000) { st.shown = st.maxLate; st.maxLate = 0; st.win = nowMs; }
    this._governor(nowMs, late, ac);
    var look = now + (PERF >= 2 ? 0.5 : (PERF === 1 ? 0.3 : LOOKAHEAD)) + st.boost;
    var base = ac.currentTime;

    while (this.eventIdx < events.length) {
      var ev = events[this.eventIdx];
      if (ev.time > look) break;
      this.eventIdx++;
      if (!running && this._frozenMs >= 1500) continue; // audio blocked: keep lyrics moving, skip notes
      if (ev.time < this.seekOffset - 0.05) continue;
      var at = base + Math.max(0, ev.time - now);
      switch (ev.kind) {
        case 'on': syn.noteOn(ev.note, ev.vel, ev.ch, at); break;
        case 'off': syn.noteOff(ev.note, ev.ch, at); break;
        case 'pc': syn.program(ev.ch, ev.prog); break;
        case 'cc': syn.cc(ev.ch, ev.ctl, ev.val, at); break;
        case 'pb': syn.bend(ev.ch, ev.val, at); break;
      }
    }

    if (st.drift === undefined || this._acBase === undefined) { this._acBase = ac.currentTime; this._wallBase = nowMs; }
    st.drift = (ac.currentTime - this._acBase) * 1000 - (nowMs - this._wallBase);
    var heard = now;
    if (PERF >= 1) {                                   // bigger audio buffer -> sound arrives a little later than scheduled
      var lat = (ac.outputLatency || 0) + (ac.baseLatency || 0);
      if (lat > 0 && lat < 0.5) heard = Math.max(0, now - lat);
    }
    try { if (this.onTime) this.onTime(heard); } catch (e1) {}
    try { if (this.onLyric) this.onLyric(heard); } catch (e2) {}

    var dur = this.parsed.duration || 0;
    if (dur > 0 && now >= dur + 0.4) {
      this.playing = false;
      this._clearTimer();
      if (syn) syn.allOff();
      try { if (this.onEnd) this.onEnd(); } catch (e3) {}
    }
  };

  /**
   * Normalize external LyricsJson into engine shape.
   * Accepts either line objects {t, text, singer?, words?} or flat word list {text, start, end, singer?}.
   */
  function normalizeExternalLyrics(raw) {
    if (!raw || !raw.length) return [];
    // Flat word list?
    if (raw[0] && (raw[0].start != null || raw[0].startTime != null) && !raw[0].words) {
      var lines = [];
      var cur = null;
      raw.forEach(function (w) {
        var st = Number(w.start != null ? w.start : w.startTime) || 0;
        var en = Number(w.end != null ? w.end : w.endTime) || (st + 0.4);
        var tx = String(w.text || w.word || '').trim();
        if (!tx) return;
        var sg = String(w.singer || w.gender || '').toLowerCase();
        if (sg !== 'male' && sg !== 'female' && sg !== 'duet') sg = '';
        if (!cur || cur.words.length >= 8 || (st - cur.end) > 0.55) {
          cur = { t: st, end: en, text: tx, singer: sg, words: [{ t: st, end: en, text: tx, singer: sg }] };
          lines.push(cur);
        } else {
          cur.text += ' ' + tx;
          cur.end = en;
          if (sg) cur.singer = sg;
          cur.words.push({ t: st, end: en, text: tx, singer: sg || cur.singer });
        }
      });
      return lines;
    }
    return raw.map(function (row) {
      var t = Number(row.t != null ? row.t : row.start) || 0;
      var words = Array.isArray(row.words) ? row.words.map(function (w) {
        var wt = Number(w.t != null ? w.t : w.start) || t;
        var we = Number(w.end != null ? w.end : w.endTime);
        if (!(we > wt)) we = wt + 0.35;
        var sg = String(w.singer || w.gender || row.singer || '').toLowerCase();
        if (sg !== 'male' && sg !== 'female' && sg !== 'duet') sg = '';
        return { t: wt, end: we, text: String(w.text || w.word || ''), sp: w.sp, singer: sg };
      }) : [];
      var end = Number(row.end);
      if (!(end > t) && words.length) end = words[words.length - 1].end;
      if (!(end > t)) end = t + 2;
      var singer = String(row.singer || row.gender || '').toLowerCase();
      if (singer !== 'male' && singer !== 'female' && singer !== 'duet') singer = (words[0] && words[0].singer) || '';
      return {
        t: t,
        end: end,
        text: String(row.text || ''),
        singer: singer,
        words: words
      };
    });
  }

  global.ZorixMidi = {
    parse: parseMidi,
    Player: Player,
    ticksToSeconds: ticksToSeconds,
    normalizeExternalLyrics: normalizeExternalLyrics,
    guessSingerFromText: guessSingerFromText,
    parseSoundFont: parseSF2,
    version: 11,
    lite: PERF >= 1,
    getPerf: function () { return PERF; },
    autoPerf: function () { return PERF_AUTO; },
    setPerf: setPerfLevel
  };
})(window);
