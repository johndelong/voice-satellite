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
client.on('activity', (text) => {
  els.state.textContent = text ? `${client.engineState} · ${text}` : client.engineState;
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

client.connect();
