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

export interface VoiceSatelliteEvents {
  speaker: Speaker;
  /** What the brain is doing during a pause; transient, replace rather than append. */
  activity: string;
  connection: ConnectionStatus;
  state: EngineState;
  transcript: Transcript;
  interrupt: void;
  error: string;
}

export declare class VoiceSatelliteClient {
  constructor(options: { url: string; autoReconnect?: boolean });

  readonly micOpen: boolean;
  readonly engineState: EngineState;

  on<K extends keyof VoiceSatelliteEvents>(
    event: K,
    handler: (payload: VoiceSatelliteEvents[K]) => void,
  ): () => void;

  connect(): void;
  disconnect(): void;
  openMic(): Promise<void>;
  closeMic(): void;
  endTurn(): void;
  stopPlayback(): void;
}
