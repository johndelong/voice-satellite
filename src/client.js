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
export const PROTOCOL_VERSION = 8;

/** What a reply sends; dropped between startTurn and the engine listening again. */
const ABANDONED_REPLY = new Set([
  'state', 'transcript', 'audio', 'duck', 'resume', 'interrupt', 'turn_done', 'conversation_end', 'activity', 'error',
]);

/** Capture rate. Whisper and Silero both want 16 kHz, so nothing resamples. */
const CAPTURE_RATE = 16000;

/** Enough lead that a late chunk does not underrun, small enough to stay responsive. */
const SCHEDULE_LEAD = 0.12;

/** How far the reply drops when someone starts talking over it, and how fast. */
const DUCKED_GAIN = 0.15;
const DUCK_RAMP_SECONDS = 0.12;

/** How long to wait for the engine's hello before calling it a mismatch. */
const HELLO_TIMEOUT_MS = 4000;

/** First reconnect attempt, then doubling with jitter up to the ceiling. */
const RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30000;

export class VoiceSatelliteClient {
  /**
   * @param {object} options
   * @param {string} options.url  WebSocket URL of the engine, e.g. ws://host/ws
   * @param {boolean} [options.autoReconnect=true]
   * @param {boolean} [options.deviceWake=false]  the host hears its own wake
   *   word and pushes audio only while a conversation is open, so the engine
   *   need not look for the assistant's name in what it hears
   */
  constructor({ url, autoReconnect = true, deviceWake = false }) {
    this.url = url;
    this.autoReconnect = autoReconnect;
    this.deviceWake = deviceWake;

    this._listeners = new Map();
    this._socket = null;
    this._helloTimer = null;
    this._reconnectTimer = null;
    this._retryDelay = RECONNECT_DELAY_MS;

    this._captureContext = null;
    this._playbackContext = null;
    this._micStream = null;
    this._micSource = null;
    this._micNode = null;

    this._micOpen = false;
    this._engineState = 'idle';
    // Set by startTurn until the engine confirms it is listening. Frames of a
    // reply it abandoned are still in the socket; played, they kept the old
    // answer talking over a wake word, and its `speaking` state made the
    // session deaf to the new question.
    this._abandoning = false;

    // Playback is scheduled against the audio clock so consecutive chunks butt
    // up against each other without gaps. Sources are kept so an interruption
    // can stop audio that is already queued.
    this._playheadAt = 0;
    this._scheduled = [];
    // Everything plays through this, so a reply can be quietened without being
    // abandoned. Someone saying "mm-hm" over the assistant means carry on, and
    // stopping dead for it is worse than not reacting at all.
    this._gain = null;
    // When the current reply started playing, so an interruption can report how
    // much of it was actually heard rather than how much was sent.
    this._replyStartedAt = null;
    // Whether the engine has said this reply is complete. Audio arriving after
    // this would be the next reply, so the two are reset together.
    this._replyEnded = false;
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
   *
   * Events: 'connection' (connected|disconnected), 'state' (idle|listening|
   * thinking|speaking), 'transcript' ({role, text, partial}), 'speaker',
   * 'audio_level' ({source, level}), 'audio_envelope' ({levels, duration, delay}),
   * 'activity' (string), 'status' ({text}), 'diagnostic', 'interrupt', 'duck', 'resume',
   * 'error' (string),
   * 'turn_done' (the engine has sent the last of the reply),
   * 'conversation_end' (the person said they were finished; close once the reply has played),
   * 'playback_audio' ({pcm16, sampleRate, startsAt}: a chunk of reply and the wall-clock ms it reaches the speaker),
   * 'playback_stopped' (queued reply audio was cut off) and
   * 'playback_done' (the listener has now actually heard it, which is much
   * later — synthesis runs about thirty times faster than playback).
   *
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
    // Detaching first matters: without it a socket that closes after being
    // replaced still runs its handler, and each one schedules its own
    // reconnect, so the loops multiply instead of retrying.
    this._detach();
    clearTimeout(this._reconnectTimer);
    this._socket = new WebSocket(this.url);
    const socket = this._socket;

    // A silent version mismatch would surface later as audio that never plays
    // or a turn that never ends, so treat a missing hello as a failure.
    this._helloTimer = setTimeout(() => {
      this._emit('error', 'The voice engine did not identify itself. Version mismatch?');
    }, HELLO_TIMEOUT_MS);

    socket.onopen = () => {
      this._retryDelay = RECONNECT_DELAY_MS;
      this._emit('connection', 'connected');
    };
    socket.onclose = () => {
      if (this._socket !== socket) return;
      clearTimeout(this._helloTimer);
      this._emit('connection', 'disconnected');
      if (!this.autoReconnect) return;
      // Backed off and jittered. An engine that is down stays down for a while,
      // and a fixed one-second retry from every open tab is a thundering herd
      // against a machine that is probably already struggling.
      const wait = this._retryDelay * (0.5 + Math.random() * 0.5);
      this._retryDelay = Math.min(this._retryDelay * 2, MAX_RECONNECT_DELAY_MS);
      this._reconnectTimer = setTimeout(() => this.connect(), wait);
    };
    this._socket.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        this._emit('error', 'The voice engine sent something unreadable.');
        return;
      }
      this._receive(message);
    };
  }

  /** Close the connection and release the microphone. */
  disconnect() {
    this.autoReconnect = false;
    this.closeMic();
    clearTimeout(this._helloTimer);
    clearTimeout(this._reconnectTimer);
    this._detach();
    this._socket?.close();
    this._socket = null;
  }

  /** Stop listening to the current socket without closing it. */
  _detach() {
    this._abandoning = false;
    if (!this._socket) return;
    this._socket.onopen = null;
    this._socket.onclose = null;
    this._socket.onmessage = null;
  }

  _receive(message) {
    if (this._abandoning) {
      if (message.type === 'state' && message.state === 'listening') this._abandoning = false;
      else if (ABANDONED_REPLY.has(message.type)) return;
    }
    switch (message.type) {
      case 'hello':
        clearTimeout(this._helloTimer);
        if (message.protocol_version !== PROTOCOL_VERSION) {
          this._emit(
            'error',
            `Voice engine speaks protocol ${message.protocol_version}, this client speaks ${PROTOCOL_VERSION}.`,
          );
          // Carrying on regardless is what the mismatch check exists to
          // prevent: it resurfaces later as audio that never plays or a turn
          // that never ends, which is far harder to diagnose than a refusal.
          this.disconnect();
          break;
        }
        // Per connection: the engine keeps nothing about a satellite between
        // connections, so a reconnect has to say it again.
        if (this.deviceWake) this._socket?.send(JSON.stringify({ type: 'device_wake' }));
        break;
      case 'activity':
        // A tool call starting or finishing. These accumulate into the record
        // of a turn rather than replacing one another: 'started' opens an
        // entry and 'finished' closes the one carrying the same id. The whole
        // record is forwarded, since a renderer that wants only the summary
        // can read `text` and one that wants the working needs the rest.
        this._emit('activity', {
          id: message.id ?? '',
          phase: message.phase ?? 'started',
          tool: message.tool ?? '',
          text: message.text ?? '',
          detail: message.detail ?? '',
          result: message.result ?? '',
          ok: message.ok ?? true,
          ms: message.ms ?? 0,
        });
        break;
      case 'status':
        // The brain reporting on itself: a memory recalled, a skill updated.
        // Never an answer, so never to be spoken; a screen may show it.
        this._emit('status', { text: message.text ?? '' });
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
      case 'duck':
        // Someone has started talking. Drop the volume now — being heard is
        // immediate even when the decision to stop is not.
        this._setGain(DUCKED_GAIN);
        this._emit('duck');
        break;
      case 'resume':
        // It was an acknowledgement, or a door. Carry on.
        this._setGain(1);
        this._emit('resume');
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
      case 'turn_done':
        // Every audio chunk for this reply has already arrived; whatever is
        // still queued is the whole of what remains to be heard.
        this._replyEnded = true;
        this._maybeReportPlaybackDone();
        this._emit('turn_done');
        break;
      case 'conversation_end':
        this._emit('conversation_end');
        break;
      case 'error':
        // A turn that failed part-way still delivered audio, and nothing
        // further is coming. Without this the listener is never reported as
        // free and the follow-up window rests on the engine's estimate alone.
        this._replyEnded = true;
        this._maybeReportPlaybackDone();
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
   *
   * With `external`, no browser microphone is opened: the host captures audio
   * itself (a native app, or a page served without a secure context, where
   * getUserMedia is unavailable) and hands it over with pushAudio(). The host
   * is then responsible for echo cancellation.
   *
   * @param {object} [options]
   * @param {boolean} [options.external=false]
   */
  async openMic({ external = false } = {}) {
    if (this._micOpen) return;
    this.stopPlayback();
    if (external) {
      this._micOpen = true;
      return;
    }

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

  /**
   * Stream audio captured outside the browser. Requires openMic({ external:
   * true }); ignored while the microphone is closed, so a late frame from the
   * host cannot reopen a turn that was cancelled.
   *
   * @param {Int16Array} pcm  16 kHz mono PCM16
   */
  pushAudio(pcm) {
    if (!this._micOpen || this._micStream) return;
    let energy = 0;
    for (let i = 0; i < pcm.length; i += 1) energy += (pcm[i] / 32768) ** 2;
    this._emit('audio_level', {
      source: 'input',
      level: pcm.length ? Math.sqrt(energy / pcm.length) : 0,
    });
    this._sendPcm(pcm);
  }

  _sendAudio(samples) {
    if (!this._micOpen) return;
    let energy = 0;
    for (let i = 0; i < samples.length; i += 1) energy += samples[i] * samples[i];
    this._emit('audio_level', {
      source: 'input',
      level: samples.length ? Math.sqrt(energy / samples.length) : 0,
    });
    const pcm = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) {
      pcm[i] = Math.max(-1, Math.min(1, samples[i])) * 32767;
    }
    this._sendPcm(pcm);
  }

  _sendPcm(pcm) {
    if (this._socket?.readyState !== WebSocket.OPEN) return;
    const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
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

  /**
   * Tell the engine the next speech is addressed to it, without needing the
   * assistant's name in the transcript. For a host that has already decided
   * that — a wake word heard on the device, or a button — so the engine does
   * not second-guess it from a transcript that may have misheard the name.
   */
  startTurn() {
    if (this._socket?.readyState === WebSocket.OPEN) {
      this._abandoning = true;
      this._socket.send(JSON.stringify({ type: 'start_turn' }));
    }
  }

  /** Submit the turn now instead of waiting for the engine to detect the end. */
  endTurn() {
    if (this._socket?.readyState === WebSocket.OPEN) {
      this._socket.send(JSON.stringify({ type: 'end_turn' }));
    }
  }

  /** Ramp playback volume rather than stepping it, which clicks. */
  _setGain(value) {
    if (!this._gain || !this._playbackContext) return;
    const now = this._playbackContext.currentTime;
    this._gain.gain.cancelScheduledValues(now);
    this._gain.gain.setValueAtTime(this._gain.gain.value, now);
    this._gain.gain.linearRampToValueAtTime(value, now + DUCK_RAMP_SECONDS);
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
      this._gain = null;
    }
    const context = this._playbackContext;
    if (!this._gain) {
      this._gain = context.createGain();
      this._gain.connect(context.destination);
    }

    const buffer = context.createBuffer(1, samples.length, sampleRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i += 1) channel[i] = samples[i] / 32768;

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this._gain);
    this._playheadAt = Math.max(this._playheadAt, context.currentTime + SCHEDULE_LEAD);
    if (this._replyStartedAt === null) {
      this._replyStartedAt = this._playheadAt;
      this._replyEnded = false;
      // A reply that was ducked and then abandoned must not leave the next one
      // quiet.
      this._gain.gain.cancelScheduledValues(context.currentTime);
      this._gain.gain.setValueAtTime(1, context.currentTime);
    }
    source.start(this._playheadAt);
    // For a host that cancels its own speaker out of the microphone: exactly
    // what will play and when, by the wall clock, including the output path.
    this._emit('playback_audio', {
      pcm16: base64,
      sampleRate,
      startsAt: Date.now() + (this._playheadAt - context.currentTime + (context.outputLatency || 0)) * 1000,
    });
    // A short RMS envelope lets a renderer move with the speech that is
    // actually scheduled, rather than pulsing generically while in "speaking".
    const envelopeSize = 24;
    const bucketSize = Math.max(1, Math.ceil(channel.length / envelopeSize));
    const levels = [];
    for (let start = 0; start < channel.length; start += bucketSize) {
      let energy = 0;
      const end = Math.min(channel.length, start + bucketSize);
      for (let i = start; i < end; i += 1) energy += channel[i] * channel[i];
      levels.push(Math.sqrt(energy / (end - start)));
    }
    // Short, evenly sampled PCM windows preserve the actual shape/frequency of
    // the voice for renderers that draw a waveform. Twenty milliseconds holds
    // a few cycles of ordinary speech without turning the event into raw audio.
    const waveformFrameSize = Math.max(1, Math.round(sampleRate * .02));
    const waveformSamples = 96;
    const waveforms = [];
    for (let start = 0; start < channel.length; start += waveformFrameSize) {
      const end = Math.min(channel.length, start + waveformFrameSize);
      const waveform = [];
      for (let index = 0; index < waveformSamples; index += 1) {
        const source = start + Math.min(end - start - 1, Math.floor((index / waveformSamples) * (end - start)));
        waveform.push(channel[source]);
      }
      waveforms.push(waveform);
    }
    this._emit('audio_envelope', {
      source: 'output',
      levels,
      waveforms,
      duration: buffer.duration,
      delay: Math.max(0, this._playheadAt - context.currentTime),
    });
    this._playheadAt += buffer.duration;

    this._scheduled.push(source);
    source.onended = () => {
      this._scheduled = this._scheduled.filter((s) => s !== source);
      // The engine finishes sending long before the listener finishes hearing,
      // so it cannot know when someone is free to reply. Only this does.
      this._maybeReportPlaybackDone();
    };
  }

  /**
   * Report that the reply has been heard, if it actually has.
   *
   * A drained queue is not the end of a reply. The engine sends far faster than
   * the listener hears, so a late chunk empties the queue mid-sentence — and
   * reporting there told the engine the listener was free while the assistant
   * was still talking, opened the follow-up window early, and reset the
   * playhead so a barge-in immediately after reported nothing played. The
   * engine then recorded that it had said nothing and repeated itself.
   *
   * The engine sends every audio chunk before it sends the message that ends
   * the turn, and a WebSocket preserves that order, so "the turn has ended and
   * the queue is empty" is the only safe reading of finished.
   */
  _maybeReportPlaybackDone() {
    if (!this._replyEnded || this._scheduled.length > 0) return;
    if (this._replyStartedAt === null) return;
    this._replyStartedAt = null;
    this._replyEnded = false;
    if (this._socket?.readyState !== WebSocket.OPEN) return;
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
    this._replyEnded = false;
    this._emit('playback_stopped');
    return played;
  }
}
