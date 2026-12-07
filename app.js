// The page: wires the controls to the sound engine (synth.js, running in an AudioWorklet).

import {
  AUTO_SHAPES, AUTO_TARGETS, AutoLimits, DEFAULTS, NOISE_TYPES, WAVEFORMS, activeRamp, automationValueAt,
  rampPositionAt, rampProgress,
} from './synth.js';
import {
  AUTO_SECONDS_KEY, STORAGE_KEY, Scales, Specs, beatText, decodeAutomationSeconds, decodeSettings,
  encodeAutomationSeconds, encodeSettings, hzText, percentText, plain, retitled, secondsText, widthText,
} from './model.js';

const VERSION = '20261207.0626-cfb499b+'; // stamped by publish.sh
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
    clock.at = 0; // wait for the sound's next report before moving on by itself
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = params.playing ? 'playing' : 'paused';
    if (IPHONE) keepScreenOn(params.playing);
  }
  // Save every change except play/stop.
  if (encodeSettings(params) !== encodeSettings(previous)) saveSettings(params);
  render();
}

// ---- The automation clock: seconds played so far, for both sections. The sound engine keeps
// it (it only runs while playing) and reports it a few times a second; in between, the page moves
// it on by itself so the marker glides. It's saved, so it carries on after the page is closed.

const SAVE_CLOCK_MS = 10_000;

const clock = {
  seconds: 0,
  /** performance.now() at the last report while playing; 0 when there's none to go on from. */
  at: 0,
  /** Counts seeks, so reports from before the latest one are ignored. */
  seekId: 0,
  savedAt: 0,

  now() {
    if (!params.playing || !this.at) return this.seconds;
    return this.seconds + Math.min(0.25, (performance.now() - this.at) / 1000);
  },

  /** A report from the sound engine. */
  report(m) {
    if (m.id !== this.seekId) return;
    this.seconds = m.clock;
    this.at = params.playing ? performance.now() : 0;
    if (m.idle || performance.now() - this.savedAt > SAVE_CLOCK_MS) this.save();
  },

  /** Moves it (rewind, reset). */
  seek(seconds) {
    this.seekId++;
    this.seconds = seconds;
    this.at = 0;
    audio.seek();
    this.save();
    render();
  },

  load() {
    try {
      this.seconds = decodeAutomationSeconds(localStorage.getItem(AUTO_SECONDS_KEY));
    } catch {
      this.seconds = 0; // storage unavailable
    }
  },

  save() {
    this.savedAt = performance.now();
    try {
      localStorage.setItem(AUTO_SECONDS_KEY, encodeAutomationSeconds(this.now()));
    } catch {
      // storage full or unavailable: carry on without saving
    }
  },
};
clock.load();

// Leaving the page (or the phone hiding it): keep the automation's place.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') clock.save();
});
window.addEventListener('pagehide', () => clock.save());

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
    if (this.node) this.node.port.postMessage({ params: p });
  },

  /** Hands the clock to the engine. */
  seek() {
    if (this.node) this.node.port.postMessage({ seek: clock.seconds, id: clock.seekId });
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
        this.node.port.onmessage = (e) => {
          clock.report(e.data);
          // Once it has faded out after stop, pause the audio so it doesn't use battery.
          if (!e.data.idle || params.playing) return;
          if (this.ctx.state === 'running') this.ctx.suspend();
          if (this.element && !this.element.paused) this.element.pause();
        };
        this.connect();
        this.seek();
        this.send(params);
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

// `auto`: the automation that can move this slider, and the target it moves it as.
const SLIDERS = {
  volume: { toPos: Scales.linear, fromPos: (x) => Math.round(x * 100) / 100, text: percentText, spec: Specs.volume, percent: true },
  mix: { toPos: Scales.linear, fromPos: (x) => Math.round(x * 100) / 100, text: percentText, spec: Specs.mix, percent: true },
  tonePitch: { toPos: Scales.toneToPos, fromPos: Scales.posToTone, text: hzText, spec: Specs.tonePitch, auto: ['toneAuto', 'pitch'] },
  toneBeat: { toPos: Scales.beatToPos, fromPos: Scales.posToBeat, text: beatText, spec: Specs.toneBeat, auto: ['toneAuto', 'beat'] },
  noisePitch: { toPos: Scales.noiseToPos, fromPos: Scales.posToNoise, text: hzText, spec: Specs.noisePitch, auto: ['noiseAuto', 'pitch'] },
  noiseWidth: { toPos: Scales.widthToPos, fromPos: Scales.posToWidth, text: widthText, spec: Specs.noiseWidth },
  noiseBeat: { toPos: Scales.beatToPos, fromPos: Scales.posToBeat, text: beatText, spec: Specs.noiseBeat, auto: ['noiseAuto', 'beat'] },
};

/** True while an automation moves this slider. */
function automated(cfg) {
  return Boolean(cfg.auto) && params[cfg.auto[0]].target === cfg.auto[1];
}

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

const sliderRows = [...document.querySelectorAll('#main-screen .slider')];

for (const row of sliderRows) {
  const key = row.dataset.key;
  const cfg = SLIDERS[key];
  const input = $('input', row);
  input.setAttribute('aria-label', cfg.spec.title);
  input.addEventListener('input', () => update({ [key]: cfg.fromPos(Number(input.value)) }));
  const value = $('.value', row);
  value.setAttribute('aria-label', `type ${cfg.spec.title}`);
  value.addEventListener('click', () =>
    openNumberBox({
      spec: cfg.spec,
      current: cfg.percent ? params[key] * 100 : params[key],
      onSet: (v) => update({ [key]: cfg.percent ? v / 100 : v }),
    }),
  );
}

/** Shows a slider at its value, or, while automated, greyed out at the automation's value. */
function showSlider(row, seconds) {
  const cfg = SLIDERS[row.dataset.key];
  const auto = automated(cfg);
  const v = auto ? automationValueAt(params[cfg.auto[0]], seconds) : params[row.dataset.key];
  const pos = cfg.toPos(v);
  const input = $('input', row);
  input.value = String(pos);
  input.style.setProperty('--pos', `${pos * 100}%`);
  input.disabled = auto;
  const value = $('.value', row);
  value.textContent = cfg.text(v);
  value.disabled = auto;
  row.classList.toggle('auto', auto);
}

for (const group of document.querySelectorAll('#main-screen .choices')) {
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

  const seconds = clock.now();
  for (const row of sliderRows) showSlider(row, seconds);

  for (const group of document.querySelectorAll('#main-screen .choices')) {
    for (const button of group.children) {
      button.setAttribute('aria-checked', String(button.dataset.option === params[group.dataset.key]));
    }
  }

  for (const section of sections) renderSection(section);
  showClock(seconds);
  keepTicking();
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

/** Asks for a number: `spec` says which numbers are allowed, `onSet` gets the one typed. */
function openNumberBox({ spec, current, onSet }) {
  editing = { spec, onSet };
  $('#number-title').textContent = spec.title;
  $('#number-unit').textContent = spec.unit;
  $('#number-range').textContent = spec.rangeText;
  numberInput.inputMode = spec.decimals === 0 ? 'numeric' : 'decimal';
  numberInput.value = plain(current, spec.decimals);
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
  editing.onSet(v);
  numberBox.close();
});

// ---- Screens: the main one, and automation. The phone's back gesture goes back to the main one.

const mainScreen = $('#main-screen');
const automationScreen = $('#automation-screen');
let mainScroll = 0;

function showScreen(automation) {
  if (automation === !automationScreen.hidden) return;
  if (automation) mainScroll = window.scrollY;
  mainScreen.hidden = automation;
  automationScreen.hidden = !automation;
  render();
  window.scrollTo(0, automation ? 0 : mainScroll);
}

$('#open-automation').addEventListener('click', () => {
  history.pushState({ screen: 'automation' }, '');
  showScreen(true);
});
$('#automation-ok').addEventListener('click', () => history.back());
window.addEventListener('popstate', () => showScreen(history.state?.screen === 'automation'));

$('#rewind').addEventListener('click', () => clock.seek(0));

const confirmBox = $('#confirm');
$('#automation-reset').addEventListener('click', () => confirmBox.showModal());
$('#confirm-cancel').addEventListener('click', () => confirmBox.close());
confirmBox.addEventListener('click', (e) => {
  if (e.target === confirmBox) confirmBox.close(); // a tap outside the box
});
$('form', confirmBox).addEventListener('submit', (e) => {
  e.preventDefault();
  confirmBox.close();
  // Both automations back to how they started (off), and rewound. Other settings stay.
  update({ toneAuto: DEFAULTS.toneAuto, noiseAuto: DEFAULTS.noiseAuto });
  clock.seek(0);
});

// ---- The automation screen: per section, what it moves, a shape, and the ramp as a graph

const SVG = 'http://www.w3.org/2000/svg';
const INSET = 14; // keeps the circle inside the frame
const ARROW_ROOM = 34; // hold: room for the arrow after the end
const CIRCLE_R = 11;
const MARKER_R = 6;
const DRAG_START = 8; // px sideways before a touch counts as dragging the circle

const PITCH_SPECS = { toneAuto: Specs.tonePitch, noiseAuto: Specs.noisePitch };
const BEAT_SPECS = { toneAuto: Specs.toneBeat, noiseAuto: Specs.noiseBeat };

function el(tag, attrs = {}, parent = null) {
  const e = tag.startsWith('svg:') ? document.createElementNS(SVG, tag.slice(4)) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.append(e);
  return e;
}

function choiceButtons(parent, label, options, onPick) {
  const group = el('div', { class: 'choices', role: 'radiogroup', 'aria-label': label }, parent);
  for (const option of options) {
    const button = el('button', { type: 'button', role: 'radio', 'data-option': option }, group);
    button.textContent = option;
    button.addEventListener('click', () => onPick(option));
  }
  return group;
}

function setChecked(group, value) {
  for (const button of group.children) button.setAttribute('aria-checked', String(button.dataset.option === value));
}

/** Changes the section's ramp in use. */
function changeRamp(key, change) {
  const a = params[key];
  const r = activeRamp(a);
  if (r) update({ [key]: { ...a, [a.target]: { ...r, ...change } } });
}

function buildSection(root) {
  const key = root.dataset.section;
  const name = root.dataset.name;
  const s = { key, root };
  el('h2', {}, root).textContent = name;
  el('p', { class: 'label' }, root).textContent = 'parameter';
  s.targets = choiceButtons(root, `${name} automation parameter`, AUTO_TARGETS, (t) =>
    update({ [key]: { ...params[key], target: t } }),
  );
  s.on = el('div', {}, root);
  el('p', { class: 'label' }, s.on).textContent = 'shape';
  s.shapes = choiceButtons(s.on, `${name} automation shape`, AUTO_SHAPES, (shape) => changeRamp(key, { shape }));

  // The graph: y labels | plot, and the time underneath.
  const graph = el('div', { class: 'graph', style: 'margin-top: 8px' }, s.on);
  const main = el('div', { class: 'graph-main' }, graph);
  const ylabels = el('div', { class: 'ylabels' }, main);
  s.top = el('button', { type: 'button', class: 'tap' }, ylabels);
  s.bottom = el('button', { type: 'button', class: 'tap' }, ylabels);
  s.plot = el('div', { class: 'plot' }, main);
  const svg = el('svg:svg', { 'aria-hidden': 'true' }, s.plot);
  s.svg = svg;
  s.frame = el('svg:rect', { class: 'frame' }, svg);
  s.line = el('svg:polyline', { class: 'line' }, svg);
  s.holdLine = el('svg:line', { class: 'line' }, svg);
  s.holdHead = el('svg:polygon', { class: 'ink' }, svg);
  s.repeatDrop = el('svg:line', { class: 'line dashed' }, svg);
  s.circle = el('svg:circle', { class: 'circle', r: CIRCLE_R }, svg);
  s.nowLine = el('svg:line', { class: 'now' }, svg);
  s.nowRing = el('svg:circle', { class: 'paper', r: MARKER_R + 2 }, svg);
  s.nowDot = el('svg:circle', { class: 'ink', r: MARKER_R }, svg);
  s.turn = el('button', { type: 'button', class: 'tap turn', 'aria-label': 'type turn time' }, s.plot);
  const xlabel = el('div', { class: 'xlabel' }, graph);
  s.seconds = el('button', { type: 'button', class: 'tap', 'aria-label': 'type time' }, xlabel);

  // Typing the numbers. The y labels are "from" and "to", the higher one on top.
  const typeValue = (field) => {
    const a = params[key];
    const spec = (a.target === 'pitch' ? PITCH_SPECS : BEAT_SPECS)[key];
    openNumberBox({ spec: retitled(spec, field), current: activeRamp(a)[field], onSet: (v) => changeRamp(key, { [field]: v }) });
  };
  s.top.addEventListener('click', () => typeValue(s.topField));
  s.bottom.addEventListener('click', () => typeValue(s.topField === 'to' ? 'from' : 'to'));
  s.seconds.addEventListener('click', () => {
    const r = activeRamp(params[key]);
    openNumberBox({ spec: Specs.autoSeconds, current: r.seconds, onSet: (v) => changeRamp(key, { seconds: v }) });
  });
  s.turn.addEventListener('click', () => {
    const r = activeRamp(params[key]);
    openNumberBox({
      spec: Specs.autoTurn(r.seconds),
      current: Math.round(r.turn * r.seconds),
      onSet: (v) => changeRamp(key, { turn: Math.min(1, Math.max(0, v / r.seconds)) }),
    });
  });

  // Dragging sideways anywhere on the graph moves the circle (up-down only), in whole seconds.
  let drag = null;
  s.plot.addEventListener('pointerdown', (e) => {
    if (activeRamp(params[key])?.shape !== 'up-down' || e.target.closest('button')) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moving: false };
  });
  s.plot.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.moving) {
      const dx = Math.abs(e.clientX - drag.x);
      if (dx < DRAG_START || dx < Math.abs(e.clientY - drag.y)) return;
      drag.moving = true;
      s.plot.setPointerCapture(e.pointerId);
    }
    e.preventDefault();
    const r = activeRamp(params[key]);
    if (!r) return;
    const g = geometry(s, r);
    const x = e.clientX - s.plot.getBoundingClientRect().left;
    const fraction = Math.min(1, Math.max(0, (x - g.left) / (g.right - g.left)));
    changeRamp(key, { turn: Math.round(fraction * r.seconds) / r.seconds });
  });
  const endDrag = () => {
    drag = null;
  };
  s.plot.addEventListener('pointerup', endDrag);
  s.plot.addEventListener('pointercancel', endDrag);

  new ResizeObserver(() => renderSection(s)).observe(s.plot);
  return s;
}

const sections = [...document.querySelectorAll('#automation-screen .automation')].map(buildSection);

/** Where things sit in a section's plot, in pixels. Upward is from "from" toward "to". */
function geometry(s, r) {
  const w = s.plot.clientWidth;
  const h = s.plot.clientHeight;
  const left = INSET;
  const right = w - (r.shape === 'hold' ? ARROW_ROOM : INSET);
  const top = INSET;
  const bottom = h - INSET;
  const rising = r.to >= r.from;
  return {
    w, h, left, right, rising,
    x: (fraction) => left + Math.min(1, Math.max(0, fraction)) * (right - left),
    y: (progress) => (rising ? bottom - progress * (bottom - top) : top + progress * (bottom - top)),
  };
}

const show = (e, on) => e.setAttribute('display', on ? 'inline' : 'none');
const pt = (x, y) => `${x.toFixed(1)},${y.toFixed(1)}`;

function renderSection(s) {
  const a = params[s.key];
  setChecked(s.targets, a.target);
  const r = activeRamp(a);
  s.on.hidden = !r;
  if (!r || automationScreen.hidden) return;
  setChecked(s.shapes, r.shape);

  const text = a.target === 'pitch' ? hzText : beatText;
  const g = geometry(s, r);
  s.topField = g.rising ? 'to' : 'from';
  s.top.textContent = text(r[s.topField]);
  s.top.setAttribute('aria-label', `type ${s.topField}`);
  const bottomField = g.rising ? 'from' : 'to';
  s.bottom.textContent = text(r[bottomField]);
  s.bottom.setAttribute('aria-label', `type ${bottomField}`);
  s.seconds.textContent = secondsText(r.seconds);

  s.svg.setAttribute('viewBox', `0 0 ${g.w} ${g.h}`);
  for (const [k, v] of Object.entries({ x: 0.75, y: 0.75, width: Math.max(0, g.w - 1.5), height: Math.max(0, g.h - 1.5) })) {
    s.frame.setAttribute(k, v);
  }
  const upDown = r.shape === 'up-down';
  s.line.setAttribute(
    'points',
    upDown ? [pt(g.x(0), g.y(0)), pt(g.x(r.turn), g.y(1)), pt(g.x(1), g.y(0))].join(' ') : [pt(g.x(0), g.y(0)), pt(g.x(1), g.y(1))].join(' '),
  );
  const cx = upDown ? g.x(r.turn) : g.x(1);
  const cy = g.y(1);
  s.circle.setAttribute('cx', cx);
  s.circle.setAttribute('cy', cy);

  // Hold: stays at "to", an arrow on from the end. Repeat: jumps back to "from".
  show(s.holdLine, r.shape === 'hold');
  show(s.holdHead, r.shape === 'hold');
  if (r.shape === 'hold') {
    const tip = g.w - 4;
    const head = 9;
    for (const [k, v] of Object.entries({ x1: cx + CIRCLE_R, y1: cy, x2: tip - head, y2: cy })) s.holdLine.setAttribute(k, v);
    s.holdHead.setAttribute('points', [pt(tip, cy), pt(tip - head, cy - head * 0.6), pt(tip - head, cy + head * 0.6)].join(' '));
  }
  show(s.repeatDrop, r.shape === 'repeat');
  if (r.shape === 'repeat') {
    for (const [k, v] of Object.entries({ x1: cx, y1: cy, x2: cx, y2: g.y(0) })) s.repeatDrop.setAttribute(k, v);
  }

  // The turn's time, under the circle (above it when the circle is at the bottom).
  s.turn.hidden = !upDown;
  if (upDown) {
    s.turn.textContent = secondsText(r.turn * r.seconds);
    s.turn.classList.toggle('low', g.rising);
    s.turn.classList.toggle('high', !g.rising);
    const width = s.turn.offsetWidth;
    s.turn.style.left = `${Math.max(0, Math.min(g.w - width, cx - width / 2))}px`;
  }
  drawMarker(s, clock.now());
}

/** The dot (and faint line) showing where the automation is now. */
function drawMarker(s, seconds) {
  const r = activeRamp(params[s.key]);
  if (!r) return;
  const g = geometry(s, r);
  const x = g.x(rampPositionAt(r, seconds) / Math.min(AutoLimits.SECONDS_MAX, Math.max(AutoLimits.SECONDS_MIN, r.seconds)));
  const y = g.y(rampProgress(r, seconds));
  for (const [k, v] of Object.entries({ x1: x, y1: 0, x2: x, y2: g.h })) s.nowLine.setAttribute(k, v);
  for (const dot of [s.nowRing, s.nowDot]) {
    dot.setAttribute('cx', x);
    dot.setAttribute('cy', y);
  }
}

// ---- Moving with the clock: the marker, the time, and automated sliders, once per frame while
// any of them is on screen. (Browsers don't run frames for hidden pages.)

let ticking = false;
let shownSeconds = -1;

function clockOnScreen() {
  return !automationScreen.hidden || Boolean(activeRamp(params.toneAuto) || activeRamp(params.noiseAuto));
}

function showClock(seconds) {
  shownSeconds = seconds;
  if (!automationScreen.hidden) {
    $('#clock').textContent = `time: ${Math.floor(seconds)} s`;
    for (const s of sections) drawMarker(s, seconds);
  } else {
    for (const row of sliderRows) if (automated(SLIDERS[row.dataset.key])) showSlider(row, seconds);
  }
}

function tick() {
  if (!clockOnScreen()) {
    ticking = false;
    return;
  }
  const seconds = clock.now();
  if (seconds !== shownSeconds) showClock(seconds);
  requestAnimationFrame(tick);
}

function keepTicking() {
  if (!ticking && clockOnScreen()) {
    ticking = true;
    requestAnimationFrame(tick);
  }
}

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

if (history.state?.screen === 'automation') {
  mainScreen.hidden = true;
  automationScreen.hidden = false;
}
render();
