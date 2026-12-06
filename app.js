// The page: wires the controls to the sound engine (synth.js, running in an AudioWorklet).

import { NOISE_TYPES, WAVEFORMS } from './synth.js';
import {
  STORAGE_KEY, Scales, Specs, beatText, decodeSettings, encodeSettings, hzText, percentText, plain, widthText,
} from './model.js';

const VERSION = '20261206.0348-b0f97ef+'; // stamped by publish.sh
const DEV = VERSION.startsWith('__');
const FEEDBACK_URL = ''; // e.g. a mailto: link or a form; the footer link appears once this is set

const $ = (selector, root = document) => root.querySelector(selector);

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
  if (params.playing !== previous.playing) keepScreenOn(params.playing);
  // Save every change except play/stop.
  if (encodeSettings(params) !== encodeSettings(previous)) saveSettings(params);
  render();
}

// ---- Sound

const audio = {
  ctx: null,
  node: null,
  ready: null,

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
      this.ctx = new Context({ latencyHint: 'playback' });
      // If the browser stops the sound (another app took over, a phone call), show it as stopped.
      this.ctx.onstatechange = () => {
        if (this.ctx.state !== 'running' && params.playing) update({ playing: false });
      };
      this.ready = this.ctx.audioWorklet.addModule('synth.js').then(() => {
        this.node = new AudioWorkletNode(this.ctx, 'binabapp-synth', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        // Once it has faded out after stop, pause the audio so it doesn't use battery.
        this.node.port.onmessage = (e) => {
          if (e.data === 'idle' && !params.playing && this.ctx.state === 'running') this.ctx.suspend();
        };
        this.node.connect(this.ctx.destination);
        this.node.port.postMessage(params);
      });
    }
    return Promise.all([this.ctx.resume(), this.ready]);
  },
};

// ---- Keeping the screen on while playing (the sound stops if the phone locks)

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
  if (document.visibilityState === 'visible' && params.playing) keepScreenOn(true);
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

playButton.addEventListener('click', () => {
  if (params.playing) {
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
});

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
