/**
 * Minimal stand-ins for the browser APIs the client touches.
 *
 * They record what the client asked for rather than producing sound, which is
 * enough to pin the things that have actually broken here before: audio that
 * keeps playing after an interruption, and a microphone left open after a turn.
 */

export class FakeWebSocket {
  static OPEN = 1;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.OPEN;
    this.sent = [];
    this.closed = false;
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.closed = true;
    this.onclose?.();
  }

  /** Deliver a frame as the engine would. */
  deliver(message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  get sentTypes() {
    return this.sent.map((m) => m.type);
  }
}

class FakeBufferSource {
  constructor(context) {
    this._context = context;
    this.startedAt = null;
    this.stopped = false;
    this.connected = false;
  }

  connect() {
    this.connected = true;
  }

  start(when) {
    this.startedAt = when;
    this._context.started.push(this);
  }

  stop() {
    if (this.stopped) throw new Error('already stopped');
    this.stopped = true;
  }
}

export class FakeAudioContext {
  static instances = [];

  constructor(options = {}) {
    this.sampleRate = options.sampleRate ?? 48000;
    this.currentTime = 0;
    this.destination = {};
    this.started = [];
    this.resumed = false;
    this.closed = false;
    this.audioWorklet = { addModule: async () => { this.moduleAdded = true; } };
    FakeAudioContext.instances.push(this);
  }

  createBuffer(channels, length, sampleRate) {
    const data = new Float32Array(length);
    return {
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: () => data,
    };
  }

  createBufferSource() {
    return new FakeBufferSource(this);
  }

  createGain() {
    const context = this;
    this.gainNode = {
      gain: {
        value: 1,
        ramps: [],
        cancelScheduledValues() {},
        setValueAtTime(v) { this.value = v; },
        linearRampToValueAtTime(v) { this.value = v; this.ramps.push(v); },
      },
      connect() { context.gainConnected = true; },
    };
    return this.gainNode;
  }

  createMediaStreamSource() {
    return { connect: () => { this.micConnected = true; }, disconnect: () => { this.micConnected = false; } };
  }

  async resume() {
    this.resumed = true;
  }

  async close() {
    this.closed = true;
  }
}

export class FakeAudioWorkletNode {
  constructor() {
    this.port = { onmessage: null };
    this.disconnected = false;
  }

  disconnect() {
    this.disconnected = true;
  }
}

export function installBrowserGlobals() {
  FakeWebSocket.instances = [];
  FakeAudioContext.instances = [];

  const tracks = [{ stopped: false, stop() { this.stopped = true; } }];
  globalThis.WebSocket = FakeWebSocket;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  globalThis.window = { AudioContext: FakeAudioContext };
  // Node ships a read-only `navigator`, so plain assignment throws.
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => tracks }) } },
    configurable: true,
    writable: true,
  });
  return { tracks };
}

/** Encode Float32 samples the way the engine would send them back. */
export function pcm16Base64(samples) {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) pcm[i] = samples[i] * 32767;
  const bytes = new Uint8Array(pcm.buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}
