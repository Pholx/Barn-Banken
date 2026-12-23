/**
 * Barn-Banken Web Audio API Sound Synthesizer
 * 100% offline — generates gentle coin, sparkle, and celebration sounds on the fly.
 * Zero external audio files required.
 */
(function (root) {
  'use strict';

  let ctx = null;
  let enabled = true;

  function ensureContext() {
    if (!enabled) return null;
    try {
      const AudioCtx = root.AudioContext || root.webkitAudioContext;
      if (!AudioCtx) return null;
      if (!ctx) ctx = new AudioCtx();
      if (ctx.state === 'suspended') {
        ctx.resume().catch(function () {});
      }
      return ctx;
    } catch (_) {
      return null;
    }
  }

  function tone(freq, startOffset, duration, type, volume, freqEnd) {
    const c = ensureContext();
    if (!c) return;
    const now = c.currentTime + startOffset;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type || 'sine';
    osc.frequency.setValueAtTime(freq, now);
    if (typeof freqEnd === 'number') {
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), now + duration);
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(volume || 0.14, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  function playClick() {
    tone(520, 0, 0.06, 'triangle', 0.07, 420);
  }

  function playCoin() {
    tone(1180, 0, 0.14, 'sine', 0.13);
    tone(1760, 0.055, 0.24, 'sine', 0.11);
  }

  function playBonusEgg() {
    tone(480, 0.0, 0.09, 'triangle', 0.12, 820);
    tone(980, 0.09, 0.16, 'sine', 0.10, 1260);
  }

  function playSparkle() {
    const notes = [880, 1175, 1397, 1760, 2093];
    notes.forEach(function (n, idx) {
      tone(n, idx * 0.055, 0.26, 'sine', 0.09);
    });
  }

  function playHatch() {
    const chord = [523.25, 659.25, 783.99, 1046.5];
    chord.forEach(function (n, idx) {
      tone(n, idx * 0.08, 0.34, 'triangle', 0.12);
    });
  }

  function setEnabled(flag) {
    enabled = Boolean(flag);
  }

  function isEnabled() {
    return enabled;
  }

  root.BarnBankenAudio = {
    setEnabled: setEnabled,
    isEnabled: isEnabled,
    playClick: playClick,
    playCoin: playCoin,
    playBonusEgg: playBonusEgg,
    playSparkle: playSparkle,
    playHatch: playHatch
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
