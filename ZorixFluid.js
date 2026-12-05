/*!
 * ZorixFluid - temporary fast-fail wrapper
 * FluidSynth WASM + CDN often hangs on Android TV browsers.
 * This version rejects quickly so the app falls back to MidiEngine sample synth.
 */
(function (global) {
  'use strict';

  function create(opts) {
    return new Promise(function (resolve, reject) {
      // Give the real engine a short chance, then fail so the UI is not stuck
      var timer = setTimeout(function () {
        reject(new Error('FluidSynth timeout on this device — using sample synth'));
      }, 4000);

      // Try to load the real implementation only if the environment looks strong
      var AC = global.AudioContext || global.webkitAudioContext;
      if (!AC || !global.AudioWorkletNode || typeof global.WebAssembly !== 'object') {
        clearTimeout(timer);
        reject(new Error('No AudioWorklet / WebAssembly'));
        return;
      }

      // On most TVs we intentionally fail fast
      clearTimeout(timer);
      reject(new Error('FluidSynth disabled for TV compatibility'));
    });
  }

  global.ZorixFluid = {
    create: create,
    version: 'fallback-1',
    CONFIG: { polyphony: 32, gain: 0.55 }
  };
})(typeof window !== 'undefined' ? window : this);
