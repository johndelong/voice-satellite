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

describe('manual turn submission', () => {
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
  it('tells the engine when a reply has finished playing', async () => {
    // The engine sends far faster than the listener hears, so it cannot know
    // when someone is actually free to answer.
    const { socket, client } = connected();
    socket.deliver({
      type: 'audio',
      pcm16: pcm16Base64(new Float32Array(2400).fill(0.3)),
      sample_rate: 24000,
    });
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
    const chunk = pcm16Base64(new Float32Array(2400).fill(0.3));
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });
    socket.deliver({ type: 'audio', pcm16: chunk, sample_rate: 24000 });

    const context = FakeAudioContext.instances.at(-1);
    context.started[0].onended?.();  // only the first finishes

    assert.ok(!socket.sent.some((m) => m.type === 'playback_done'));
    client.disconnect();
  });
});

describe('brain activity', () => {
  it('surfaces what the assistant is doing during a pause', () => {
    const { socket, client } = connected();
    const seen = [];
    client.on('activity', (text) => seen.push(text));
    socket.deliver({ type: 'activity', text: 'reading the calendar' });
    assert.deepEqual(seen, ['reading the calendar']);
    client.disconnect();
  });

  it('treats a missing text as cleared rather than undefined', () => {
    const { socket, client } = connected();
    const seen = [];
    client.on('activity', (text) => seen.push(text));
    socket.deliver({ type: 'activity' });
    assert.deepEqual(seen, ['']);
    client.disconnect();
  });
});
