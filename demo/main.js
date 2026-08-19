// Reference UI for VoiceSatelliteClient. Everything here is presentation: the
// client holds the microphone, the playback, and the protocol, and an app with
// its own design system would render this differently while using the same client.
import { VoiceSatelliteClient } from '../src/index.js';
import { NeuralVisualizer } from './neural-visualizer.js';

const params = new URLSearchParams(location.search);
const engineUrl = params.get('engine') || 'ws://127.0.0.1:8899/ws';

const els = {
  orb: document.getElementById('orb'),
  state: document.getElementById('state'),
  log: document.getElementById('log'),
  people: document.getElementById('people'),
  cards: document.getElementById('cards'),
  profiles: document.getElementById('profiles'),
  events: document.getElementById('events'),
  canvas: document.getElementById('neural-canvas'),
  connection: document.getElementById('connection-label'),
  detail: document.getElementById('state-detail'),
  action: document.getElementById('action-word'),
  panel: document.getElementById('side-panel'),
  toggle: document.getElementById('panel-toggle'),
  close: document.getElementById('panel-close'),
  scrim: document.getElementById('scrim'),
  unread: document.getElementById('unread'),
  micControl: document.getElementById('mic-control'),
  footerStatus: document.getElementById('footer-status'),
  clock: document.getElementById('clock'),
};

const client = new VoiceSatelliteClient({ url: engineUrl });
const visualizer = new NeuralVisualizer(els.canvas);
let currentSpeaker = null;
let gallery = [];
let unread = 0;
let engagedUntil = 0;
let engagementTimer = null;
let followUpSeconds = 8;

// Names keep the same color across reloads and across satellites, without a
// central color registry. The palette stays in a restrained range so white
// text remains readable on every bubble.
function speakerColor(name) {
  let hash = 0;
  for (const character of name) hash = (hash * 31 + character.codePointAt(0)) >>> 0;
  return `hsl(${hash % 360} 34% 24%)`;
}

function identity(role, name) {
  if (role === 'assistant') return { name: 'Assistant', color: '#1a2b24' };
  if (role === 'error') return { name: 'Error', color: '#3a2226' };
  const displayName = name || 'Guest';
  return { name: displayName, color: name ? speakerColor(name) : '#1d2430' };
}

function labelLine(element, role, name) {
  const person = identity(role, name);
  element.dataset.speaker = person.name;
  element.style.setProperty('--bubble-color', person.color);
}

function renderPeople() {
  els.people.replaceChildren();
  const names = ['Assistant', ...gallery.map((profile) => profile.name)];
  for (const name of names) {
    const person = identity(name === 'Assistant' ? 'assistant' : 'user', name);
    const chip = document.createElement('span');
    chip.className = 'person';
    chip.style.setProperty('--person-color', person.color);
    chip.textContent = name;
    els.people.appendChild(chip);
  }
  if (!gallery.length) {
    const note = document.createElement('span');
    note.className = 'people-empty';
    note.textContent = 'Recognized voices will appear here.';
    els.people.appendChild(note);
  }
}

function render() {
  const state = client.micOpen ? client.engineState : 'off';
  const engaged = client.micOpen && (state !== 'idle' || Date.now() < engagedUntil);
  const visualState = state === 'off' ? 'off' : state === 'idle' ? (engaged ? 'engaged' : 'armed') : state === 'listening' ? 'engaged' : state;
  const copy = {
    off: ['STANDBY', 'Neural field dormant'],
    idle: ['ONLINE', 'Awaiting your voice'],
    listening: ['LISTENING', 'Voice signal acquired'],
    thinking: ['PROCESSING', 'Synthesizing response'],
    speaking: ['RESPONDING', 'Voice channel active'],
  }[state] ?? [String(state).toUpperCase(), 'Neural link active'];
  els.state.textContent = copy[0];
  els.detail.textContent = copy[1];
  els.orb.dataset.state = state;
  els.orb.setAttribute('aria-label', client.micOpen ? 'Stop listening' : 'Start listening');
  els.action.textContent = client.micOpen ? 'deactivate' : 'activate';
  els.micControl.textContent = client.micOpen ? 'Deactivate microphone' : 'Activate microphone';
  document.body.dataset.engineState = visualState;
  visualizer.setState(visualState);
}

function holdEngagement(seconds = Infinity) {
  clearTimeout(engagementTimer);
  engagedUntil = seconds === Infinity ? Infinity : Date.now() + seconds * 1000;
  if (seconds !== Infinity) {
    engagementTimer = setTimeout(render, seconds * 1000 + 50);
  }
  render();
}

function markUnread() {
  if (document.body.hasAttribute('data-panel-open')) return;
  unread += 1;
  els.unread.textContent = unread > 9 ? '9+' : String(unread);
  els.unread.hidden = false;
}

function line(role, text, speaker = null) {
  let last = els.log.lastElementChild;
  const person = identity(role, speaker);
  if (!last || last.dataset.role !== role || last.dataset.speaker !== person.name || last.dataset.partial) {
    last = document.createElement('p');
    last.className = 'line';
    last.dataset.role = role;
    labelLine(last, role, speaker);
    els.log.appendChild(last);
  }
  last.textContent += text;
  els.log.scrollTop = els.log.scrollHeight;
  markUnread();
}

// Speech in progress lives in its own element and is rewritten in place, so the
// sentence grows instead of repeating itself.
function partialLine(text) {
  let element = els.log.querySelector('[data-partial]');
  if (!text) {
    element?.remove();
    return;
  }
  if (!element) {
    element = document.createElement('p');
    element.className = 'line';
    element.dataset.role = 'user';
    element.dataset.partial = 'true';
    labelLine(element, 'user', currentSpeaker);
    els.log.appendChild(element);
  }
  element.textContent = text;
  els.log.scrollTop = els.log.scrollHeight;
}

function commitPartial() {
  els.log.querySelector('[data-partial]')?.remove();
}

client.on('connection', (status) => {
  const connected = status === 'connected';
  document.body.toggleAttribute('data-connected', connected);
  els.connection.textContent = connected ? 'LINK ONLINE' : 'LINK OFFLINE';
  els.footerStatus.textContent = connected ? 'SYSTEM READY' : 'RECONNECTING';
  if (!connected) {
    els.state.textContent = 'LINK OFFLINE';
    els.detail.textContent = 'Attempting to reconnect';
  } else render();
});
client.on('state', () => {
  if (client.engineState !== 'idle') holdEngagement();
  render();
  if (client.engineState === 'thinking') visualizer.triggerActivity();
});
client.on('audio_level', ({ source, level }) => {
  if (source === 'input') visualizer.setInputLevel(level);
});
client.on('audio_envelope', (envelope) => visualizer.queueOutput(envelope));
client.on('transcript', ({ role, text, partial }) => {
  if (role === 'user' && text) holdEngagement();
  if (partial) return partialLine(text);
  if (role === 'user') commitPartial();
  line(role, text, role === 'user' ? currentSpeaker : null);
  // A speaker announcement belongs to one finalized utterance. Consuming it
  // avoids carrying a previous person's name onto a later turn if recognition
  // is unavailable and the engine has no new announcement to send.
  if (role === 'user') currentSpeaker = null;
});
client.on('error', (message) => line('error', message));
client.on('playback_done', () => holdEngagement(followUpSeconds));
// Tool calls land in the transcript where they happened, so the record reads in
// order: what was asked, what the brain did to answer it, what it said. Each is
// a <details>, collapsed — the summary is legible across a room and the working
// is one click away, rather than a wall of arguments nobody asked to read.
const running = new Map();

function activityEntry(record) {
  const entry = document.createElement('details');
  entry.className = 'line tool';
  entry.dataset.role = 'tool';
  entry.innerHTML = '<summary></summary><div class="detail"></div>';
  entry.querySelector('summary').textContent = record.text || record.tool || 'working';
  els.log.appendChild(entry);
  els.log.scrollTop = els.log.scrollHeight;
  return entry;
}

client.on('activity', (record) => {
  visualizer.triggerActivity();
  // The live label keeps saying what is happening now; the entry below is the
  // record of what happened.
  els.state.textContent =
    record.phase === 'started' && record.text
      ? `${client.engineState} · ${record.text}`
      : client.engineState;

  if (record.phase === 'started') {
    const entry = activityEntry(record);
    if (record.detail) entry.querySelector('.detail').textContent = record.detail;
    // Only shown as running when there is an id to close it with. A brain that
    // reports starts and never finishes them — the runs API does — would
    // otherwise leave every entry spinning for the rest of the session.
    if (record.id) {
      entry.dataset.running = 'true';
      running.set(record.id, entry);
    }
    return;
  }

  // A 'finished' for a call this screen never saw opened — it attached
  // mid-turn, or the id was empty — still belongs in the record.
  const entry = running.get(record.id) ?? activityEntry(record);
  running.delete(record.id);
  delete entry.dataset.running;
  entry.dataset.ok = record.ok ? 'true' : 'false';
  const took = record.ms ? ` · ${(record.ms / 1000).toFixed(1)}s` : '';
  entry.querySelector('summary').textContent =
    `${record.text || record.tool || 'done'}${record.ok ? '' : ' — failed'}${took}`;
  const detail = entry.querySelector('.detail');
  const parts = [detail.textContent, record.result].filter(Boolean);
  detail.textContent = parts.join('\n\n');
});
client.on('speaker', ({ name }) => {
  currentSpeaker = name;
  const partial = els.log.querySelector('[data-partial]');
  if (partial) labelLine(partial, 'user', name);
  document.title = name ? `Voice satellite — ${name}` : 'Voice satellite';
});

els.orb.addEventListener('click', async () => {
  if (client.micOpen) {
    engagedUntil = 0;
    clearTimeout(engagementTimer);
    client.closeMic();
  }
  else await client.openMic();
  render();
});

els.micControl.addEventListener('click', () => els.orb.click());

window.addEventListener('pagehide', () => client.closeMic());

// -- developer mode ---------------------------------------------------------
//
// The engine reports how it reached each decision — the score a voice was
// recognized at and the bar it had to clear, why speech was thrown away, how
// long a model took. None of it is load-bearing; this panel exists so a person
// standing at the microphone can say what happened, instead of describing a
// symptom and leaving someone else to guess which threshold moved.

const dev = {
  on: params.get('dev') === '1' || localStorage.getItem('voice-dev') === '1',
  // Latest of each kind, since most are a current value rather than an event.
  latest: {},
  counts: {},
};

function toggleDev(on) {
  dev.on = on;
  document.body.toggleAttribute('data-dev', on);
  localStorage.setItem('voice-dev', on ? '1' : '0');
}

function card(key, value, sub, meter) {
  const bar = meter
    ? `<div class="meter"><i style="width:${Math.min(100, meter.value * 100)}%"></i>` +
      `<b style="left:${Math.min(100, meter.bar * 100)}%"></b></div>`
    : '';
  return `<div class="card"><div class="k">${key}</div><div class="v">${value}</div>` +
    `<div class="sub">${sub ?? ''}</div>${bar}</div>`;
}

function renderCards() {
  const heard = dev.latest.heard ?? {};
  const speaker = heard.speaker ?? null;
  const answered = dev.latest.answered ?? {};
  const engine = dev.latest.engine ?? {};

  const who = speaker?.name ?? 'unknown';
  const score = speaker ? speaker.score.toFixed(3) : '—';
  const bar = speaker?.required ?? 0;

  els.cards.innerHTML = [
    card(
      'speaker',
      who,
      speaker ? `${score} vs ${bar.toFixed(2)} needed · ${speaker.reason}` : 'nothing heard yet',
      speaker ? { value: speaker.score, bar } : null,
    ),
    card('last utterance', heard.seconds != null ? `${heard.seconds}s` : '—',
      heard.transcribe_ms != null ? `transcribed in ${heard.transcribe_ms}ms` : ''),
    card('reply', answered.first_word_ms != null ? `${answered.first_word_ms}ms` : '—',
      answered.total_ms != null ? `${answered.total_ms}ms total · ${answered.characters} chars` : 'to first word'),
    card('discarded', dev.counts.discarded ?? 0,
      dev.latest.discarded ? dev.latest.discarded.reason : 'none yet'),
    card('turns', dev.counts.heard ?? 0, `${dev.counts.answered ?? 0} answered`),
    card('window', engine.window_seconds != null ? `${engine.window_seconds}s` : '—',
      engine.follow_up_seconds != null ? `follow-up ${engine.follow_up_seconds}s` : ''),
  ].join('');
}

function renderProfiles() {
  const gallery = dev.latest.gallery;
  if (!gallery) {
    els.profiles.textContent = 'No voices enrolled yet.';
    return;
  }
  if (!gallery.profiles.length) {
    els.profiles.textContent = `Nobody enrolled. Threshold ${gallery.threshold}.`;
    return;
  }
  // Samples are how much speech a profile rests on: the number that should
  // climb as someone talks, and the reason recognition gets better.
  const rows = gallery.profiles
    .map((p) => `<tr><td>${p.name}</td><td>${p.samples}</td></tr>`)
    .join('');
  els.profiles.innerHTML =
    `<table class="profiles"><thead><tr><th>voice</th><th>samples</th></tr></thead>` +
    `<tbody>${rows}</tbody></table>` +
    `<p class="hint" style="text-align:left">Recognized above ${gallery.threshold}.</p>`;
}

const DETAIL = {
  heard: (d) => `${d.seconds}s · ${d.speaker ? `${d.speaker.name ?? 'unknown'} ${d.speaker.score}` : 'no speaker id'} · ${d.text ?? ''}`,
  discarded: (d) => `${d.reason}${d.text ? ` · ${d.text}` : ''}`,
  answered: (d) => `${d.first_word_ms}ms to first word, ${d.total_ms}ms total${d.approval_gate ? ' · approval gate' : ''}`,
  learned: (d) => `learned ${d.name}`,
  improved: (d) => `${d.name} improved from ${d.seconds}s`,
  gallery: (d) => d.profiles.map((p) => `${p.name}×${p.samples}`).join(', ') || 'nobody enrolled',
  engine: (d) => `wake ${d.wake ? 'on' : 'off'} · window ${d.window_seconds}s · follow-up ${d.follow_up_seconds}s`,
  // How alike consecutive stretches of one window were. This is the number a
  // turn will eventually be split on, and nothing acts on it yet — it is shown
  // so the threshold gets set from this kitchen rather than from a comment.
  // Watch it on one person talking alone: that is the floor any split has to
  // sit above.
  regions: (d) => {
    const said = d.regions.map((r) => r.text).filter(Boolean);
    const where = said.length ? ` · ${said.join(' | ')}` : ' · no boundaries, even stretches';
    return `${d.regions.length} stretches · neighbours ${d.neighbours.join(', ')}${where}`;
  },
  // Each stretch scored against the profile the window matched. Comparing the
  // stretches with each other instead read one person as two on six turns out
  // of six and silently stopped their profile improving, so what is shown is
  // the per-stretch scores that decided it.
  one_voice: (d) =>
    `${d.settled ? 'one voice' : `part of this is not ${d.against} — not learning from it`} · ` +
    `${(d.scores ?? []).map((s) => (s === null ? '—' : s)).join(', ')} vs ${d.bar}`,
};

function event(message) {
  const row = document.createElement('div');
  const at = new Date();
  const detail = DETAIL[message.kind]?.(message) ?? JSON.stringify(message);
  row.innerHTML =
    `<time>${at.toLocaleTimeString([], { hour12: false })}</time>` +
    `<span class="kind" data-kind="${message.kind}">${message.kind}</span>` +
    `<span class="detail"></span>`;
  row.querySelector('.detail').textContent = detail;
  els.events.prepend(row);
  while (els.events.childElementCount > 200) els.events.lastElementChild.remove();
}

client.on('diagnostic', (message) => {
  dev.latest[message.kind] = message;
  dev.counts[message.kind] = (dev.counts[message.kind] ?? 0) + 1;
  event(message);
  renderCards();
  if (message.kind === 'gallery') {
    gallery = Array.isArray(message.profiles) ? message.profiles : [];
    renderPeople();
    renderProfiles();
  }
  if (message.kind === 'engine' && Number.isFinite(message.follow_up_seconds)) {
    followUpSeconds = message.follow_up_seconds;
  }
});

function setPanel(open) {
  document.body.toggleAttribute('data-panel-open', open);
  els.panel.setAttribute('aria-hidden', String(!open));
  els.toggle.setAttribute('aria-expanded', String(open));
  els.scrim.hidden = !open;
  if (open) {
    unread = 0;
    els.unread.hidden = true;
    els.close.focus();
  }
}

function selectTab(name) {
  document.querySelectorAll('.tab').forEach((tab) => {
    const selected = tab.dataset.tab === name;
    tab.classList.toggle('active', selected);
    tab.setAttribute('aria-selected', String(selected));
  });
  document.querySelectorAll('.panel-view').forEach((view) => {
    view.classList.toggle('active', view.dataset.view === name);
  });
}

els.toggle.addEventListener('click', () => setPanel(true));
els.close.addEventListener('click', () => setPanel(false));
els.scrim.addEventListener('click', () => setPanel(false));
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => selectTab(tab.dataset.tab));
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') setPanel(false);
  if (event.key.toLowerCase() !== 'd' || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
  setPanel(true);
  selectTab('diagnostics');
});

function updateClock() {
  els.clock.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}
updateClock();
setInterval(updateClock, 15000);

renderCards();
renderProfiles();
renderPeople();
render();

client.connect();
