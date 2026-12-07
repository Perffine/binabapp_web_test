// Sliders, typed numbers, how values are shown, and saved settings. No page or audio code here,
// so the tests can load it. Ports of the Android app's Scales.kt, Numbers.kt and SettingsCodec.kt.

import { AUTO_SHAPES, AUTO_TARGETS, AutoLimits, DEFAULTS, Limits, NOISE_TYPES, WAVEFORMS } from './synth.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const roundTenth = (v) => Math.round(v * 10) / 10;

export function roundTo(v, decimals) {
  const scale = 10 ** decimals;
  return Math.round(v * scale) / scale;
}

// ---- Sliders: positions 0..1 to values and back. Pitch and width are logarithmic, so each octave
// takes the same slider distance; beat is squared, giving more room to the low rates. Values are
// rounded to what the screen shows, so what you see is what plays.

const logToPos = (v, min, max) => clamp(Math.log(clamp(v, min, max) / min) / Math.log(max / min), 0, 1);
const posToLog = (x, min, max) => min * (max / min) ** clamp(x, 0, 1);

export const Scales = {
  toneToPos: (hz) => logToPos(hz, Limits.TONE_PITCH_MIN, Limits.TONE_PITCH_MAX),
  posToTone: (x) => Math.round(posToLog(x, Limits.TONE_PITCH_MIN, Limits.TONE_PITCH_MAX)),
  noiseToPos: (hz) => logToPos(hz, Limits.NOISE_PITCH_MIN, Limits.NOISE_PITCH_MAX),
  posToNoise: (x) => Math.round(posToLog(x, Limits.NOISE_PITCH_MIN, Limits.NOISE_PITCH_MAX)),
  beatToPos: (hz) => Math.sqrt(clamp(hz, 0, Limits.BEAT_MAX) / Limits.BEAT_MAX),
  posToBeat: (x) => roundTenth(Limits.BEAT_MAX * x * x),
  widthToPos: (oct) => logToPos(oct, Limits.WIDTH_MIN, Limits.WIDTH_FULL),
  posToWidth: (x) =>
    x >= 0.995
      ? Limits.WIDTH_FULL
      : clamp(roundTenth(posToLog(x, Limits.WIDTH_MIN, Limits.WIDTH_FULL)), Limits.WIDTH_MIN, Limits.WIDTH_FULL - 0.1),
  linear: (x) => clamp(x, 0, 1),
};

// ---- Showing values

/** Up to maxDecimals places, without trailing zeros: 200, 136.1, 7.83. */
export function plain(v, maxDecimals) {
  const s = v.toFixed(maxDecimals);
  return maxDecimals === 0 ? s : s.replace(/0+$/, '').replace(/\.$/, '');
}

export const hzText = (v) => `${plain(v, 1)} Hz`;
export const secondsText = (v) => `${plain(v, 0)} s`;

/** One decimal place, or two when typed that precisely: 6.0, 7.83. */
export function beatText(v) {
  const two = v.toFixed(2);
  return `${two.endsWith('0') ? two.slice(0, -1) : two} Hz`;
}

export const widthText = (v) => (v >= Limits.WIDTH_FULL ? 'full' : `${v.toFixed(1)} oct`);
export const percentText = (v) => `${Math.round(v * 100)}`;

// ---- Typing exact numbers

export class NumberSpec {
  constructor(title, unit, min, max, decimals, note = null) {
    Object.assign(this, { title, unit, min, max, decimals, note });
  }

  /** The typed text as a value, rounded to `decimals`; null if it isn't a number in range. */
  parse(text) {
    const t = String(text).trim().replace(',', '.');
    if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) return null;
    const rounded = roundTo(Number(t), this.decimals);
    return rounded >= this.min && rounded <= this.max ? rounded : null;
  }

  /** Shown under the field, e.g. "30 to 1200 Hz". */
  get rangeText() {
    let s = `${plain(this.min, this.decimals)} to ${plain(this.max, this.decimals)}`;
    if (this.unit) s += ` ${this.unit}`;
    if (this.note) s += `, ${this.note}`;
    return s;
  }
}

export const Specs = {
  volume: new NumberSpec('volume', '', 0, 100, 0),
  mix: new NumberSpec('mix', '', 0, 100, 0, '0 is all tone'),
  tonePitch: new NumberSpec('tone pitch', 'Hz', Limits.TONE_PITCH_MIN, Limits.TONE_PITCH_MAX, 1),
  toneBeat: new NumberSpec('tone beat', 'Hz', 0, Limits.BEAT_MAX, 2),
  noisePitch: new NumberSpec('noise pitch', 'Hz', Limits.NOISE_PITCH_MIN, Limits.NOISE_PITCH_MAX, 1),
  noiseWidth: new NumberSpec('noise width', 'oct', Limits.WIDTH_MIN, Limits.WIDTH_FULL, 1, `${Limits.WIDTH_FULL} is full`),
  noiseBeat: new NumberSpec('noise beat', 'Hz', 0, Limits.BEAT_MAX, 2),
  /** An automation's length. */
  autoSeconds: new NumberSpec('time', 's', AutoLimits.SECONDS_MIN, AutoLimits.SECONDS_MAX, 0),
  /** When an up-down automation turns, within its `seconds`. */
  autoTurn: (seconds) => new NumberSpec('turn at', 's', 0, seconds, 0),
};

/** The same spec under another title, e.g. a ramp's "from". */
export const retitled = (spec, title) => new NumberSpec(title, spec.unit, spec.min, spec.max, spec.decimals, spec.note);

// ---- Saved settings
//
// Reading is forgiving: a missing or unreadable value falls back to its default, and a value out of
// range is pulled back into range, so old or damaged saved settings can't break the app. Whether
// it's playing is never saved, so the app never starts making sound on its own.

export const STORAGE_KEY = 'binabapp.settings';

export function encodeSettings(p) {
  const { playing, ...rest } = p;
  return JSON.stringify(rest);
}

export function decodeSettings(text) {
  let stored = {};
  try {
    const parsed = JSON.parse(text ?? '{}');
    if (parsed && typeof parsed === 'object') stored = parsed;
  } catch {
    // unreadable: use the defaults
  }
  const numberIn = (from, key, fallback, min, max) => {
    const v = from?.[key];
    return typeof v === 'number' && Number.isFinite(v) ? clamp(v, min, max) : fallback;
  };
  const oneOfIn = (from, key, fallback, options) => (options.includes(from?.[key]) ? from[key] : fallback);
  const number = (key, min, max) => numberIn(stored, key, DEFAULTS[key], min, max);
  const oneOf = (key, options) => oneOfIn(stored, key, DEFAULTS[key], options);
  const object = (v) => (v && typeof v === 'object' ? v : {});
  const ramp = (from, fallback, min, max) => ({
    from: numberIn(from, 'from', fallback.from, min, max),
    to: numberIn(from, 'to', fallback.to, min, max),
    seconds: numberIn(from, 'seconds', fallback.seconds, AutoLimits.SECONDS_MIN, AutoLimits.SECONDS_MAX),
    turn: numberIn(from, 'turn', fallback.turn, 0, 1),
    shape: oneOfIn(from, 'shape', fallback.shape, AUTO_SHAPES),
  });
  const automation = (key, pitchMin, pitchMax) => {
    const a = object(stored[key]);
    const d = DEFAULTS[key];
    return {
      target: oneOfIn(a, 'target', d.target, AUTO_TARGETS),
      pitch: ramp(object(a.pitch), d.pitch, pitchMin, pitchMax),
      beat: ramp(object(a.beat), d.beat, 0, Limits.BEAT_MAX),
    };
  };
  return {
    playing: false,
    volume: number('volume', 0, 1),
    mix: number('mix', 0, 1),
    waveform: oneOf('waveform', WAVEFORMS),
    tonePitch: number('tonePitch', Limits.TONE_PITCH_MIN, Limits.TONE_PITCH_MAX),
    toneBeat: number('toneBeat', 0, Limits.BEAT_MAX),
    noiseType: oneOf('noiseType', NOISE_TYPES),
    noisePitch: number('noisePitch', Limits.NOISE_PITCH_MIN, Limits.NOISE_PITCH_MAX),
    noiseWidth: number('noiseWidth', Limits.WIDTH_MIN, Limits.WIDTH_FULL),
    noiseBeat: number('noiseBeat', 0, Limits.BEAT_MAX),
    toneAuto: automation('toneAuto', Limits.TONE_PITCH_MIN, Limits.TONE_PITCH_MAX),
    noiseAuto: automation('noiseAuto', Limits.NOISE_PITCH_MIN, Limits.NOISE_PITCH_MAX),
  };
}

// Where the automation is, in seconds. Saved apart from the settings: it changes as it plays.

export const AUTO_SECONDS_KEY = 'binabapp.automationSeconds';

export const encodeAutomationSeconds = (seconds) => String(seconds);

export function decodeAutomationSeconds(text) {
  const v = Number(text ?? '');
  return text != null && text !== '' && Number.isFinite(v) && v >= 0 ? v : 0;
}
