// Forwards raw microphone frames to the main thread. The capture AudioContext is
// created at 16 kHz, so the browser handles resampling and these frames need no
// conversion beyond float -> PCM16.
class MicProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0][0];
    if (channel) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor('mic-processor', MicProcessor);
