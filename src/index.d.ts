export declare const PROTOCOL_VERSION: number;

export type EngineState = 'idle' | 'listening' | 'thinking' | 'speaking';
export type ConnectionStatus = 'connected' | 'disconnected';
export interface Transcript {
  role: 'user' | 'assistant' | string;
  text: string;
  /** Speech still in progress: replaces the previous partial, empty clears it. */
  partial: boolean;
}

export interface Speaker {
  /** Null when the engine would rather say nothing than guess. */
  name: string | null;
  confidence: number;
  reason: string;
}

/**
 * How the engine reached a decision, rather than what was said. Never
 * load-bearing: ignoring every one of these changes nothing about a
 * conversation. `kind` names the report and the remaining fields depend on it.
 */
export interface Diagnostic {
  kind: string;
  [field: string]: unknown;
}

export interface Activity {
  /** Identifies the call, so 'finished' closes the entry 'started' opened. */
  id: string;
  phase: 'started' | 'finished';
  tool: string;
  /** One-line summary — what a collapsed entry shows. */
  text: string;
  /** What the tool was asked to do. Bounded and redacted. */
  detail: string;
  /** What it gave back, on 'finished'. Bounded and redacted. */
  result: string;
  ok: boolean;
  ms: number;
}

export interface AudioLevel {
  source: 'input';
  /** Root-mean-square signal level, normally between zero and one. */
  level: number;
}

export interface AudioEnvelope {
  source: 'output';
  /** RMS levels spread evenly across this scheduled audio chunk. */
  levels: number[];
  /** Twenty-millisecond PCM windows sampled for lightweight waveform rendering. */
  waveforms: number[][];
  duration: number;
  /** Seconds until the listener will hear the start of this chunk. */
  delay: number;
}

export interface VoiceSatelliteEvents {
  speaker: Speaker;
  diagnostic: Diagnostic;
  /** A tool call starting or finishing; accumulates into the record of a turn. */
  activity: Activity;
  /** The brain reporting on itself, never an answer: show it, do not speak it. */
  status: { text: string };
  connection: ConnectionStatus;
  state: EngineState;
  transcript: Transcript;
  /** Live microphone energy for input-reactive interfaces. */
  audio_level: AudioLevel;
  /** Time-aligned assistant audio energy for output-reactive interfaces. */
  audio_envelope: AudioEnvelope;
  interrupt: void;
  /** Someone started talking over the reply; it has quietened, not stopped. */
  duck: void;
  /** It was an acknowledgement or a noise; the reply is back to full volume. */
  resume: void;
  /** The engine has sent the last of this reply; what is queued is all that remains. */
  turn_done: void;
  /** The listener has now actually heard the reply, which is later than turn_done. */
  playback_done: void;
  /** A chunk of reply audio as scheduled, for a host that cancels its speaker out of the microphone. */
  playback_audio: { pcm16: string; sampleRate: number; startsAt: number };
  /** Reply audio already queued was cut off. */
  playback_stopped: void;
  /** The person said they were finished: close once this reply has played. */
  conversation_end: void;
  error: string;
}

export declare class VoiceSatelliteClient {
  /** `deviceWake`: the host hears its own wake word, so the engine need not look for the name. */
  constructor(options: { url: string; autoReconnect?: boolean; deviceWake?: boolean });

  readonly micOpen: boolean;
  readonly engineState: EngineState;

  on<K extends keyof VoiceSatelliteEvents>(
    event: K,
    handler: (payload: VoiceSatelliteEvents[K]) => void,
  ): () => void;

  connect(): void;
  disconnect(): void;
  /** With `external`, audio comes from pushAudio() instead of a browser microphone. */
  openMic(options?: { external?: boolean }): Promise<void>;
  /** 16 kHz mono PCM16 captured by the host; only after openMic({ external: true }). */
  pushAudio(pcm: Int16Array): void;
  closeMic(): void;
  /** The next speech is addressed to the assistant; no name needed in it. */
  startTurn(): void;
  endTurn(): void;
  stopPlayback(): void;
}

export type VoicePhase = 'off' | 'waiting' | 'listening' | 'thinking' | 'speaking';

export interface VoiceLine {
  /** `working` is what happens behind the scenes: tool calls and the brain's own status. Shown, never spoken. */
  role: 'user' | 'assistant' | 'working';
  text: string;
  partial: boolean;
  /** For a tool call, so its finish updates the line its start added. */
  id?: string;
  /** Who asked, when the engine recognized the voice. */
  speaker?: string;
}

export interface VoiceSessionState {
  /** `off` until the host's wake word is listening, then `waiting` between conversations. */
  phase: VoicePhase;
  /** The current exchange: what was heard, and what came back. */
  lines: VoiceLine[];
  error: string | null;
}

export declare const FOLLOW_UP_MS: number;
export declare const MAX_LINES: number;

/**
 * One conversation at a time on a screen with its own wake word. Owns when the
 * microphone is deaf, when a conversation ends, and the lines to show.
 */
export declare class VoiceSession {
  /** `externalAudio`: audio arrives through pushAudio() rather than a browser microphone. */
  constructor(options: { client: VoiceSatelliteClient; externalAudio?: boolean; followUpMs?: number; maxLines?: number });

  readonly client: VoiceSatelliteClient;
  readonly state: VoiceSessionState;
  readonly inSession: boolean;

  /** `end` fires when the session closes itself (timeout, dismiss, lost connection), so the host can stop streaming. */
  on(event: 'change', handler: (state: VoiceSessionState) => void): () => void;
  on(event: 'end', handler: () => void): () => void;

  /** The host's wake word is listening. */
  ready(): void;
  /** The wake word fired: open a fresh conversation. */
  wake(): void;
  /** 16 kHz mono PCM16 the host captured; dropped while a reply plays. */
  pushAudio(pcm: Int16Array): void;
  /** Ends the conversation now, stopping any reply. */
  dismiss(): void;
  /** The host ended the conversation itself. */
  hostEnded(): void;
  dispose(): void;
}
