/**
 * One conversation at a time on a screen with its own wake word: what to show,
 * when the microphone is deaf, and when the conversation is over.
 *
 * The client speaks the engine's protocol; this decides what a wake, a reply
 * and a silence mean for the person standing in front of the screen. A host
 * renders `state` and tells the session about its wake word and its audio.
 */

/** After a reply, how long a follow-up may start without the wake word. Also how long an empty wake lasts. */
export const FOLLOW_UP_MS = 10_000;

/** A wake this soon after a conversation ended picks it back up on screen. */
export const RESUME_MS = 3 * 60_000;

/** Enough to follow one exchange; older lines scroll away. */
export const MAX_LINES = 12;

export class VoiceSession {
  constructor({ client, externalAudio = false, followUpMs = FOLLOW_UP_MS, maxLines = MAX_LINES, resumeMs = RESUME_MS, now = Date.now }) {
    this.client = client;
    this._resumeMs = resumeMs;
    this._now = now;
    this._endedAt = -Infinity;
    this._external = externalAudio;
    this._followUpMs = followUpMs;
    this._maxLines = maxLines;
    this._state = { phase: 'off', lines: [], error: null };
    this._handlers = { change: new Set(), end: new Set() };
    this._inSession = false;
    // A screen cannot listen and speak at once well enough for talking over a
    // reply to work: echo cancellation leaves enough of the reply in the
    // microphone to interrupt itself. So the microphone is deaf from the
    // moment a reply starts until it has finished playing, and the follow-up
    // window is where the next thing gets said.
    this._replyPlaying = false;
    // The engine names who it heard just before it sends what they said.
    this._heardFrom = undefined;
    this._followUp = undefined;
    // The person said they were done; the conversation closes when the reply
    // they are hearing finishes instead of holding a follow-up window open.
    this._closing = false;
    this._removers = [
      client.on('state', (engine) => this._engineState(engine)),
      client.on('speaker', ({ name }) => {
        this._heardFrom = name ?? undefined;
      }),
      client.on('transcript', (t) => this._transcript(t)),
      client.on('activity', (a) => this._activity(a)),
      client.on('status', ({ text }) => {
        if (this._inSession && text) this._append({ role: 'working', text, partial: false });
      }),
      client.on('interrupt', () => {
        // The reply was cut off and will never report finishing, so the
        // microphone would otherwise stay deaf for the rest of the session.
        this._replyPlaying = false;
        this._closing = false;
      }),
      client.on('conversation_end', () => {
        if (this._inSession) this._closing = true;
      }),
      client.on('playback_done', () => {
        this._replyPlaying = false;
        if (!this._inSession) return;
        if (this._closing) {
          this._end(true);
          return;
        }
        this._armFollowUp();
        this._set({ phase: 'listening' });
      }),
      client.on('error', (message) => this._set({ error: message })),
      client.on('connection', (c) => {
        if (c === 'connected') this._set({ error: null });
        else this._end(true);
      }),
    ];
  }

  get state() {
    return this._state;
  }

  get inSession() {
    return this._inSession;
  }

  /** `change` carries the new state; `end` fires when the session closes itself, so the host can stop streaming. */
  on(event, handler) {
    this._handlers[event].add(handler);
    return () => this._handlers[event].delete(handler);
  }

  /** The host's wake word is listening. */
  ready() {
    if (this._state.phase === 'off') this._set({ phase: 'waiting' });
  }

  /**
   * The wake word fired: open a fresh conversation. Heard while a reply is
   * playing, it cuts the reply off; the engine abandons it on `startTurn`.
   */
  wake() {
    this._inSessionBefore = this._inSession;
    if (this._inSession) this.client.stopPlayback();
    this._inSession = true;
    this._replyPlaying = false;
    this._closing = false;
    void this.client.openMic({ external: this._external });
    // The host already heard the wake word. Without this the engine decides
    // again from the transcript, and a misheard name loses the request.
    this.client.startTurn();
    // The brain keeps the whole conversation; the screen keeps the last of it
    // for a little while, so asking again does not look like starting over.
    const resuming = this._inSessionBefore || this._now() - this._endedAt < this._resumeMs;
    this._inSessionBefore = false;
    this._state = { phase: 'listening', lines: resuming ? this._state.lines : [], error: null };
    this._emit('change', this._state);
    this._armFollowUp();
  }

  /** Audio the host captured; dropped while a reply plays. */
  pushAudio(pcm) {
    if (this._inSession && !this._replyPlaying) this.client.pushAudio(pcm);
  }

  /** Ends the conversation now, stopping any reply. */
  dismiss() {
    this._end(true);
  }

  /** The host ended the conversation itself; nothing to tell it. */
  hostEnded() {
    this._end(false);
  }

  dispose() {
    this._end(false);
    this._removers.forEach((remove) => remove());
    this._removers = [];
  }

  _end(tellHost) {
    clearTimeout(this._followUp);
    this._replyPlaying = false;
    this._closing = false;
    if (!this._inSession) return;
    this._inSession = false;
    this._endedAt = this._now();
    this.client.closeMic();
    this._set({ phase: 'waiting' });
    if (tellHost) this._emit('end');
  }

  _armFollowUp() {
    clearTimeout(this._followUp);
    this._followUp = setTimeout(() => this._end(true), this._followUpMs);
  }

  _engineState(engine) {
    if (!this._inSession) return;
    if (engine === 'speaking') this._replyPlaying = true;
    // Back to idle without a reply to wait for: whatever was heard was dropped
    // or came to nothing. Nothing else would close the conversation, so start
    // the same countdown a finished reply does.
    if (engine === 'idle' && !this._replyPlaying) this._armFollowUp();
    // Listening alone keeps the countdown running: the engine reports it as
    // soon as the turn opens, before anyone has said a word, and a wake with
    // nothing after it has to close on its own.
    if (engine === 'thinking' || engine === 'speaking') clearTimeout(this._followUp);
    if (engine === 'listening' || engine === 'thinking' || engine === 'speaking') this._set({ phase: engine });
  }

  _transcript({ role, text, partial }) {
    if (role !== 'user' && role !== 'assistant') return;
    // Someone is talking, so the countdown waits for them to finish.
    if (this._inSession && role === 'user' && text) clearTimeout(this._followUp);
    let speaker;
    if (role === 'user' && !partial) {
      speaker = this._heardFrom;
      this._heardFrom = undefined;
    }
    let lines = this._state.lines;
    // A new question starts a fresh exchange.
    if (role === 'user' && lines.some((l) => l.role === 'assistant')) lines = [];
    const line = speaker ? { role, text, partial, speaker } : { role, text, partial };
    // A partial is replaced in place as it grows, never repeated, even when
    // working lines have arrived since it started.
    const growing = lines.findLastIndex((l) => l.role === role && l.partial);
    if (growing >= 0) {
      this._set({ lines: text ? lines.map((l, i) => (i === growing ? line : l)) : lines.filter((_, i) => i !== growing) });
      return;
    }
    // A reply arrives as pieces while it is written, each the next part of
    // the same text, so they join one line rather than each starting its own.
    const last = lines.at(-1);
    if (role === 'assistant' && !partial && last?.role === 'assistant' && !last.partial) {
      this._set({ lines: [...lines.slice(0, -1), { ...last, text: last.text + text }] });
      return;
    }
    if (text) this._set({ lines: [...lines, line].slice(-this._maxLines) });
    else if (lines !== this._state.lines) this._set({ lines });
  }

  _activity({ id, phase, text, ok }) {
    if (!this._inSession || !text) return;
    const line = { role: 'working', text: phase === 'finished' && !ok ? `${text} (failed)` : text, partial: false, id };
    const at = id ? this._state.lines.findIndex((l) => l.role === 'working' && l.id === id) : -1;
    if (at >= 0) this._set({ lines: this._state.lines.map((l, i) => (i === at ? line : l)) });
    else this._append(line);
  }

  _append(line) {
    this._set({ lines: [...this._state.lines, line].slice(-this._maxLines) });
  }

  _set(patch) {
    this._state = { ...this._state, ...patch };
    this._emit('change', this._state);
  }

  _emit(event, payload) {
    this._handlers[event].forEach((handler) => handler(payload));
  }
}
