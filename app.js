// The page: wires the controls to the sound engine (synth.js, running in an AudioWorklet).

import { NOISE_TYPES, WAVEFORMS } from './synth.js';
import {
  STORAGE_KEY, Scales, Specs, beatText, decodeSettings, encodeSettings, hzText, percentText, plain, widthText,
} from './model.js';

const VERSION = '20261206.1904-98821d7+'; // stamped by publish.sh
const DEV = VERSION.startsWith('__');
const FEEDBACK_URL = ''; // e.g. a mailto: link or a form; the footer link appears once this is set

const $ = (selector, root = document) => root.querySelector(selector);

// iPhones and iPads: only their Safari has navigator.standalone.
const IPHONE = 'standalone' in navigator;

// ---- Settings

function loadSettings() {
  try {
    return decodeSettings(localStorage.getItem(STORAGE_KEY));
  } catch {
    return decodeSettings(null); // storage unavailable (e.g. some private modes)
  }
}

function saveSettings(p) {
  try {
    localStorage.setItem(STORAGE_KEY, encodeSettings(p));
  } catch {
    // storage full or unavailable: carry on without saving
  }
}

let params = loadSettings();

function update(change) {
  const previous = params;
  params = { ...previous, ...change };
  audio.send(params);
  if (params.playing !== previous.playing) {
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = params.playing ? 'playing' : 'paused';
    if (IPHONE) keepScreenOn(params.playing);
  }
  // Save every change except play/stop.
  if (encodeSettings(params) !== encodeSettings(previous)) saveSettings(params);
  render();
}

// ---- Sound

const audio = {
  ctx: null,
  node: null,
  ready: null,
  /** The media the phone sees playing, so it keeps the sound going (see start). */
  element: null,
  /** iPhones only: the sound's way into the element. */
  stream: null,

  send(p) {
    if (this.node) this.node.port.postMessage(p);
  },

  /** Must be called straight from the play tap: iPhones only allow sound to start inside a tap. */
  start() {
    // Play like a music app, even with the iPhone's silent switch on (Safari 17+).
    if (navigator.audioSession) {
      try {
        navigator.audioSession.type = 'playback';
      } catch {
        // older Safari: nothing to do
      }
    }
    if (!this.ctx) {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context || !('audioWorklet' in Context.prototype)) {
        return Promise.reject(new Error('Web Audio worklets are not supported'));
      }
      // Ask for a 0.1 s buffer. With 'playback', Brave on a Pixel 8 made the sound in 21 ms slices
      // and dropped a few in the first second after play (clicks); with 0.1 s it dropped none, and
      // the sound is no later than with 'playback' (about a quarter of a second either way).
      try {
        this.ctx = new Context({ latencyHint: 0.1 });
      } catch {
        this.ctx = new Context({ latencyHint: 'playback' }); // browsers that only take named hints
      }
      // If the browser stops the sound (another app took over, a phone call), show it as stopped.
      this.ctx.onstatechange = () => {
        if (this.ctx.state !== 'running' && params.playing) update({ playing: false });
      };
      // Phones pause a page's own sound when the screen goes off or another app comes up, but let
      // media (music, podcasts) carry on, with play/stop in the notification and on the lock
      // screen. So an <audio> element plays alongside, as the media the phone sees.
      if (IPHONE && this.ctx.createMediaStreamDestination) {
        // iPhones: the sound itself goes out through it, as a live stream. Reported to keep
        // playing on a locked iPhone; untested here.
        this.stream = this.ctx.createMediaStreamDestination();
        this.element = new Audio();
        this.element.srcObject = this.stream.stream;
      } else {
        // Elsewhere the sound goes out directly, and the element loops a silent recording.
        // Android browsers don't count a live stream as media: no notification, and Android may
        // close the browser with the screen off. (Measured in Brave on a Pixel 8.)
        this.element = new Audio(silentRecording());
        this.element.loop = true;
      }
      // The browser paused it (a call, another app playing): show it as stopped.
      this.element.addEventListener('pause', () => {
        if (params.playing) update({ playing: false });
      });
      // The browser carried on after a call: so does the sound.
      this.element.addEventListener('play', () => {
        if (!params.playing) setPlaying(true);
      });
      this.ready = this.ctx.audioWorklet.addModule('synth.js').then(() => {
        this.node = new AudioWorkletNode(this.ctx, 'binabapp-synth', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        // Once it has faded out after stop, pause the audio so it doesn't use battery.
        this.node.port.onmessage = (e) => {
          if (e.data !== 'idle' || params.playing) return;
          if (this.ctx.state === 'running') this.ctx.suspend();
          if (this.element && !this.element.paused) this.element.pause();
        };
        this.connect();
        this.node.port.postMessage(params);
      });
    }
    const starting = [this.ctx.resume(), this.ready];
    if (this.element) {
      starting.push(
        this.element.play().catch((err) => {
          // This browser won't play the element: play the sound directly (it may stop with the
          // screen).
          console.warn('Playing without the <audio> element:', err);
          this.element = null;
          this.stream = null;
          this.connect();
        }),
      );
    }
    return Promise.all(starting);
  },

  connect() {
    if (!this.node) return;
    this.node.disconnect();
    this.node.connect(this.stream ?? this.ctx.destination);
  },
};

/** A 10 s silent WAV (Chrome only puts media of 5 s or more in the notification), as a blob URL. */
function silentRecording() {
  const rate = 8000;
  const frames = rate * 10;
  const wav = new DataView(new ArrayBuffer(44 + frames * 2)); // 16-bit mono; the samples stay 0
  const text = (at, s) => [...s].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  wav.setUint32(4, 36 + frames * 2, true);
  text(8, 'WAVEfmt ');
  wav.setUint32(16, 16, true); // format chunk size
  wav.setUint16(20, 1, true); // PCM
  wav.setUint16(22, 1, true); // mono
  wav.setUint32(24, rate, true);
  wav.setUint32(28, rate * 2, true); // bytes per second
  wav.setUint16(32, 2, true); // bytes per frame
  wav.setUint16(34, 16, true); // bits per sample
  text(36, 'data');
  wav.setUint32(40, frames * 2, true);
  return URL.createObjectURL(new Blob([wav.buffer], { type: 'audio/wav' }));
}

// ---- Play/stop from the notification, the lock screen and headset buttons

if ('mediaSession' in navigator) {
  navigator.mediaSession.metadata = new MediaMetadata({
    title: 'Binabapp',
    artwork: [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
  for (const [action, handler] of [
    ['play', () => setPlaying(true)],
    ['pause', () => setPlaying(false)],
    ['stop', () => setPlaying(false)],
  ]) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // this browser doesn't know that action
    }
  }
}

// ---- Keeping the screen on while playing, on iPhones only
//
// Elsewhere the sound carries on with the screen off. iPhones should too (the <audio> element
// above), but that's untested on a real one, so the screen stays on there for now.
let wakeLock = null;

async function keepScreenOn(on) {
  try {
    if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    // not allowed right now (e.g. battery saver): the screen may turn off
  }
}

// The browser drops the wake lock when the page is hidden; take it again on return.
document.addEventListener('visibilitychange', () => {
  if (IPHONE && document.visibilityState === 'visible' && params.playing) keepScreenOn(true);
});

// ---- Controls

const SLIDERS = {
  volume: { toPos: Scales.linear, fromPos: (x) => Math.round(x * 100) / 100, text: percentText, spec: Specs.volume, percent: true },
  mix: { toPos: Scales.linear, fromPos: (x) => Math.round(x * 100) / 100, text: percentText, spec: Specs.mix, percent: true },
  tonePitch: { toPos: Scales.toneToPos, fromPos: Scales.posToTone, text: hzText, spec: Specs.tonePitch },
  toneBeat: { toPos: Scales.beatToPos, fromPos: Scales.posToBeat, text: beatText, spec: Specs.toneBeat },
  noisePitch: { toPos: Scales.noiseToPos, fromPos: Scales.posToNoise, text: hzText, spec: Specs.noisePitch },
  noiseWidth: { toPos: Scales.widthToPos, fromPos: Scales.posToWidth, text: widthText, spec: Specs.noiseWidth },
  noiseBeat: { toPos: Scales.beatToPos, fromPos: Scales.posToBeat, text: beatText, spec: Specs.noiseBeat },
};

const CHOICES = { waveform: WAVEFORMS, noiseType: NOISE_TYPES };

const playButton = $('#play');
const message = $('#message');

function showMessage(text) {
  message.textContent = text;
  message.hidden = !text;
}

function setPlaying(on) {
  if (on === params.playing) return;
  if (!on) {
    update({ playing: false });
    return;
  }
  showMessage('');
  update({ playing: true });
  audio.start().catch((err) => {
    console.error(err);
    update({ playing: false });
    showMessage("Sorry, this browser can't play the sound. Try an up-to-date Safari, Chrome or Firefox.");
  });
}

playButton.addEventListener('click', () => setPlaying(!params.playing));

for (const row of document.querySelectorAll('.slider')) {
  const key = row.dataset.key;
  const cfg = SLIDERS[key];
  const input = $('input', row);
  input.setAttribute('aria-label', cfg.spec.title);
  input.addEventListener('input', () => update({ [key]: cfg.fromPos(Number(input.value)) }));
  const value = $('.value', row);
  value.setAttribute('aria-label', `type ${cfg.spec.title}`);
  value.addEventListener('click', () => openNumberBox(key));
}

for (const group of document.querySelectorAll('.choices')) {
  const key = group.dataset.key;
  for (const option of CHOICES[key]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'radio');
    button.textContent = option;
    button.dataset.option = option;
    button.addEventListener('click', () => update({ [key]: option }));
    group.append(button);
  }
}

function render() {
  playButton.textContent = params.playing ? 'stop' : 'play';
  playButton.classList.toggle('on', params.playing);
  playButton.setAttribute('aria-pressed', String(params.playing));

  for (const row of document.querySelectorAll('.slider')) {
    const key = row.dataset.key;
    const cfg = SLIDERS[key];
    const pos = cfg.toPos(params[key]);
    const input = $('input', row);
    input.value = String(pos);
    input.style.setProperty('--pos', `${pos * 100}%`);
    $('.value', row).textContent = cfg.text(params[key]);
  }

  for (const group of document.querySelectorAll('.choices')) {
    for (const button of group.children) {
      button.setAttribute('aria-checked', String(button.dataset.option === params[group.dataset.key]));
    }
  }
}

// ---- The box for typing an exact number

const numberBox = $('#number');
const numberInput = $('#number-input');
const numberSet = $('#number-set');
let editing = null;

function typedValue() {
  return editing ? editing.spec.parse(numberInput.value) : null;
}

function checkTyped() {
  const ok = typedValue() !== null;
  numberSet.disabled = !ok;
  $('.field', numberBox).classList.toggle('error', !ok);
  $('#number-range').classList.toggle('error', !ok);
}

function openNumberBox(key) {
  const cfg = SLIDERS[key];
  editing = { key, cfg, spec: cfg.spec };
  $('#number-title').textContent = cfg.spec.title;
  $('#number-unit').textContent = cfg.spec.unit;
  $('#number-range').textContent = cfg.spec.rangeText;
  numberInput.inputMode = cfg.spec.decimals === 0 ? 'numeric' : 'decimal';
  const current = cfg.percent ? params[key] * 100 : params[key];
  numberInput.value = plain(current, cfg.spec.decimals);
  checkTyped();
  numberBox.showModal();
  // Select the current value, so typing replaces it.
  numberInput.focus();
  numberInput.setSelectionRange(0, numberInput.value.length);
}

numberInput.addEventListener('input', checkTyped);
$('#number-cancel').addEventListener('click', () => numberBox.close());
numberBox.addEventListener('click', (e) => {
  if (e.target === numberBox) numberBox.close(); // a tap outside the box
});
$('form', numberBox).addEventListener('submit', (e) => {
  e.preventDefault();
  const v = typedValue();
  if (v === null) return;
  update({ [editing.key]: editing.cfg.percent ? v / 100 : v });
  numberBox.close();
});

// ---- Footer, offline support

$('#version').textContent = DEV ? 'dev version' : `test version ${VERSION}`;
if (FEEDBACK_URL) {
  const link = $('#feedback');
  link.href = FEEDBACK_URL;
  link.hidden = false;
}
// iPhone Safari, not yet on the home screen: say how to put it there.
$('#install').hidden = navigator.standalone !== false;

// Offline support only for published versions; in development it would serve stale files.
if (!DEV && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('offline support unavailable', err));
}

render();
