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
