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
  if (!last || last.dataset.role !== role) {
    last = document.createElement('p');
    last.className = 'line';
    last.dataset.role = role;
    els.log.appendChild(last);
  }
  last.textContent += text;
  els.log.scrollTop = els.log.scrollHeight;
}

client.on('connection', (status) => {
  if (status === 'disconnected') els.state.textContent = 'disconnected';
  else render();
});
client.on('state', render);
client.on('transcript', ({ role, text }) => line(role, text));
client.on('error', (message) => line('error', message));

els.orb.addEventListener('click', async () => {
  if (client.micOpen) client.closeMic();
  else await client.openMic();
  render();
});

window.addEventListener('pagehide', () => client.closeMic());

client.connect();
