declare const sampleRate: number;
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

/** Downmix all input channels and emit roughly 100ms of mono audio per message. */
class TransVideoPcmProcessor extends AudioWorkletProcessor {
  private readonly buffer = new Float32Array(Math.round(sampleRate / 10));
  private offset = 0;
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const channels = inputs[0] ?? [];
    const length = channels[0]?.length ?? 0;
    for (let i = 0; i < length; i++) {
      let mono = 0;
      for (const channel of channels) mono += channel[i] ?? 0;
      this.buffer[this.offset++] = mono / Math.max(1, channels.length);
      if (this.offset === this.buffer.length) {
        const packet = this.buffer.slice();
        this.port.postMessage(packet, [packet.buffer]);
        this.offset = 0;
      }
    }
    for (const output of outputs) for (const channel of output) channel.fill(0);
    return true;
  }
}

registerProcessor("transvideo-pcm", TransVideoPcmProcessor);
