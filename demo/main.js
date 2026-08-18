// Reference UI for VoiceSatelliteClient. Everything here is presentation: the
// client holds the microphone, the playback, and the protocol, and an app with
// its own design system would render this differently while using the same client.
import { VoiceSatelliteClient } from '../src/index.js';

const params = new URLSearchParams(location.search);
const engineUrl = params.get('engine') || 'ws://127.0.0.1:8899/ws';

const els = {
  orb: document.getElementById('orb'),
  state: document.getElementById('state'),
  log: document.getElementById('log'),
  cards: document.getElementById('cards'),
  profiles: document.getElementById('profiles'),
  events: document.getElementById('events'),
};

const client = new VoiceSatelliteClient({ url: engineUrl });

function render() {
  els.state.textContent = client.micOpen ? client.engineState : 'off';
  els.orb.dataset.state = client.micOpen ? client.engineState : 'idle';
}

function line(role, text) {
  let last = els.log.lastElementChild;
  if (!last || last.dataset.role !== role || last.dataset.partial) {
    last = document.createElement('p');
    last.className = 'line';
    last.dataset.role = role;
    els.log.appendChild(last);
  }
  last.textContent += text;
  els.log.scrollTop = els.log.scrollHeight;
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
    els.log.appendChild(element);
  }
  element.textContent = text;
  els.log.scrollTop = els.log.scrollHeight;
}

function commitPartial() {
  els.log.querySelector('[data-partial]')?.remove();
}

client.on('connection', (status) => {
  if (status === 'disconnected') els.state.textContent = 'disconnected';
  else render();
});
client.on('state', render);
client.on('transcript', ({ role, text, partial }) => {
  if (partial) return partialLine(text);
  if (role === 'user') commitPartial();
  line(role, text);
});
client.on('error', (message) => line('error', message));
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
  document.title = name ? `Voice satellite — ${name}` : 'Voice satellite';
});

els.orb.addEventListener('click', async () => {
  if (client.micOpen) client.closeMic();
  else await client.openMic();
  render();
});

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
  if (message.kind === 'gallery') renderProfiles();
});

document.addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() !== 'd' || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  toggleDev(!dev.on);
});

toggleDev(dev.on);
renderCards();
renderProfiles();

client.connect();
