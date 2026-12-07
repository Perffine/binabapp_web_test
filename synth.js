// Binabapp sound engine: a binaural tone plus a binaural noise, mixed.
//
// A port of the Android app's SynthEngine.kt and Dsp.kt (same structure, same constants): keep
// the two in step. It runs inside an AudioWorklet (registered at the bottom of this file), and
// in Node for the tests.

export const Limits = Object.freeze({
  TONE_PITCH_MIN: 30,
  TONE_PITCH_MAX: 1200,
  NOISE_PITCH_MIN: 40,
  NOISE_PITCH_MAX: 8000,
  BEAT_MAX: 40,
  WIDTH_MIN: 0.1,
  /** A width at or above this is "full": the noise isn't filtered at all. */
  WIDTH_FULL: 6,
});

export const WAVEFORMS = Object.freeze(['sine', 'triangle', 'square', 'saw', 'hoover']);
export const NOISE_TYPES = Object.freeze(['white', 'pink', 'brown', 'waves']);

// ---- Automation: moves a section's pitch or beat over time. A port of Automation.kt.

/** Which setting a section's automation moves. */
export const AUTO_TARGETS = Object.freeze(['off', 'pitch', 'beat']);

/**
 * The shape of a ramp over its time:
 * up-down: from, to "to" at the turn point, back to "from" by the end; then over again.
 * hold: from to "to" over the whole time, then stays at "to".
 * repeat: from to "to" over the whole time, then jumps back to "from" and goes again.
 */
export const AUTO_SHAPES = Object.freeze(['up-down', 'hold', 'repeat']);

export const AutoLimits = Object.freeze({ SECONDS_MIN: 1, SECONDS_MAX: 7200 });

/** A ramp from `from` to `to` over `seconds`; `turn` (up-down only) is where it reaches `to`, 0..1. */
const ramp = (from, to, shape = 'up-down') => Object.freeze({ from, to, seconds: 600, turn: 0.5, shape });

const rampSeconds = (r) => clamp(+r.seconds || 0, AutoLimits.SECONDS_MIN, AutoLimits.SECONDS_MAX);

/** How far along from `from` to `to` the ramp is after `t` seconds: 0 = from, 1 = to. */
export function rampProgress(r, t) {
  const total = rampSeconds(r);
  const time = Math.max(0, t);
  switch (r.shape) {
    case 'hold':
      return Math.min(1, time / total);
    case 'repeat':
      return (time % total) / total;
    default: {
      const u = time % total;
      const top = clamp(+r.turn || 0, 0, 1) * total;
      return u < top ? u / top : 1 - (u - top) / (total - top);
    }
  }
}

/**
 * The value after `t` seconds. `musical` (pitch) moves in even musical steps, so each octave takes
 * the same time; otherwise (beat) it moves in a straight line in Hz.
 */
export function rampValueAt(r, t, musical) {
  const x = rampProgress(r, t);
  const a = r.from;
  const b = r.to;
  return musical && a > 0 && b > 0 ? a * (b / a) ** x : a + (b - a) * x;
}

/** Where it is within the current pass, in seconds (for the moving marker). */
export function rampPositionAt(r, t) {
  const total = rampSeconds(r);
  const time = Math.max(0, t);
  return r.shape === 'hold' ? Math.min(time, total) : time % total;
}

/** The ramp an automation uses, or null when it's off. */
export function activeRamp(a) {
  if (a?.target === 'pitch') return a.pitch;
  if (a?.target === 'beat') return a.beat;
  return null;
}

/** The automated value after `t` seconds, or null when off. */
export function automationValueAt(a, t) {
  const r = activeRamp(a);
  return r ? rampValueAt(r, t, a.target === 'pitch') : null;
}

/** Everything the listener controls, with its starting values. */
export const DEFAULTS = Object.freeze({
  playing: false,
  volume: 0.5, // 0..1; squared so the slider feels even
  mix: 0.5, // 0 = all tone, 1 = all noise
  waveform: 'sine',
  tonePitch: 200, // Hz; left ear pitch - beat/2, right ear pitch + beat/2
  toneBeat: 6,
  noiseType: 'pink',
  noisePitch: 200, // Hz: centre of the band-pass filter
  noiseWidth: 2, // octaves; Limits.WIDTH_FULL means unfiltered
  noiseBeat: 6, // separate from the tone beat
  // Moves the tone's or the noise's pitch or beat over time, overriding its slider while on. Each
  // keeps a ramp for pitch and one for beat. Like the sketch: beat between 2 and 10 Hz over 10 min.
  toneAuto: Object.freeze({ target: 'off', pitch: ramp(200, 400), beat: ramp(2, 10) }),
  noiseAuto: Object.freeze({ target: 'off', pitch: ramp(200, 800), beat: ramp(2, 10, 'hold') }),
});

const TWO_PI = 2 * Math.PI;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---- Building blocks. None allocate after construction, so they're safe on the audio thread.

/** xorshift128: fast, deterministic noise source. */
export class Rng {
  constructor(seed) {
    const s = seed >>> 0 || 0x9e3779b9;
    this.x = s;
    this.y = 362436069;
    this.z = 521288629;
    this.w = (88675123 ^ s) >>> 0;
    for (let i = 0; i < 16; i++) this.next();
  }

  next() {
    const t = this.x ^ (this.x << 11);
    this.x = this.y;
    this.y = this.z;
    this.z = this.w;
    this.w = (this.w ^ (this.w >>> 19) ^ (t ^ (t >>> 8))) >>> 0;
    return this.w;
  }

  /** Uniform in [-1, 1). */
  bipolar() {
    return this.next() / 2147483648 - 1;
  }

  /** Uniform in [0, 1). */
  unit() {
    return this.next() / 4294967296;
  }
}

/** PolyBLEP correction: rounds off the jump in a naive saw or square so it doesn't alias. */
export function polyBlep(t, dt) {
  if (t < dt) {
    const x = t / dt;
    return x + x - x * x - 1;
  }
  if (t > 1 - dt) {
    const x = (t - 1) / dt;
    return x * x + x + x + 1;
  }
  return 0;
}

/** PolyBLAMP correction: rounds off a sharp corner. Scaled for a change in slope of 1 per sample. */
export function polyBlamp(t, dt) {
  if (t < dt) {
    const x = 1 - t / dt;
    return (x * x * x) / 6;
  }
  if (t > 1 - dt) {
    const x = (t - 1) / dt + 1;
    return (x * x * x) / 6;
  }
  return 0;
}

export const saw = (t, dt) => 2 * t - 1 - polyBlep(t, dt);

export function square(t, dt) {
  let half = t + 0.5;
  if (half >= 1) half -= 1;
  return (t < 0.5 ? 1 : -1) + polyBlep(t, dt) - polyBlep(half, dt);
}

/** Band-limited triangle, -1..1: lowest at phase 0, highest at phase 0.5. */
export function triangle(t, dt) {
  let half = t + 0.5;
  if (half >= 1) half -= 1;
  // The slope flips by 8 per cycle at each corner: up at the bottom, down at the top.
  return 1 - 4 * Math.abs(t - 0.5) + 8 * dt * (polyBlamp(t, dt) - polyBlamp(half, dt));
}

function smoothstep(x) {
  const c = clamp(x, 0, 1);
  return c * c * (3 - 2 * c);
}

/** Second-order filter (RBJ cookbook), direct form I so coefficients can change while running. */
export class Biquad {
  constructor() {
    this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0;
    this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0;
  }

  /** Band-pass with 0 dB at freq and roughly `octaves` between its -3 dB points. */
  setBandpass(freq, octaves, sampleRate) {
    const w0 = (TWO_PI * clamp(freq, 10, 0.45 * sampleRate)) / sampleRate;
    const sinW = Math.sin(w0);
    // Very wide bands near the top of the range put the poles on the unit circle; cap them.
    const alpha = Math.min(10, sinW * Math.sinh(((Math.LN2 / 2) * octaves * w0) / sinW));
    const a0 = 1 + alpha;
    this.b0 = alpha / a0;
    this.b1 = 0;
    this.b2 = -alpha / a0;
    this.a1 = (-2 * Math.cos(w0)) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  process(x) {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

const HILBERT_A = [0.6923878, 0.9360654322959, 0.988229522686, 0.9987488452737].map((c) => c * c);
const HILBERT_B = [0.4021921162426, 0.856171088242, 0.9722909545651, 0.9952884791278].map((c) => c * c);

/**
 * Splits a signal into two copies 90 degrees apart at every frequency (re and im): what's needed
 * to shift its frequency. Olli Niemitalo's pair of allpass chains.
 */
export class Hilbert {
  constructor() {
    this.coefA = Float64Array.from(HILBERT_A);
    this.coefB = Float64Array.from(HILBERT_B);
    this.stateA = new Float64Array(16); // per stage: x1, x2, y1, y2
    this.stateB = new Float64Array(16);
    this.delayedA = 0;
    this.re = 0;
    this.im = 0;
  }

  process(x) {
    const a = Hilbert.chain(x, this.coefA, this.stateA);
    this.re = this.delayedA;
    this.delayedA = a;
    this.im = Hilbert.chain(x, this.coefB, this.stateB);
  }

  /** Each stage: y[n] = c * (x[n] + y[n-2]) - x[n-2]. */
  static chain(input, coef, st) {
    let v = input;
    for (let k = 0; k < 4; k++) {
      const o = k * 4;
      const y = coef[k] * (v + st[o + 3]) - st[o + 1];
      st[o + 1] = st[o];
      st[o] = v;
      st[o + 3] = st[o + 2];
      st[o + 2] = y;
      v = y;
    }
    return v;
  }
}

/**
 * Turns one signal into a binaural pair: both ears hear the same signal, the left shifted down by
 * halfShiftHz and the right shifted up by it, so the ears differ by twice that.
 */
export class BinauralShifter {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.hilbert = new Hilbert();
    this.phase = 0;
    this.left = 0;
    this.right = 0;
  }

  process(x, halfShiftHz) {
    this.hilbert.process(x);
    this.phase += (TWO_PI * halfShiftHz) / this.sampleRate;
    if (this.phase >= TWO_PI) this.phase -= TWO_PI;
    const a = this.hilbert.re * Math.cos(this.phase);
    const b = this.hilbert.im * Math.sin(this.phase);
    this.left = a - b;
    this.right = a + b;
  }
}

/** Paul Kellet's pink filter: white noise in, -3 dB per octave out. */
class PinkFilter {
  constructor() {
    this.b0 = 0; this.b1 = 0; this.b2 = 0; this.b3 = 0; this.b4 = 0; this.b5 = 0; this.b6 = 0;
  }

  process(w) {
    this.b0 = 0.99886 * this.b0 + w * 0.0555179;
    this.b1 = 0.99332 * this.b1 + w * 0.0750759;
    this.b2 = 0.969 * this.b2 + w * 0.153852;
    this.b3 = 0.8665 * this.b3 + w * 0.3104856;
    this.b4 = 0.55 * this.b4 + w * 0.5329522;
    this.b5 = -0.7616 * this.b5 - w * 0.016898;
    const out = this.b0 + this.b1 + this.b2 + this.b3 + this.b4 + this.b5 + this.b6 + w * 0.5362;
    this.b6 = w * 0.115926;
    return out * 0.11;
  }
}

/** Slow random swells for the waves noise: each rises, then falls away, over 6 to 12 seconds. */
class Swell {
  constructor(sampleRate, rng) {
    this.sampleRate = sampleRate;
    this.rng = rng;
    this.pos = 0;
    this.step = 0;
    this.peak = 1;
    this.start();
    this.pos = rng.unit(); // begin part-way through a swell
  }

  start() {
    const seconds = 6 + 6 * this.rng.unit();
    this.step = 1 / (seconds * this.sampleRate);
    this.peak = 0.6 + 0.4 * this.rng.unit();
    this.pos = 0;
  }

  /** Moves on by `frames` samples and returns the swell level, 0..1. */
  advance(frames) {
    this.pos += this.step * frames;
    if (this.pos >= 1) this.start();
    const RISE = 0.35;
    const shape = this.pos < RISE ? smoothstep(this.pos / RISE) : 1 - smoothstep((this.pos - RISE) / (1 - RISE));
    return this.peak * shape;
  }
}

/**
 * Holds the noise at a steady level whatever its colour, pitch and width. It follows the level in
 * decibels, so even a 60 dB drop is made up within about a second. It turns down within a few
 * hundredths of a second when the noise gets louder, and an instant peak limiter holds down
 * whatever gets through before it does.
 */
class LevelControl {
  constructor(sampleRate, target) {
    this.sampleRate = sampleRate;
    this.target = target;
    this.meanSquareCoef = 1 - Math.exp(-1 / (0.03 * sampleRate));
    this.releaseCoef = Math.exp(-1 / (0.05 * sampleRate));
    this.ceiling = target * 4; // peaks above 4x the normal level are held down
    this.meanSquare = target * target;
    this.logPower = Math.log(target * target);
    this.gain = 1;
    this.gainStep = 0;
    this.peak = 0;
  }

  /** Call before each chunk of `frames` samples: sets the gain to glide to over the chunk. */
  beginChunk(frames) {
    const now = Math.log(this.meanSquare + 1e-20);
    const seconds = now > this.logPower ? 0.03 : 0.3;
    this.logPower += (now - this.logPower) * (1 - Math.exp(-frames / (seconds * this.sampleRate)));
    const next = Math.min(1000, this.target * Math.exp(-0.5 * this.logPower));
    this.gainStep = (next - this.gain) / frames;
  }

  process(x) {
    this.meanSquare += (x * x - this.meanSquare) * this.meanSquareCoef;
    this.gain += this.gainStep;
    const y = x * this.gain;
    const a = Math.abs(y);
    this.peak = a > this.peak ? a : this.peak * this.releaseCoef;
    return this.peak > this.ceiling ? y * (this.ceiling / this.peak) : y;
  }
}

// ---- The engine

const CHUNK = 64;
const CONTROL_SECONDS = 0.03;
const GAIN_SECONDS = 0.02;
const FADE_SECONDS = 0.1;
const CROSSFADE_SECONDS = 0.03;
const MIN_FREQ = 1;

// Tone levels (peak). The brighter waves are set lower so they sound about as loud.
const SINE_LEVEL = 0.5;
const TRIANGLE_LEVEL = 0.55;
const SQUARE_LEVEL = 0.25;
const SAW_LEVEL = 0.4;
const HOOVER_LEVEL = 0.15;
const HOOVER_SUB_LEVEL = 0.6;

// Hoover: five detuned saws plus a square an octave down. Index 2 is the undetuned voice, which
// sine, triangle, square and saw use.
const HOOVER_DETUNE_CENTS = [-19, -8, 0, 8, 19];
const SAWS = 5;
const SUB = 5;
const VOICES = 6;
const MAIN = 2;

const WHITE_LEVEL = 0.35;
const BROWN_STEP = 0.02;
const BROWN_LEVEL = 3.5;
const NOISE_LEVEL = 0.15; // RMS
const WAVES_LP_MIN = 300;
const WAVES_LP_RANGE = 3700;
const WAVES_FLOOR = 0.2;
const KNEE = 0.8;

const W_SINE = 0, W_TRIANGLE = 1, W_SQUARE = 2, W_SAW = 3, W_HOOVER = 4;
const N_WHITE = 0, N_PINK = 1, N_BROWN = 2, N_WAVES = 3;

function waveIndex(name) {
  const i = WAVEFORMS.indexOf(name);
  return i < 0 ? 0 : i;
}

function noiseIndex(name) {
  const i = NOISE_TYPES.indexOf(name);
  return i < 0 ? N_PINK : i;
}

/** Linear below the knee, then curves smoothly toward ±1 so the output never clips. */
function softClip(x) {
  const ax = Math.abs(x);
  if (ax <= KNEE) return x;
  const y = KNEE + (1 - KNEE) * Math.tanh((ax - KNEE) / (1 - KNEE));
  return x < 0 ? -y : y;
}

/**
 * Generates the sound. Set `params` (a DEFAULTS-shaped object) at any time; call render() from
 * the audio thread.
 */
export class SynthEngine {
  constructor(sampleRate = 48000, seed = 0x5eed) {
    this.sampleRate = sampleRate;
    this.params = { ...DEFAULTS };
    // The automation clock: seconds played so far. It only runs while playing, so stopping pauses
    // the automation and playing carries on from there.
    this.clock = 0;
    this.rng = new Rng(seed);
    const fs = sampleRate;

    this.ratios = new Float64Array(VOICES);
    for (let k = 0; k < VOICES; k++) this.ratios[k] = k === SUB ? 0.5 : 2 ** (HOOVER_DETUNE_CENTS[k] / 1200);
    this.phasesL = new Float64Array(VOICES);
    this.phasesR = new Float64Array(VOICES);
    for (let k = 0; k < VOICES; k++) {
      const ph = this.rng.unit(); // random so the hoover's voices don't all line up
      this.phasesL[k] = ph;
      this.phasesR[k] = ph;
    }
    this.wave = W_SINE;
    this.prevWave = W_SINE;
    this.waveMix = 1;

    this.pink = new PinkFilter();
    this.brown = 0;
    this.wavesLp = 0;
    this.swell = new Swell(fs, this.rng);
    this.noise = N_PINK;
    this.prevNoise = N_PINK;
    this.noiseMix = 1;
    this.band1 = new Biquad();
    this.band2 = new Biquad();
    this.level = new LevelControl(fs, NOISE_LEVEL);
    this.shifter = new BinauralShifter(fs);

    this.fade = 0;
    this.snapTo(this.params);
  }

  /** Moves the automation clock (rewind, or back to a saved place). */
  seekAutomation(seconds) {
    this.clock = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  }

  /** True once playback is off and the fade-out has finished. */
  get isIdle() {
    return !this.params.playing && this.fade === 0;
  }

  /** Fills `left` and `right` (Float32Arrays) with `frames` samples each. */
  render(left, right, frames = left.length) {
    const p = this.params;
    for (let done = 0; done < frames; done += CHUNK) {
      this.renderChunk(p, left, right, done, Math.min(CHUNK, frames - done));
    }
  }

  readTargets(p) {
    this.tLogTonePitch = Math.log(clamp(+p.tonePitch || DEFAULTS.tonePitch, Limits.TONE_PITCH_MIN, Limits.TONE_PITCH_MAX));
    this.tToneBeat = clamp(+p.toneBeat || 0, 0, Limits.BEAT_MAX);
    this.tLogNoisePitch = Math.log(clamp(+p.noisePitch || DEFAULTS.noisePitch, Limits.NOISE_PITCH_MIN, Limits.NOISE_PITCH_MAX));
    this.tNoiseWidth = clamp(+p.noiseWidth || DEFAULTS.noiseWidth, Limits.WIDTH_MIN, Limits.WIDTH_FULL);
    this.tNoiseBeat = clamp(+p.noiseBeat || 0, 0, Limits.BEAT_MAX);
    const v = clamp(+p.volume || 0, 0, 1);
    this.tVolume = v * v;
    const m = (clamp(+p.mix || 0, 0, 1) * Math.PI) / 2; // equal-power crossfade
    this.tToneGain = Math.cos(m);
    this.tNoiseGain = Math.sin(m);
    this.tBypass = p.noiseWidth >= Limits.WIDTH_FULL - 1e-3 ? 1 : 0;
    this.applyAutomation(p);
  }

  /** While a section's automation is on, its ramp sets the pitch or beat instead of the slider. */
  applyAutomation(p) {
    const tone = automationValueAt(p.toneAuto, this.clock);
    if (Number.isFinite(tone)) {
      if (p.toneAuto.target === 'pitch') {
        this.tLogTonePitch = Math.log(clamp(tone, Limits.TONE_PITCH_MIN, Limits.TONE_PITCH_MAX));
      } else {
        this.tToneBeat = clamp(tone, 0, Limits.BEAT_MAX);
      }
    }
    const noise = automationValueAt(p.noiseAuto, this.clock);
    if (Number.isFinite(noise)) {
      if (p.noiseAuto.target === 'pitch') {
        this.tLogNoisePitch = Math.log(clamp(noise, Limits.NOISE_PITCH_MIN, Limits.NOISE_PITCH_MAX));
      } else {
        this.tNoiseBeat = clamp(noise, 0, Limits.BEAT_MAX);
      }
    }
  }

  snapTo(p) {
    this.readTargets(p);
    this.logTonePitch = this.tLogTonePitch;
    this.toneBeat = this.tToneBeat;
    this.logNoisePitch = this.tLogNoisePitch;
    this.noiseWidth = this.tNoiseWidth;
    this.noiseBeat = this.tNoiseBeat;
    this.volume = this.tVolume;
    this.toneGain = this.tToneGain;
    this.noiseGain = this.tNoiseGain;
    this.bypass = this.tBypass;
    this.wave = waveIndex(p.waveform);
    this.waveMix = 1;
    this.noise = noiseIndex(p.noiseType);
    this.noiseMix = 1;
  }

  renderChunk(p, left, right, start, n) {
    const fs = this.sampleRate;
    if (this.fade === 0) {
      if (!p.playing) {
        left.fill(0, start, start + n);
        right.fill(0, start, start + n);
        return;
      }
      this.snapTo(p); // starting from silence: jump straight to the current settings
    }
    this.readTargets(p);
    const w = waveIndex(p.waveform);
    if (w !== this.wave) {
      this.prevWave = this.wave;
      this.wave = w;
      this.waveMix = 0;
    }
    const nt = noiseIndex(p.noiseType);
    if (nt !== this.noise) {
      this.prevNoise = this.noise;
      this.noise = nt;
      this.noiseMix = 0;
    }

    // Controls: glide toward their targets.
    const c = 1 - Math.exp(-n / (CONTROL_SECONDS * fs));
    this.logTonePitch += (this.tLogTonePitch - this.logTonePitch) * c;
    this.toneBeat += (this.tToneBeat - this.toneBeat) * c;
    this.logNoisePitch += (this.tLogNoisePitch - this.logNoisePitch) * c;
    this.noiseWidth += (this.tNoiseWidth - this.noiseWidth) * c;
    this.noiseBeat += (this.tNoiseBeat - this.noiseBeat) * c;

    const tonePitch = Math.exp(this.logTonePitch);
    const dtL = Math.max(MIN_FREQ, tonePitch - this.toneBeat / 2) / fs;
    const dtR = (tonePitch + this.toneBeat / 2) / fs;
    const noisePitch = Math.exp(this.logNoisePitch);
    this.band1.setBandpass(noisePitch, this.noiseWidth, fs);
    this.band2.setBandpass(noisePitch, this.noiseWidth, fs);
    const halfShift = this.noiseBeat / 2;

    const env = this.swell.advance(n);
    const wavesLpCoef = 1 - Math.exp((-TWO_PI * (WAVES_LP_MIN + WAVES_LP_RANGE * env * env)) / fs);
    const wavesLevel = WAVES_FLOOR + (1 - WAVES_FLOOR) * env;

    // Gains: glide per chunk, ramp linearly inside it.
    const g = 1 - Math.exp(-n / (GAIN_SECONDS * fs));
    let vol = this.volume;
    this.volume += (this.tVolume - this.volume) * g;
    const dVol = (this.volume - vol) / n;
    let tg = this.toneGain;
    this.toneGain += (this.tToneGain - this.toneGain) * g;
    const dTone = (this.toneGain - tg) / n;
    let ng = this.noiseGain;
    this.noiseGain += (this.tNoiseGain - this.noiseGain) * g;
    const dNoise = (this.noiseGain - ng) / n;
    let bp = this.bypass;
    this.bypass += (this.tBypass - this.bypass) * g;
    const dBypass = (this.bypass - bp) / n;

    this.level.beginChunk(n);
    const fadeStep = (p.playing ? 1 : -1) / (FADE_SECONDS * fs);
    const xStep = 1 / (CROSSFADE_SECONDS * fs);
    const rng = this.rng;
    const shifter = this.shifter;

    for (let i = 0; i < n; i++) {
      vol += dVol;
      tg += dTone;
      ng += dNoise;
      bp += dBypass;
      this.fade = clamp(this.fade + fadeStep, 0, 1);

      // Tone
      this.advance(this.phasesL, dtL);
      this.advance(this.phasesR, dtR);
      let toneL = this.toneSample(this.wave, this.phasesL, dtL);
      let toneR = this.toneSample(this.wave, this.phasesR, dtR);
      if (this.waveMix < 1) {
        const old = 1 - this.waveMix;
        toneL = toneL * this.waveMix + this.toneSample(this.prevWave, this.phasesL, dtL) * old;
        toneR = toneR * this.waveMix + this.toneSample(this.prevWave, this.phasesR, dtR) * old;
        this.waveMix = Math.min(1, this.waveMix + xStep);
      }

      // Noise: every colour runs all the time, so switching between them is seamless.
      const white = rng.bipolar();
      const pinkOut = this.pink.process(white);
      this.brown = (this.brown + BROWN_STEP * white) / (1 + BROWN_STEP);
      const brownOut = this.brown * BROWN_LEVEL;
      this.wavesLp += (0.5 * (brownOut + pinkOut) - this.wavesLp) * wavesLpCoef;
      let src = SynthEngine.noiseSample(this.noise, white, pinkOut, brownOut, this.wavesLp);
      let wavesWeight = this.noise === N_WAVES ? 1 : 0;
      if (this.noiseMix < 1) {
        const old = 1 - this.noiseMix;
        src = src * this.noiseMix + SynthEngine.noiseSample(this.prevNoise, white, pinkOut, brownOut, this.wavesLp) * old;
        wavesWeight *= this.noiseMix;
        if (this.prevNoise === N_WAVES) wavesWeight += old;
        this.noiseMix = Math.min(1, this.noiseMix + xStep);
      }

      // Band-pass ("pitch" and "width"), then even out the level.
      const banded = this.band2.process(this.band1.process(src));
      let nz = this.level.process(banded + (src - banded) * bp);
      nz *= 1 + wavesWeight * (wavesLevel - 1);
      shifter.process(nz, halfShift);

      const gain = vol * this.fade * this.fade;
      left[start + i] = softClip((toneL * tg + shifter.left * ng) * gain);
      right[start + i] = softClip((toneR * tg + shifter.right * ng) * gain);
    }
    if (p.playing) this.clock += n / fs;
  }

  advance(phases, dt) {
    const ratios = this.ratios;
    for (let k = 0; k < VOICES; k++) {
      let v = phases[k] + dt * ratios[k];
      if (v >= 1) v -= 1;
      phases[k] = v;
    }
  }

  toneSample(w, ph, dt) {
    switch (w) {
      case W_SINE: return SINE_LEVEL * Math.sin(TWO_PI * ph[MAIN]);
      case W_TRIANGLE: return TRIANGLE_LEVEL * triangle(ph[MAIN], dt);
      case W_SQUARE: return SQUARE_LEVEL * square(ph[MAIN], dt);
      case W_SAW: return SAW_LEVEL * saw(ph[MAIN], dt);
      default: {
        let s = 0;
        for (let k = 0; k < SAWS; k++) s += saw(ph[k], dt * this.ratios[k]);
        return HOOVER_LEVEL * (s + HOOVER_SUB_LEVEL * square(ph[SUB], dt * this.ratios[SUB]));
      }
    }
  }

  static noiseSample(type, white, pink, brown, waves) {
    switch (type) {
      case N_WHITE: return white * WHITE_LEVEL;
      case N_PINK: return pink;
      case N_BROWN: return brown;
      default: return waves;
    }
  }
}

// ---- The AudioWorklet side. Skipped outside a worklet (the main page and the tests).
//
// Page to worklet: { params } (new settings) or { seek, id } (move the automation clock).
// Worklet to page: { clock, id, idle }: where the automation is, a few times a second while it
// moves; `id` is the last seek applied, so the page can ignore reports from before a seek; `idle`
// says it has faded out after stop, so the page can pause the audio.

const REPORT_SECONDS = 0.05;

if (typeof AudioWorkletProcessor !== 'undefined') {
  class SynthProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.engine = new SynthEngine(sampleRate);
      this.wasIdle = true;
      this.seekId = 0;
      this.sinceReport = 0;
      this.reported = 0;
      this.port.onmessage = (e) => {
        const m = e.data;
        if (m.params) this.engine.params = m.params;
        if (typeof m.seek === 'number') {
          this.engine.seekAutomation(m.seek);
          this.seekId = m.id;
        }
      };
    }

    process(inputs, outputs) {
      const out = outputs[0];
      const left = out[0];
      const right = out[1] || out[0];
      const engine = this.engine;
      engine.render(left, right, left.length);
      const idle = engine.isIdle;
      const goneIdle = idle && !this.wasIdle;
      this.wasIdle = idle;
      this.sinceReport += left.length;
      const moved = engine.clock !== this.reported;
      if (goneIdle || (moved && this.sinceReport >= REPORT_SECONDS * sampleRate)) {
        this.port.postMessage({ clock: engine.clock, id: this.seekId, idle: goneIdle });
        this.reported = engine.clock;
        this.sinceReport = 0;
      }
      return true;
    }
  }
  registerProcessor('binabapp-synth', SynthProcessor);
}
