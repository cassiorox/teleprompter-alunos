// AudioWorklet: recebe o microfone na taxa nativa do aparelho (44,1 ou 48 kHz), reduz para 16 kHz mono em
// PCM de 16 bits e entrega pedaços de ~40 ms para a página mandar à Deepgram. Pedaço pequeno = menos atraso.
const SAIDA = 16000;
const PEDACO = 640; // amostras a 16 kHz = 40 ms

class Captura extends AudioWorkletProcessor {
  constructor() {
    super();
    this.passo = sampleRate / SAIDA;
    this.fase = 0;
    this.soma = 0;
    this.n = 0;
    this.buf = new Int16Array(PEDACO);
    this.k = 0;
  }

  process(entradas) {
    const canal = entradas[0] && entradas[0][0];
    if (!canal) return true;
    for (let i = 0; i < canal.length; i++) {
      // média das amostras que caem em cada amostra de saída (filtro simples contra serrilhado)
      this.soma += canal[i];
      this.n++;
      this.fase += 1;
      if (this.fase >= this.passo) {
        this.fase -= this.passo;
        const v = Math.max(-1, Math.min(1, this.soma / this.n));
        this.soma = 0;
        this.n = 0;
        this.buf[this.k++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (this.k === PEDACO) {
          this.port.postMessage(this.buf.buffer, [this.buf.buffer]);
          this.buf = new Int16Array(PEDACO);
          this.k = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('captura', Captura);
