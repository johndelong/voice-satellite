// Forwards microphone frames to the main thread. The capture AudioContext is
// created at 16 kHz, so the browser handles resampling and these frames need no
// conversion beyond float -> PCM16.
//
// Batched before crossing to the main thread. A render quantum is 128 samples —
// 8ms — and forwarding each one meant a postMessage, a JSON object and a base64
// string per quantum: about 125 WebSocket frames a second, each roughly 40%
// encoding overhead, for every satellite. Whisper and Silero both re-frame
// whatever arrives, so the only cost of batching is latency, and 32ms is far
// below anything the turn machinery measures — the shortest window it acts on
// is the 400ms of sustained speech that counts as an interruption.
const BATCH_SAMPLES = 512;

class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._batch = new Float32Array(BATCH_SAMPLES);
    this._filled = 0;
  }

  process(inputs) {
    const channel = inputs[0][0];
    if (!channel) return true;

    let offset = 0;
    while (offset < channel.length) {
      const take = Math.min(BATCH_SAMPLES - this._filled, channel.length - offset);
      this._batch.set(channel.subarray(offset, offset + take), this._filled);
      this._filled += take;
      offset += take;
      if (this._filled === BATCH_SAMPLES) {
        // Transferred rather than copied, so the buffer does not survive here.
        const full = this._batch;
        this.port.postMessage(full, [full.buffer]);
        this._batch = new Float32Array(BATCH_SAMPLES);
        this._filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('mic-processor', MicProcessor);
