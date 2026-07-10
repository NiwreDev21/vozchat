// Procesa el audio del micrófono en el hilo de audio dedicado
// (no el hilo principal), por eso no se ve afectado si el
// navegador frena la pestaña al minimizarla o cambiar de ventana.

const TARGET_RATE = 16000;

class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_RATE; // "sampleRate" es global en este scope
  }

  _downsample(data) {
    if (this.ratio === 1) return data;
    const newLength = Math.round(data.length / this.ratio);
    const result = new Float32Array(newLength);
    for (let i = 0; i < newLength; i++) {
      const idx = Math.floor(i * this.ratio);
      result[i] = idx < data.length ? data[idx] : 0;
    }
    return result;
  }

  _floatTo16Bit(data) {
    const out = new Int16Array(data.length);
    for (let i = 0; i < data.length; i++) {
      const s = Math.max(-1, Math.min(1, data[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  process(inputs) {
    const channelData = inputs[0]?.[0];
    if (channelData && channelData.length) {
      const pcm16 = this._floatTo16Bit(this._downsample(channelData));
      // Se transfiere el buffer (sin copiar) al hilo principal.
      this.port.postMessage(pcm16.buffer, [pcm16.buffer]);
    }
    return true; // mantiene vivo el procesador
  }
}

registerProcessor('mic-processor', MicProcessor);