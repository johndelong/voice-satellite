/**
 * Browser satellite for a voice engine: a microphone and a speaker, and nothing
 * else. Turn-taking, address detection, and interruption all live in the engine,
 * so every surface behaves the same and no UI reimplements a conversation.
 *
 * This class holds no UI. Subscribe to events and render however you like; the
 * demo in this repo is one example, and an app with its own design system is
 * another.
 */

/** The protocol this client speaks. The engine announces its own on connect. */
export const PROTOCOL_VERSION = 5;

/** Capture rate. Whisper and Silero both want 16 kHz, so nothing resamples. */
const CAPTURE_RATE = 16000;

/** Enough lead that a late chunk does not underrun, small enough to stay responsive. */
const SCHEDULE_LEAD = 0.12;

/** How long to wait for the engine's hello before calling it a mismatch. */
const HELLO_TIMEOUT_MS = 4000;

export class VoiceSatelliteClient {
  /**
   * @param {object} options
   * @param {string} options.url  WebSocket URL of the engine, e.g. ws://host/ws
   * @param {boolean} [options.autoReconnect=true]
   */
  constructor({ url, autoReconnect = true }) {
    this.url = url;
    this.autoReconnect = autoReconnect;

    this._listeners = new Map();
    this._socket = null;
    this._helloTimer = null;

    this._captureContext = null;
    this._playbackContext = null;
    this._micStream = null;
    this._micSource = null;
    this._micNode = null;

    this._micOpen = false;
    this._engineState = 'idle';

    // Playback is scheduled against the audio clock so consecutive chunks butt
    // up against each other without gaps. Sources are kept so an interruption
    // can stop audio that is already queued.
    this._playheadAt = 0;
    this._scheduled = [];
    // When the current reply started playing, so an interruption can report how
    // much of it was actually heard rather than how much was sent.
    this._replyStartedAt = null;
  }

  /** @returns {boolean} whether the microphone is currently open */
  get micOpen() {
    return this._micOpen;
  }

  /** @returns {string} the engine's last reported state */
  get engineState() {
    return this._engineState;
  }

  /**
   * Subscribe to an event.
   * Events: 'connection' (connected|disconnected), 'state' (idle|listening|
   * thinking|speaking), 'transcript' ({role, text}), 'interrupt', 'error' (string).
   * @returns {() => void} unsubscribe
   */
  on(event, handler) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(handler);
    return () => this._listeners.get(event)?.delete(handler);
  }

  _emit(event, payload) {
    for (const handler of this._listeners.get(event) ?? []) {
      try {
        handler(payload);
      } catch (error) {
        console.error(`voice-satellite: ${event} handler failed`, error);
      }
    }
  }

  /** Connect to the engine. Reconnects on drop unless disabled. */
  connect() {
    this._socket = new WebSocket(this.url);

    // A silent version mismatch would surface later as audio that never plays
    // or a turn that never ends, so treat a missing hello as a failure.
    this._helloTimer = setTimeout(() => {
      this._emit('error', 'The voice engine did not identify itself. Version mismatch?');
    }, HELLO_TIMEOUT_MS);

    this._socket.onopen = () => this._emit('connection', 'connected');
    this._socket.onclose = () => {
      clearTimeout(this._helloTimer);
      this._emit('connection', 'disconnected');
      if (this.autoReconnect) setTimeout(() => this.connect(), 1000);
    };
    this._socket.onmessage = (event) => this._receive(JSON.parse(event.data));
  }

  /** Close the connection and release the microphone. */
  disconnect() {
    this.autoReconnect = false;
    this.closeMic();
    clearTimeout(this._helloTimer);
    this._socket?.close();
    this._socket = null;
  }

  _receive(message) {
    switch (message.type) {
      case 'hello':
        clearTimeout(this._helloTimer);
        if (message.protocol_version !== PROTOCOL_VERSION) {
          this._emit(
            'error',
            `Voice engine speaks protocol ${message.protocol_version}, this client speaks ${PROTOCOL_VERSION}.`,
          );
        }
        break;
      case 'activity':
        // What the assistant is doing while it thinks. Transient by nature:
        // renderers should replace rather than accumulate these.
        this._emit('activity', message.text ?? '');
        break;
      case 'diagnostic':
        // How a decision was reached, rather than what was said. Nothing in a
        // conversation depends on these, so a renderer may ignore every one.
        this._emit('diagnostic', message);
        break;
      case 'speaker':
        // Who the engine believes is talking. Null means it would rather say
        // nothing than guess, which is the common case in a noisy room.
        this._emit('speaker', {
          name: message.name ?? null,
          confidence: message.confidence ?? 0,
          reason: message.reason ?? '',
        });
        break;
      case 'state':
        this._engineState = message.state;
        this._emit('state', message.state);
        break;
      case 'transcript':
        // A partial replaces the previous partial; a final one is appended.
        // Renderers must not concatenate partials or the sentence repeats
        // itself as it grows.
        this._emit('transcript', {
          role: message.role,
          text: message.text,
          partial: Boolean(message.partial),
        });
        break;
      case 'audio':
        this._play(message.pcm16, message.sample_rate);
        break;
      case 'interrupt': {
        const played = this.stopPlayback();
        // The engine only knows what it sent; queued audio that never reached
        // the speaker is the difference, and this is the only place it is known.
        if (this._socket?.readyState === WebSocket.OPEN) {
          this._socket.send(JSON.stringify({ type: 'played', seconds: played }));
        }
        this._emit('interrupt');
        break;
      }
      case 'error':
        this._emit('error', message.message);
        break;
      default:
        break;
    }
  }

  /**
   * Open the microphone and stream to the engine. The microphone stays open —
   * including while the assistant speaks, which is what makes interrupting
   * possible — until closeMic().
   */
  async openMic() {
    if (this._micOpen) return;
    this.stopPlayback();

    if (!this._captureContext) {
      this._captureContext = new (window.AudioContext || window.webkitAudioContext)({
        sampleRate: CAPTURE_RATE,
      });
      await this._captureContext.audioWorklet.addModule(
        new URL('./mic-worklet.js', import.meta.url),
      );
    }
    await this._captureContext.resume();

    // Echo cancellation is not optional: an open microphone during playback
    // hears the assistant, and without it the engine interrupts itself.
    this._micStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    this._micSource = this._captureContext.createMediaStreamSource(this._micStream);
    this._micNode = new AudioWorkletNode(this._captureContext, 'mic-processor');
    this._micNode.port.onmessage = ({ data }) => this._sendAudio(data);
    this._micSource.connect(this._micNode);
    this._micOpen = true;
  }

  _sendAudio(samples) {
    if (!this._micOpen || this._socket?.readyState !== WebSocket.OPEN) return;
    const pcm = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) {
      pcm[i] = Math.max(-1, Math.min(1, samples[i])) * 32767;
    }
    const bytes = new Uint8Array(pcm.buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    this._socket.send(JSON.stringify({ type: 'audio', pcm16: btoa(binary) }));
  }

  /**
   * Release the microphone. Tears the capture graph all the way down: stopping
   * tracks alone leaves the input device open and the recording indicator lit.
   */
  closeMic() {
    this._micOpen = false;
    if (this._micNode) {
      this._micNode.port.onmessage = null;
      this._micNode.disconnect();
      this._micNode = null;
    }
    if (this._micSource) {
      this._micSource.disconnect();
      this._micSource = null;
    }
    if (this._micStream) {
      this._micStream.getTracks().forEach((track) => track.stop());
      this._micStream = null;
    }
    this.stopPlayback();
    if (this._socket?.readyState === WebSocket.OPEN) {
      this._socket.send(JSON.stringify({ type: 'cancel' }));
    }
  }

  /** Submit the turn now instead of waiting for the engine to detect the end. */
  endTurn() {
    if (this._socket?.readyState === WebSocket.OPEN) {
      this._socket.send(JSON.stringify({ type: 'end_turn' }));
    }
  }

  _play(base64, sampleRate) {
    // Decode before touching the audio hardware: an empty frame should be a
    // no-op, not a reason to open an audio context.
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
    if (!samples.length) return;

    if (!this._playbackContext || this._playbackContext.sampleRate !== sampleRate) {
      this._playbackContext = new (window.AudioContext || window.webkitAudioContext)({
        sampleRate,
      });
      this._playheadAt = 0;
    }
    const context = this._playbackContext;

    const buffer = context.createBuffer(1, samples.length, sampleRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i += 1) channel[i] = samples[i] / 32768;

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    this._playheadAt = Math.max(this._playheadAt, context.currentTime + SCHEDULE_LEAD);
    if (this._replyStartedAt === null) this._replyStartedAt = this._playheadAt;
    source.start(this._playheadAt);
    this._playheadAt += buffer.duration;

    this._scheduled.push(source);
    source.onended = () => {
      this._scheduled = this._scheduled.filter((s) => s !== source);
      // The engine finishes sending long before the listener finishes hearing,
      // so it cannot know when someone is free to reply. Only this does.
      if (this._scheduled.length === 0) this._reportPlaybackDone();
    };
  }

  _reportPlaybackDone() {
    if (this._socket?.readyState !== WebSocket.OPEN) return;
    this._replyStartedAt = null;
    this._socket.send(JSON.stringify({ type: 'playback_done' }));
    this._emit('playback_done');
  }

  /**
   * Stop audio immediately, including chunks already handed to the audio clock.
   * Without reaching into the queue, an interruption keeps talking over the user.
   */
  _reportPlaybackDone() {
    if (this._socket?.readyState !== WebSocket.OPEN) return;
    this._replyStartedAt = null;
    this._socket.send(JSON.stringify({ type: 'playback_done' }));
    this._emit('playback_done');
  }

  /**
   * Stop audio immediately, including chunks already handed to the audio clock.
   * Without reaching into the queue, an interruption keeps talking over the user.
   *
   * @returns {number} seconds of the current reply that actually played.
   */
  stopPlayback() {
    const context = this._playbackContext;
    let played = 0;
    if (context && this._replyStartedAt !== null) {
      // Clamped both ways: never past what was scheduled, never below zero for
      // audio stopped before it began.
      played = Math.max(0, Math.min(context.currentTime, this._playheadAt) - this._replyStartedAt);
    }
    this._scheduled.forEach((source) => {
      try {
        source.stop();
      } catch {
        /* already finished */
      }
    });
    this._scheduled = [];
    this._playheadAt = 0;
    this._replyStartedAt = null;
    return played;
  }
}
