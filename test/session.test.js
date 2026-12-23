import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';

import { VoiceSession } from '../src/session.js';

/** Records what the session asks of the client and lets a test play the engine. */
class FakeClient {
  constructor() {
    this.handlers = {};
    this.calls = [];
    this.pushed = [];
  }

  on(event, handler) {
    (this.handlers[event] ??= new Set()).add(handler);
    return () => this.handlers[event].delete(handler);
  }

  emit(event, payload) {
    this.handlers[event]?.forEach((h) => h(payload));
  }

  openMic(options) {
    this.calls.push(['openMic', options]);
    return Promise.resolve();
  }

  startTurn() {
    this.calls.push(['startTurn']);
  }

  closeMic() {
    this.calls.push(['closeMic']);
  }

  stopPlayback() {
    this.calls.push(['stopPlayback']);
    return 0;
  }

  pushAudio(pcm) {
    this.pushed.push(pcm);
  }
}

let client;
let session;
let ended;

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout'] });
  client = new FakeClient();
  session = new VoiceSession({ client, externalAudio: true, followUpMs: 10_000 });
  ended = 0;
  session.on('end', () => {
    ended += 1;
  });
  session.ready();
});

const texts = () => session.state.lines.map((l) => `${l.role}:${l.text}`);

describe('a wake', () => {
  it('opens the host-fed microphone and tells the engine a turn has started', () => {
    session.wake();
    assert.deepEqual(client.calls, [['openMic', { external: true }], ['startTurn']]);
    assert.equal(session.state.phase, 'listening');
  });

  it('with nothing said after it closes on its own, even though the engine reports listening', () => {
    session.wake();
    client.emit('state', 'listening');
    mock.timers.tick(10_000);
    assert.equal(ended, 1);
    assert.equal(session.state.phase, 'waiting');
    assert.deepEqual(client.calls.at(-1), ['closeMic']);
  });

  it('that the engine drops still closes, instead of waiting forever', () => {
    session.wake();
    client.emit('transcript', { role: 'user', text: 'mumble', partial: true });
    client.emit('state', 'idle');
    mock.timers.tick(10_000);
    assert.equal(ended, 1);
  });

  it('keeps waiting while someone is talking', () => {
    session.wake();
    mock.timers.tick(9_000);
    client.emit('transcript', { role: 'user', text: 'what time', partial: true });
    mock.timers.tick(5_000);
    assert.equal(ended, 0);
  });
});

describe('a reply', () => {
  it('makes the microphone deaf until it has finished playing', () => {
    session.wake();
    session.pushAudio(new Int16Array(1));
    client.emit('state', 'speaking');
    session.pushAudio(new Int16Array(2));
    client.emit('playback_done');
    session.pushAudio(new Int16Array(3));
    assert.deepEqual(client.pushed.map((p) => p.length), [1, 3]);
  });

  it('cut off by an interruption does not leave the microphone deaf', () => {
    session.wake();
    client.emit('state', 'speaking');
    client.emit('interrupt');
    session.pushAudio(new Int16Array(4));
    assert.equal(client.pushed.length, 1);
  });

  it('opens a follow-up window once heard, then closes', () => {
    session.wake();
    client.emit('state', 'thinking');
    mock.timers.tick(30_000);
    assert.equal(ended, 0, 'thinking holds the session open');
    client.emit('state', 'speaking');
    client.emit('playback_done');
    assert.equal(session.state.phase, 'listening');
    mock.timers.tick(10_000);
    assert.equal(ended, 1);
  });

  it('is cut off by the wake word, which starts a new question', () => {
    session.wake();
    client.emit('state', 'speaking');
    client.calls = [];
    session.wake();
    assert.deepEqual(client.calls.map((c) => c[0]), ['stopPlayback', 'openMic', 'startTurn']);
    session.pushAudio(new Int16Array(5));
    assert.equal(client.pushed.at(-1).length, 5, 'the microphone is no longer deaf');
    assert.equal(session.state.phase, 'listening');
  });

  it('closes as soon as it has been heard when the person said they were done', () => {
    session.wake();
    client.emit('state', 'speaking');
    client.emit('turn_done');
    client.emit('conversation_end');
    assert.equal(ended, 0, 'not while the goodbye is still playing');
    client.emit('playback_done');
    assert.equal(ended, 1);
    assert.equal(session.state.phase, 'waiting');
  });

  it('does not carry a goodbye into the next conversation', () => {
    session.wake();
    client.emit('conversation_end');
    client.emit('interrupt');
    client.emit('playback_done');
    assert.equal(ended, 0, 'an interruption means they kept talking');
    session.dismiss();
    session.wake();
    client.emit('playback_done');
    assert.equal(ended, 1, 'only the dismiss');
    assert.equal(session.state.phase, 'listening');
  });

  it('arrives as pieces that join one line', () => {
    session.wake();
    client.emit('transcript', { role: 'assistant', text: 'Apple closed at ', partial: false });
    client.emit('transcript', { role: 'assistant', text: '$195, up 1%.', partial: false });
    assert.deepEqual(texts(), ['assistant:Apple closed at $195, up 1%.']);
  });
});

describe('the lines', () => {
  it('name who asked on the final question only', () => {
    session.wake();
    client.emit('transcript', { role: 'user', text: 'turn off', partial: true });
    client.emit('speaker', { name: 'John', confidence: 0.9, reason: 'match' });
    client.emit('transcript', { role: 'user', text: 'turn off the tree', partial: false });
    assert.deepEqual(session.state.lines, [{ role: 'user', text: 'turn off the tree', partial: false, speaker: 'John' }]);
    client.emit('transcript', { role: 'user', text: 'and the lights', partial: false });
    assert.equal(session.state.lines.at(-1).speaker, undefined);
  });

  it('replace a growing partial in place, even after working lines arrive', () => {
    session.wake();
    client.emit('transcript', { role: 'user', text: 'what', partial: true });
    client.emit('status', { text: 'Thinking' });
    client.emit('transcript', { role: 'user', text: 'what time is it', partial: false });
    assert.deepEqual(texts(), ['user:what time is it', 'working:Thinking']);
  });

  it('start fresh with a new question after an answer', () => {
    session.wake();
    client.emit('transcript', { role: 'user', text: 'hi', partial: false });
    client.emit('transcript', { role: 'assistant', text: 'Hello.', partial: false });
    client.emit('transcript', { role: 'user', text: 'weather?', partial: false });
    assert.deepEqual(texts(), ['user:weather?']);
  });

  it('update a tool call in place when it finishes', () => {
    session.wake();
    client.emit('activity', { id: 'a', phase: 'started', text: 'Searching the news', ok: true });
    client.emit('activity', { id: 'a', phase: 'finished', text: 'Searching the news', ok: false });
    assert.deepEqual(texts(), ['working:Searching the news (failed)']);
  });

  it('ignore working lines between conversations', () => {
    client.emit('status', { text: 'Redirected current run' });
    assert.deepEqual(session.state.lines, []);
  });
});

describe('ending', () => {
  it('a lost connection ends the conversation and tells the host', () => {
    session.wake();
    client.emit('connection', 'disconnected');
    assert.equal(ended, 1);
    assert.equal(session.state.phase, 'waiting');
  });

  it('dismiss tells the host; an end the host made does not', () => {
    session.wake();
    session.dismiss();
    assert.equal(ended, 1);
    session.wake();
    session.hostEnded();
    assert.equal(ended, 1);
    assert.equal(session.state.phase, 'waiting');
  });

  it('audio after the end is not sent', () => {
    session.wake();
    session.dismiss();
    session.pushAudio(new Int16Array(1));
    assert.equal(client.pushed.length, 0);
  });
});

describe('waking again', () => {
  it('keeps the last conversation on screen for a few minutes, then starts fresh', () => {
    let now = 0;
    const s = new VoiceSession({ client, externalAudio: true, resumeMs: 180_000, now: () => now });
    s.ready();
    s.wake();
    client.emit('transcript', { role: 'user', text: 'what time is it', partial: false });
    s.dismiss();
    now = 60_000;
    s.wake();
    assert.equal(s.state.lines.length, 1, 'a minute later it carries on');
    s.dismiss();
    now = 60_000 + 180_000;
    s.wake();
    assert.deepEqual(s.state.lines, [], 'later it is a new conversation');
    s.dispose();
  });

  it('keeps the lines when the wake word cuts off a reply', () => {
    session.wake();
    client.emit('transcript', { role: 'assistant', text: 'Once upon a time', partial: false });
    session.wake();
    assert.deepEqual(texts(), ['assistant:Once upon a time']);
  });
});
