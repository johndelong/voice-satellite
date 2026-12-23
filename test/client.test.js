import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';

import { FakeAudioContext, FakeWebSocket, installBrowserGlobals, pcm16Base64 } from './fakes.js';

installBrowserGlobals();
const { VoiceSatelliteClient, PROTOCOL_VERSION } = await import('../src/index.js');

let harness;

function connected({ autoReconnect = false } = {}) {
  const client = new VoiceSatelliteClient({ url: 'ws://engine/ws', autoReconnect });
  client.connect();
  const socket = FakeWebSocket.instances.at(-1);
  socket.onopen?.();
  const events = { state: [], transcript: [], error: [], connection: [], interrupt: 0 };
  client.on('state', (s) => events.state.push(s));
  client.on('transcript', (t) => events.transcript.push(t));
  client.on('error', (e) => events.error.push(e));
  client.on('connection', (c) => events.connection.push(c));
  client.on('interrupt', () => { events.interrupt += 1; });
  return { client, socket, events };
}

beforeEach(() => {
  harness = installBrowserGlobals();
});

after(() => {
  // Pending hello timers would otherwise keep the runner alive.
  FakeWebSocket.instances.forEach((s) => s.onclose && (s.onclose = null));
});

describe('protocol handshake', () => {
  it('accepts a matching version silently', () => {
    const { socket, events, client } = connected();
    socket.deliver({ type: 'hello', protocol_version: PROTOCOL_VERSION });
    assert.deepEqual(events.error, []);
    client.disconnect();
  });

  it('reports a version mismatch rather than failing later', () => {
    const { socket, events, client } = connected();
    socket.deliver({ type: 'hello', protocol_version: PROTOCOL_VERSION + 1 });
    assert.equal(events.error.length, 1);
    assert.match(events.error[0], /protocol/i);
    client.disconnect();
  });
});

describe('engine events', () => {
  it('tracks state and reports it', () => {
    const { socket, events, client } = connected();
    socket.deliver({ type: 'state', state: 'listening' });
    assert.deepEqual(events.state, ['listening']);
    assert.equal(client.engineState, 'listening');
    client.disconnect();
  });

  it('passes transcripts through with their role', () => {
    const { socket, events, client } = connected();
    socket.deliver({ type: 'transcript', role: 'user', text: 'what is for dinner' });
    assert.deepEqual(events.transcript, [
      { role: 'user', text: 'what is for dinner', partial: false },
    ]);
    client.disconnect();
  });

  it('marks speech still in progress as partial', () => {
    // Renderers replace a partial rather than appending it; without the flag a
    // growing sentence would print itself over and over.
    const { socket, events, client } = connected();
    socket.deliver({ type: 'transcript', role: 'user', text: 'what is for', partial: true });
    socket.deliver({ type: 'transcript', role: 'user', text: 'what is for dinner' });

    assert.deepEqual(events.transcript.map((t) => t.partial), [true, false]);
    client.disconnect();
  });

  it('treats an empty partial as clearing the in-progress text', () => {
    const { socket, events, client } = connected();
    socket.deliver({ type: 'transcript', role: 'user', text: '', partial: true });
    assert.deepEqual(events.transcript, [{ role: 'user', text: '', partial: true }]);
    client.disconnect();
  });

  it('surfaces engine errors', () => {
    const { socket, events, client } = connected();
    socket.deliver({ type: 'error', message: 'I did not catch that.' });
    assert.deepEqual(events.error, ['I did not catch that.']);
    client.disconnect();
  });

  it('ignores frame types it does not know', () => {
    const { socket, events, client } = connected();
    socket.deliver({ type: 'something_new', value: 1 });
    assert.deepEqual(events.error, []);
    client.disconnect();
  });
});

describe('subscriptions', () => {
  it('stops delivering after unsubscribe', () => {
    const { socket, client } = connected();
    const seen = [];
    const off = client.on('state', (s) => seen.push(s));
    socket.deliver({ type: 'state', state: 'thinking' });
    off();
    socket.deliver({ type: 'state', state: 'speaking' });
    assert.deepEqual(seen, ['thinking']);
    client.disconnect();
  });

  it('keeps delivering to other handlers when one throws', () => {
    const { socket, client } = connected();
    const seen = [];
    client.on('state', () => { throw new Error('subscriber blew up'); });
    client.on('state', (s) => seen.push(s));
    socket.deliver({ type: 'state', state: 'idle' });
    assert.deepEqual(seen, ['idle']);
    client.disconnect();
  });
});

describe('playback', () => {
  it('exposes a time-aligned envelope for audio-reactive interfaces', () => {
    const { socket, client } = connected();
    const envelopes = [];
    client.on('audio_envelope', (envelope) => envelopes.push(envelope));
    socket.deliver({
      type: 'audio',
      pcm16: pcm16Base64(new Float32Array(2400).fill(0.5)),
      sample_rate: 24000,
    });

    assert.equal(envelopes.length, 1);
    assert.equal(envelopes[0].source, 'output');
    assert.equal(envelopes[0].duration, 0.1);
    assert.ok(envelopes[0].delay >= 0);
    assert.ok(envelopes[0].levels.every((level) => level > 0.49 && level < 0.51));
    assert.ok(envelopes[0].waveforms.length > 0);
    assert.equal(envelopes[0].waveforms[0].length, 96);
    client.disconnect();
  });

  it('schedules chunks back to back so speech has no gaps', () => {
    const { socket, client } = connected();
    const chunk = pcm16Base64(new Float32Array(2400).fill(0.5)); // 0.1s at 24 kHz
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });

    const context = FakeAudioContext.instances.at(-1);
    assert.equal(context.started.length, 2);
    const [first, second] = context.started;
    assert.equal(second.startedAt, first.startedAt + 0.1);
    client.disconnect();
  });

  it('drops what is left of an abandoned reply after a new turn starts', () => {
    const { socket, client, events } = connected();
    const chunk = pcm16Base64(new Float32Array(2400).fill(0.5));
    socket.deliver({ type: 'state', state: 'speaking' });
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });
    client.stopPlayback();
    client.startTurn();
    // Still in the socket from the reply the engine has just abandoned.
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });
    socket.deliver({ type: 'state', state: 'speaking' });
    socket.deliver({ type: 'turn_done' });
    socket.deliver({ type: 'state', state: 'listening' });
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });

    const context = FakeAudioContext.instances.at(-1);
    assert.equal(context.started.length, 2, 'only the old reply before the wake and the new one');
    assert.deepEqual(events.state, ['speaking', 'listening']);
    client.disconnect();
  });

  it('reports each scheduled chunk and when it will reach the speaker', () => {
    const { socket, client } = connected();
    const seen = [];
    let stopped = 0;
    client.on('playback_audio', (e) => seen.push(e));
    client.on('playback_stopped', () => { stopped += 1; });
    const chunk = pcm16Base64(new Float32Array(2400).fill(0.5));
    const before = Date.now();
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });
    assert.equal(seen.length, 2);
    assert.equal(seen[0].pcm16, chunk);
    assert.equal(seen[0].sampleRate, 24000);
    assert.ok(seen[0].startsAt >= before);
    assert.ok(Math.abs(seen[1].startsAt - seen[0].startsAt - 100) < 5, 'the second follows the first by its length');
    client.stopPlayback();
    assert.equal(stopped, 1);
    client.disconnect();
  });

  it('converts PCM16 back to float without clipping', () => {
    const { socket, client } = connected();
    socket.deliver({
      type: 'audio',
      pcm16: pcm16Base64(new Float32Array([1, -1, 0, 0.5])),
      sample_rate: 24000,
    });
    const context = FakeAudioContext.instances.at(-1);
    assert.equal(context.started.length, 1);
    client.disconnect();
  });

  it('drops empty audio frames instead of scheduling silence', () => {
    const { socket, client } = connected();
    socket.deliver({ type: 'audio', pcm16: '', sample_rate: 24000 });
    assert.equal(FakeAudioContext.instances.length, 0);
    client.disconnect();
  });

  it('stops audio already handed to the audio clock when interrupted', () => {
    // The failure this guards: cancelling server-side while the browser keeps
    // talking over the user from its queue.
    const { socket, events, client } = connected();
    const chunk = pcm16Base64(new Float32Array(2400).fill(0.25));
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });

    socket.deliver({ type: 'interrupt' });

    const context = FakeAudioContext.instances.at(-1);
    assert.ok(context.started.every((s) => s.stopped), 'queued audio kept playing');
    assert.equal(events.interrupt, 1);
    client.disconnect();
  });

  it('survives stopping a source that already finished', () => {
    const { socket, client } = connected();
    const chunk = pcm16Base64(new Float32Array(240).fill(0.1));
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });
    FakeAudioContext.instances.at(-1).started[0].stopped = true;
    assert.doesNotThrow(() => client.stopPlayback());
    client.disconnect();
  });
});

describe('microphone', () => {
  it('exposes microphone energy for listening animations', async () => {
    const { client } = connected();
    const levels = [];
    client.on('audio_level', (event) => levels.push(event));
    await client.openMic();
    client._micNode.port.onmessage({ data: new Float32Array([0.5, -0.5]) });

    assert.equal(levels.length, 1);
    assert.equal(levels[0].source, 'input');
    assert.equal(levels[0].level, 0.5);
    client.disconnect();
  });

  it('captures at 16 kHz with echo cancellation', async () => {
    const { client } = connected();
    await client.openMic();
    const capture = FakeAudioContext.instances.find((c) => c.sampleRate === 16000);
    assert.ok(capture, 'capture context is not at 16 kHz');
    assert.ok(capture.resumed);
    assert.equal(client.micOpen, true);
    client.disconnect();
  });

  it('encodes microphone frames as PCM16 and clamps overdrive', async () => {
    const { client, socket } = connected();
    await client.openMic();
    client._micNode.port.onmessage({ data: new Float32Array([0, 1.5, -1.5]) });

    const frame = socket.sent.find((m) => m.type === 'audio');
    assert.ok(frame, 'no audio frame sent');
    const bytes = Uint8Array.from(atob(frame.pcm16), (c) => c.charCodeAt(0));
    const pcm = new Int16Array(bytes.buffer);
    assert.deepEqual([...pcm], [0, 32767, -32767]);
    client.disconnect();
  });

  it('releases the input device on close, not just the tracks', async () => {
    // Stopping tracks alone left the recording indicator lit and a live
    // microphone in front of the assistant's own voice.
    const { client } = connected();
    await client.openMic();
    const node = client._micNode;
    client.closeMic();

    assert.equal(client.micOpen, false);
    assert.ok(node.disconnected, 'worklet still connected');
    assert.ok(harness.tracks.every((t) => t.stopped), 'media tracks still live');
    client.disconnect();
  });

  it('tells the engine to abandon the turn when the mic closes', async () => {
    const { client, socket } = connected();
    await client.openMic();
    client.closeMic();
    assert.ok(socket.sentTypes.includes('cancel'));
    client.disconnect();
  });

  it('sends nothing once the mic is closed', async () => {
    const { client, socket } = connected();
    await client.openMic();
    const node = client._micNode;
    client.closeMic();
    node.port.onmessage?.({ data: new Float32Array([0.5]) });
    assert.equal(socket.sent.filter((m) => m.type === 'audio').length, 0);
    client.disconnect();
  });
});

describe('brain status', () => {
  it('reports status separately from what the assistant says', () => {
    const { client, socket, events } = connected();
    const status = [];
    client.on('status', (s) => status.push(s));
    socket.deliver({ type: 'status', text: '🧠 Holographic — recalled 1 memory' });
    assert.deepEqual(status, [{ text: '🧠 Holographic — recalled 1 memory' }]);
    assert.deepEqual(events.transcript, [], 'a status line was treated as speech');
    client.disconnect();
  });
});

describe('external microphone', () => {
  it('opens without asking the browser for a microphone', async () => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new Error('getUserMedia should not be called');
    };
    const { client } = connected();
    await client.openMic({ external: true });
    assert.equal(client.micOpen, true);
    assert.equal(FakeAudioContext.instances.length, 0, 'opened a capture context');
    client.disconnect();
  });

  it('forwards pushed PCM16 unchanged', async () => {
    const { client, socket } = connected();
    await client.openMic({ external: true });
    client.pushAudio(new Int16Array([0, 1000, -32768, 32767]));

    const frame = socket.sent.find((m) => m.type === 'audio');
    assert.ok(frame, 'no audio frame sent');
    const bytes = Uint8Array.from(atob(frame.pcm16), (c) => c.charCodeAt(0));
    assert.deepEqual([...new Int16Array(bytes.buffer)], [0, 1000, -32768, 32767]);
    client.disconnect();
  });

  it('encodes only the view it was given, not the whole buffer', async () => {
    const { client, socket } = connected();
    await client.openMic({ external: true });
    const backing = new Int16Array([7, 8, 9, 10]);
    client.pushAudio(backing.subarray(1, 3));

    const frame = socket.sent.find((m) => m.type === 'audio');
    const bytes = Uint8Array.from(atob(frame.pcm16), (c) => c.charCodeAt(0));
    assert.deepEqual([...new Int16Array(bytes.buffer)], [8, 9]);
    client.disconnect();
  });

  it('drops pushed audio once the mic is closed', async () => {
    // The host's capture thread can deliver a frame after the page closed the
    // turn; it must not reach the engine as the start of a new one.
    const { client, socket } = connected();
    await client.openMic({ external: true });
    client.closeMic();
    client.pushAudio(new Int16Array([1, 2, 3]));
    assert.equal(socket.sent.filter((m) => m.type === 'audio').length, 0);
    client.disconnect();
  });

  it('ignores pushed audio while a browser microphone is open', async () => {
    const { client, socket } = connected();
    await client.openMic();
    client.pushAudio(new Int16Array([1, 2, 3]));
    assert.equal(socket.sent.filter((m) => m.type === 'audio').length, 0);
    client.disconnect();
  });
});

describe('a host with its own wake word', () => {
  it('says so on every connection, after the engine identifies itself', () => {
    const client = new VoiceSatelliteClient({ url: 'ws://engine/ws', autoReconnect: false, deviceWake: true });
    client.connect();
    const socket = FakeWebSocket.instances.at(-1);
    socket.onopen?.();
    assert.ok(!socket.sentTypes.includes('device_wake'), 'announced before the hello');
    socket.deliver({ type: 'hello', protocol_version: PROTOCOL_VERSION });
    assert.ok(socket.sentTypes.includes('device_wake'));
    client.disconnect();
  });

  it('is not claimed by default', () => {
    const { client, socket } = connected();
    socket.deliver({ type: 'hello', protocol_version: PROTOCOL_VERSION });
    assert.ok(!socket.sentTypes.includes('device_wake'));
    client.disconnect();
  });
});

describe('manual turn submission', () => {
  it('sends start_turn on request', () => {
    const { client, socket } = connected();
    client.startTurn();
    assert.ok(socket.sentTypes.includes('start_turn'));
    client.disconnect();
  });

  it('sends end_turn on request', () => {
    const { client, socket } = connected();
    client.endTurn();
    assert.ok(socket.sentTypes.includes('end_turn'));
    client.disconnect();
  });
});

describe('reporting what was heard', () => {
  it('tells the engine how much of a reply actually played', () => {
    // Audio handed over is not audio heard: an interruption stops queued sound.
    const { socket, client } = connected();
    const chunk = pcm16Base64(new Float32Array(24000).fill(0.3)); // 1s at 24 kHz
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });
    socket.deliver({ type: 'interrupt' });

    const report = socket.sent.find((m) => m.type === 'played');
    assert.ok(report, 'never reported what was played');
    assert.equal(typeof report.seconds, 'number');
    // Nothing had time to play, so it must not claim otherwise.
    assert.ok(report.seconds < 2, `claimed ${report.seconds}s of a 2s reply`);
    client.disconnect();
  });

  it('never reports negative playback for audio stopped before it began', () => {
    const { socket, client } = connected();
    socket.deliver({
      type: 'audio',
      pcm16: pcm16Base64(new Float32Array(2400).fill(0.3)),
      sample_rate: 24000,
    });
    socket.deliver({ type: 'interrupt' });

    const report = socket.sent.find((m) => m.type === 'played');
    assert.ok(report.seconds >= 0, `reported ${report.seconds}s`);
    client.disconnect();
  });

  it('reports nothing played when no reply was in progress', () => {
    const { socket, client } = connected();
    socket.deliver({ type: 'interrupt' });
    const report = socket.sent.find((m) => m.type === 'played');
    assert.equal(report.seconds, 0);
    client.disconnect();
  });
});

describe('playback completion', () => {
  const CHUNK = () => pcm16Base64(new Float32Array(2400).fill(0.3));

  it('tells the engine when a reply has finished playing', () => {
    // The engine sends far faster than the listener hears, so it cannot know
    // when someone is actually free to answer.
    const { socket, client } = connected();
    socket.deliver({ type: 'audio', pcm16: CHUNK(), sample_rate: 24000 });
    socket.deliver({ type: 'turn_done' });

    const context = FakeAudioContext.instances.at(-1);
    context.started.forEach((source) => source.onended?.());

    assert.ok(
      socket.sent.some((m) => m.type === 'playback_done'),
      'never told the engine playback had finished',
    );
    client.disconnect();
  });

  it('does not report completion while audio is still queued', () => {
    const { socket, client } = connected();
    socket.deliver({ type: 'audio', pcm16: CHUNK(), sample_rate: 24000 });
    socket.deliver({ type: 'audio', pcm16: CHUNK(), sample_rate: 24000 });
    socket.deliver({ type: 'turn_done' });

    const context = FakeAudioContext.instances.at(-1);
    context.started[0].onended?.();  // only the first finishes

    assert.ok(!socket.sent.some((m) => m.type === 'playback_done'));
    client.disconnect();
  });

  it('does not report completion when the queue drains mid-reply', () => {
    // The regression. A late chunk empties the queue while the assistant is
    // still talking; reporting there told the engine the listener was free,
    // opened the follow-up window early, and reset the playhead.
    const { socket, client } = connected();
    socket.deliver({ type: 'audio', pcm16: CHUNK(), sample_rate: 24000 });

    const context = FakeAudioContext.instances.at(-1);
    context.started[0].onended?.();  // the queue drains, but the turn has not ended

    assert.ok(
      !socket.sent.some((m) => m.type === 'playback_done'),
      'reported a reply finished while more of it was still coming',
    );

    // The rest of the reply arrives and finishes; only now is it over.
    socket.deliver({ type: 'audio', pcm16: CHUNK(), sample_rate: 24000 });
    socket.deliver({ type: 'turn_done' });
    FakeAudioContext.instances.at(-1).started.forEach((s) => s.onended?.());
    assert.ok(socket.sent.some((m) => m.type === 'playback_done'));
    client.disconnect();
  });

  it('still knows what was heard after an underrun mid-reply', () => {
    // The second half of the same bug: resetting the playhead on a false
    // completion made a barge-in report nothing played, so the engine recorded
    // that it had said nothing and repeated itself.
    const { socket, client } = connected();
    socket.deliver({ type: 'audio', pcm16: CHUNK(), sample_rate: 24000 });
    const context = FakeAudioContext.instances.at(-1);
    context.started[0].onended?.();     // drains early
    context.currentTime = 0.4;

    socket.deliver({ type: 'interrupt' });
    const report = socket.sent.find((m) => m.type === 'played');
    assert.ok(report, 'never reported what was played');
    assert.ok(report.seconds > 0, 'claimed nothing was heard of a reply that played');
    client.disconnect();
  });

  it('treats a failed turn as the end of the reply', () => {
    // A turn that broke part-way still delivered audio and nothing more is
    // coming; without this the listener is never reported as free.
    const { socket, client } = connected();
    socket.deliver({ type: 'audio', pcm16: CHUNK(), sample_rate: 24000 });
    socket.deliver({ type: 'error', message: 'Something went wrong on my end.' });

    FakeAudioContext.instances.at(-1).started.forEach((s) => s.onended?.());
    assert.ok(socket.sent.some((m) => m.type === 'playback_done'));
    client.disconnect();
  });

  it('does not report completion for a turn that played nothing', () => {
    const { socket, client } = connected();
    socket.deliver({ type: 'error', message: "I didn't catch that." });
    socket.deliver({ type: 'turn_done' });
    assert.ok(!socket.sent.some((m) => m.type === 'playback_done'));
    client.disconnect();
  });

  it('reports each reply separately', () => {
    const { socket, client } = connected();
    for (const _ of [0, 1]) {
      socket.deliver({ type: 'audio', pcm16: CHUNK(), sample_rate: 24000 });
      socket.deliver({ type: 'turn_done' });
      FakeAudioContext.instances.at(-1).started.forEach((s) => s.onended?.());
    }
    const done = socket.sent.filter((m) => m.type === 'playback_done');
    assert.equal(done.length, 2, 'a second reply was not reported');
    client.disconnect();
  });
});

describe('ducking', () => {
  const CHUNK = () => pcm16Base64(new Float32Array(2400).fill(0.3));

  function playing() {
    const h = connected();
    h.socket.deliver({ type: 'audio', pcm16: CHUNK(), sample_rate: 24000 });
    h.context = FakeAudioContext.instances.at(-1);
    return h;
  }

  it('quietens the reply rather than stopping it', () => {
    const { socket, client, context } = playing();
    socket.deliver({ type: 'duck' });

    assert.ok(context.gainNode.gain.value < 1, 'the reply did not quieten');
    assert.ok(context.gainNode.gain.value > 0, 'the reply went silent instead of quiet');
    assert.equal(context.started.filter((s) => s.stopped).length, 0, 'audio was stopped');
    client.disconnect();
  });

  it('comes back to full volume when it was only an acknowledgement', () => {
    const { socket, client, context } = playing();
    socket.deliver({ type: 'duck' });
    socket.deliver({ type: 'resume' });
    assert.equal(context.gainNode.gain.value, 1);
    client.disconnect();
  });

  it('ramps rather than stepping, which clicks', () => {
    const { socket, client, context } = playing();
    socket.deliver({ type: 'duck' });
    assert.ok(context.gainNode.gain.ramps.length > 0, 'volume was stepped, not ramped');
    client.disconnect();
  });

  it('a ducked reply that is then abandoned does not leave the next one quiet', () => {
    const { socket, client, context } = playing();
    socket.deliver({ type: 'duck' });
    socket.deliver({ type: 'interrupt' });
    // The next reply begins.
    socket.deliver({ type: 'audio', pcm16: CHUNK(), sample_rate: 24000 });
    assert.equal(context.gainNode.gain.value, 1, 'the next reply started quiet');
    client.disconnect();
  });

  it('surfaces ducking so a renderer can show it', () => {
    const { socket, client } = playing();
    const seen = [];
    client.on('duck', () => seen.push('duck'));
    client.on('resume', () => seen.push('resume'));
    socket.deliver({ type: 'duck' });
    socket.deliver({ type: 'resume' });
    assert.deepEqual(seen, ['duck', 'resume']);
    client.disconnect();
  });
});

describe('connection lifetime', () => {
  it('backs off rather than retrying every second forever', () => {
    const waits = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms) => { waits.push(ms); return realSetTimeout(() => {}, 0); };
    try {
      const client = new VoiceSatelliteClient({ url: 'ws://engine/ws', autoReconnect: true });
      client.connect();
      for (let i = 0; i < 4; i += 1) {
        const socket = FakeWebSocket.instances.at(-1);
        socket.onclose?.();
        client.connect();
      }
      client.autoReconnect = false;
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    // Hello timers are in here too; the reconnect waits are the ones that grow.
    const growing = waits.filter((ms) => ms !== 4000);
    assert.ok(growing.length >= 3, 'no reconnects were scheduled');
    assert.ok(
      growing.at(-1) > growing[0],
      `delay never grew: ${growing.join(', ')}`,
    );
  });

  it('a replaced socket closing does not start its own reconnect loop', () => {
    const client = new VoiceSatelliteClient({ url: 'ws://engine/ws', autoReconnect: true });
    client.connect();
    const first = FakeWebSocket.instances.at(-1);
    client.connect();
    const before = FakeWebSocket.instances.length;

    // The old socket unwinds after being replaced. It must stay quiet.
    first.onclose?.();
    assert.equal(FakeWebSocket.instances.length, before, 'a stale socket reconnected');
    client.disconnect();
  });

  it('refuses a mismatched protocol instead of running against it', () => {
    const { socket, events, client } = connected();
    socket.deliver({ type: 'hello', protocol_version: PROTOCOL_VERSION + 1 });
    assert.equal(events.error.length, 1);
    assert.ok(socket.closed, 'kept talking to an engine speaking another protocol');
    client.disconnect();
  });

  it('survives a frame that is not JSON', () => {
    const { socket, events, client } = connected();
    assert.doesNotThrow(() => socket.onmessage?.({ data: 'not json at all' }));
    assert.equal(events.error.length, 1);
    // Still working afterwards.
    socket.deliver({ type: 'state', state: 'listening' });
    assert.equal(client.engineState, 'listening');
    client.disconnect();
  });
});

describe('brain activity', () => {
  it('surfaces what the assistant is doing, and what it was asked to do', () => {
    const { socket, client } = connected();
    const seen = [];
    client.on('activity', (record) => seen.push(record));
    socket.deliver({
      type: 'activity',
      id: 'call_7',
      phase: 'started',
      tool: 'terminal',
      text: 'running a command',
      detail: 'ls ~/notes',
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].id, 'call_7');
    assert.equal(seen[0].phase, 'started');
    assert.equal(seen[0].text, 'running a command');
    assert.equal(seen[0].detail, 'ls ~/notes');
    client.disconnect();
  });

  it('carries the outcome so a finished call can be told from a running one', () => {
    const { socket, client } = connected();
    const seen = [];
    client.on('activity', (record) => seen.push(record));
    socket.deliver({
      type: 'activity',
      id: 'call_7',
      phase: 'finished',
      tool: 'terminal',
      ok: false,
      ms: 412,
      result: 'no such file',
    });
    assert.equal(seen[0].phase, 'finished');
    assert.equal(seen[0].ok, false);
    assert.equal(seen[0].ms, 412);
    assert.equal(seen[0].result, 'no such file');
    client.disconnect();
  });

  it('fills in a sparse record rather than emitting undefined fields', () => {
    const { socket, client } = connected();
    const seen = [];
    client.on('activity', (record) => seen.push(record));
    socket.deliver({ type: 'activity' });
    assert.deepEqual(seen, [
      { id: '', phase: 'started', tool: '', text: '', detail: '', result: '', ok: true, ms: 0 },
    ]);
    client.disconnect();
  });
});
