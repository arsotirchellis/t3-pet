// AudioWorkletProcessor that downsamples native microphone audio to 16 kHz mono Float32 PCM
// (matching T3 Code's speech pipeline) and emits smooth RMS levels for the live waveform meter.
const TARGET_RATE = 16000;
const MAX_SAMPLES = TARGET_RATE * 5 * 60; // 5-minute ceiling

class WindowedSincResampler {
  constructor(inputRate) {
    if (inputRate < TARGET_RATE) {
      throw new Error('Microphone sample rate must be at least 16 kHz.');
    }
    this.ratio = inputRate / TARGET_RATE;
    const taps = inputRate === TARGET_RATE ? 1 : 63;
    this.coefficients = new Float64Array(taps);
    this.history = new Float32Array(taps);
    this.position = 0;
    this.phase = 0;

    const half = (taps - 1) / 2;
    const cutoff = 7200 / inputRate;
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const k = i - half;
      const sinc = k === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * k) / (Math.PI * k);
      const win = half === 0 ? 1 : 0.54 - 0.46 * Math.cos((Math.PI * i) / half);
      this.coefficients[i] = sinc * win;
      sum += this.coefficients[i];
    }
    for (let i = 0; i < taps; i++) this.coefficients[i] /= sum;
  }

  push(samples) {
    const out = [];
    const len = this.history.length;
    for (let i = 0; i < samples.length; i++) {
      this.history[this.position] = samples[i];
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        let acc = 0;
        for (let t = 0; t < len; t++) {
          const idx = (this.position - t + len) % len;
          acc += this.history[idx] * this.coefficients[t];
        }
        out.push(Math.max(-1, Math.min(1, acc)));
      }
      this.position = (this.position + 1) % len;
    }
    return Float32Array.from(out);
  }

  flush() {
    if (this.coefficients.length === 1) return new Float32Array(0);
    return this.push(new Float32Array(this.history.length - 1));
  }
}

class T3PetPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.resampler = new WindowedSincResampler(sampleRate);
    this.chunk = new Float32Array(8000); // 0.5 s at 16 kHz = 32,000 bytes
    this.length = 0;
    this.recording = false;
    this.flushed = false;
    this.samples = 0;
    this.levelSamples = 0;
    this.levelEnergy = 0;
    this.level = 0;

    this.port.onmessage = ({ data }) => {
      if (data === 'start') {
        this.recording = true;
      } else if (data === 'stop') {
        this.recording = false;
        if (!this.flushed) {
          this.append(this.resampler.flush());
          this.flushed = true;
        }
        if (this.length > 0) this.publish();
        this.port.postMessage('stopped');
      }
    };
  }

  publish() {
    const slice = this.chunk.slice(0, this.length);
    this.port.postMessage(slice, [slice.buffer]);
    this.length = 0;
  }

  append(samples) {
    for (let i = 0; i < samples.length; i++) {
      if (this.samples >= MAX_SAMPLES) {
        this.recording = false;
        if (this.length > 0) this.publish();
        this.port.postMessage('limit');
        break;
      }
      this.chunk[this.length++] = samples[i];
      this.samples++;
      if (this.length === this.chunk.length) this.publish();
    }
  }

  process(inputs) {
    if (!this.recording) return true;
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const chCount = input.length;
    const frameLen = input[0].length;
    const mono = new Float32Array(frameLen);
    for (let c = 0; c < chCount; c++) {
      const ch = input[c];
      for (let i = 0; i < frameLen; i++) mono[i] += ch[i] / chCount;
    }

    for (let i = 0; i < frameLen; i++) {
      const s = mono[i];
      this.levelEnergy += s * s;
      this.levelSamples++;
      if (this.levelSamples >= sampleRate / 20) {
        const rms = Math.min(1, Math.sqrt(this.levelEnergy / this.levelSamples) * 4);
        const tau = rms > this.level ? 0.075 : 0.2;
        const decay = Math.exp(-this.levelSamples / sampleRate / tau);
        this.level = rms + (this.level - rms) * decay;
        this.port.postMessage(this.level);
        this.levelEnergy = 0;
        this.levelSamples = 0;
      }
    }

    this.append(this.resampler.push(mono));
    return true;
  }
}

registerProcessor('t3pet-pcm-capture', T3PetPcmCaptureProcessor);
