// Ouvido na nuvem: microfone -> PCM 16 kHz (captura.js) -> WebSocket direto para o serviço de transcrição.
// AssemblyAI (Universal-Streaming Multilingual) ou Deepgram (Nova-3), conforme a chave cadastrada no servidor.
// O servidor só entrega um token curto para abrir a conexão; o áudio não passa por ele.
// Devolve o mesmo formato do reconhecimento do navegador: o texto ouvido até aqui (basta o trecho final).

const IDIOMAS = { 'pt-BR': 'pt-BR', 'en-US': 'en-US', 'es-ES': 'es' };

/*
 * Cada serviço: como montar o endereço, como ler a mensagem e como encerrar.
 * AssemblyAI: o modelo multilíngue manda a frase em andamento palavra por palavra (várias vezes por segundo);
 * o Universal-3.5 Pro acerta um pouco mais, mas só atualiza a cada ~1,2 s, curto demais para rolar o texto
 * (medido em 19/11/2026). Cobrança por tempo de conexão aberta, por isso ela fecha na pausa.
 */
export const SERVICOS = {
  assemblyai: {
    abrir(token, idioma, chaves) {
      const q = new URLSearchParams({ sample_rate: '16000', encoding: 'pcm_s16le', speech_model: 'universal-streaming-multilingual', token });
      if (chaves.length) q.set('keyterms_prompt', JSON.stringify(chaves));
      return new WebSocket(`wss://streaming.assemblyai.com/v3/ws?${q}`);
    },
    ler(msg) {
      if (msg.type !== 'Turn') return null;
      const texto = (msg.words || []).map((w) => w.text).join(' ').trim() || String(msg.transcript || '').trim();
      return { texto, final: Boolean(msg.end_of_turn) };
    },
    fim: { type: 'Terminate' },
  },
  deepgram: {
    abrir(token, idioma, chaves) {
      const q = new URLSearchParams({
        model: 'nova-3',
        language: IDIOMAS[idioma] || idioma,
        encoding: 'linear16',
        sample_rate: '16000',
        channels: '1',
        interim_results: 'true',
        endpointing: '300',
      });
      for (const c of chaves) q.append('keyterm', c);
      return new WebSocket(`wss://api.deepgram.com/v1/listen?${q}`, ['bearer', token]);
    },
    ler(msg) {
      if (msg.type !== 'Results') return null;
      return { texto: (msg.channel?.alternatives?.[0]?.transcript || '').trim(), final: Boolean(msg.is_final) };
    },
    fim: { type: 'CloseStream' },
  },
};
const FILA_MAX = 75; // pedaços de 40 ms guardados enquanto a conexão abre ou reconecta (3 s)

let contexto = null;
let moduloCarregado = null;

export const nuvemDisponivel = () =>
  Boolean(window.AudioContext || window.webkitAudioContext) && Boolean(navigator.mediaDevices?.getUserMedia) && 'AudioWorkletNode' in window;

/**
 * Palavras do roteiro que valem dica para o reconhecedor: nomes próprios (maiúscula no meio da frase) e palavras
 * longas. Ajuda a Deepgram a acertar justamente o que o alinhamento mais usa para se achar.
 */
export function palavrasChave(texto, max = 60) {
  const vistas = new Set();
  const lista = [];
  const limpo = String(texto).replace(/\[[^\]]*\]/g, ' ');
  for (const frase of limpo.split(/[.!?\n:;]+/)) {
    const palavras = frase.split(/\s+/).map((p) => p.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean);
    palavras.forEach((p, i) => {
      const propria = i > 0 && /^\p{Lu}/u.test(p) && p.length >= 3;
      const longa = p.length >= 9;
      if (!propria && !longa) return;
      const chave = p.toLowerCase();
      if (vistas.has(chave)) return;
      vistas.add(chave);
      lista.push(p);
    });
  }
  return lista.slice(0, max);
}

/** Liga o contexto de áudio dentro do toque, para quando a leitura só começa depois da contagem regressiva. */
export function prepararAudio() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!contexto || contexto.state === 'closed') contexto = new Ctx();
  contexto.resume().catch(() => {});
}

/** fluxo: captura já aberta (modo câmera). Sem ela, abre o microfone e o fecha no parar(). */
export function criarOuvidoNuvem({ idioma = 'pt-BR', chaves = [], fluxo = null, aoOuvir, aoEstado, aoErro }) {
  let ativo = false;
  let ws = null;
  let microfone = null;
  let fonte = null;
  let no = null;
  let mudo = null;
  let fila = [];
  let finais = '';
  let parcial = '';
  let falhas = 0;
  let usarChaves = chaves.length > 0;
  let espera = 0;
  let servico = null;

  function emitir() {
    const texto = `${finais} ${parcial}`.trim();
    if (texto) aoOuvir(texto);
  }

  function enviar(pedaco) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(pedaco);
    } else {
      fila.push(pedaco);
      if (fila.length > FILA_MAX) fila.shift();
    }
  }

  async function pedirToken() {
    const res = await fetch('/api/voz/token', { method: 'POST', headers: { 'X-TP': '1' }, credentials: 'same-origin' });
    if (res.status === 503) throw Object.assign(new Error('sem-chave'), { codigo: 'sem-chave' });
    if (res.status === 401) throw Object.assign(new Error('sem-sessao'), { codigo: 'sem-sessao' });
    if (!res.ok) throw Object.assign(new Error('token'), { codigo: 'token' });
    return res.json(); // { token, provedor }
  }

  async function conectar() {
    clearTimeout(espera);
    if (!ativo) return;
    let resposta;
    try {
      resposta = await pedirToken();
    } catch (e) {
      if (e.codigo === 'sem-chave' || e.codigo === 'sem-sessao') return falhar(e.codigo);
      return reconectar();
    }
    if (!ativo) return;
    servico = SERVICOS[resposta.provedor];
    if (!servico) return falhar('conexao');
    let abriu = false;
    const s = servico.abrir(resposta.token, idioma, usarChaves ? chaves : []);
    ws = s;
    s.onopen = () => {
      if (ws !== s) return;
      abriu = true;
      falhas = 0;
      aoEstado('Ouvindo', 'ouvindo');
      for (const p of fila) s.send(p);
      fila = [];
    };
    s.onmessage = (ev) => {
      if (ws !== s || typeof ev.data !== 'string') return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      const r = servico.ler(msg);
      if (!r) return;
      if (r.final) {
        if (r.texto) finais = `${finais} ${r.texto}`.slice(-400);
        parcial = '';
      } else {
        parcial = r.texto;
      }
      emitir();
    };
    s.onclose = () => {
      if (ws !== s) return;
      ws = null;
      if (!ativo) return;
      // se a conexão nem abriu com as palavras-chave, tenta de novo sem elas (idioma sem suporte, lista recusada)
      if (!abriu && usarChaves) usarChaves = false;
      reconectar();
    };
  }

  function reconectar() {
    if (!ativo) return;
    falhas++;
    if (falhas > 5) return falhar('conexao');
    aoEstado('Reconectando', 'ouvindo');
    espera = setTimeout(conectar, falhas > 2 ? 1500 : 250);
  }

  function falhar(codigo) {
    const estava = ativo;
    parar();
    if (estava) aoErro(codigo);
  }

  async function ligarMicrofone() {
    if (!moduloCarregado) moduloCarregado = contexto.audioWorklet.addModule('captura.js');
    const [stream] = await Promise.all([
      fluxo ||
        navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        }),
      moduloCarregado,
    ]);
    if (!ativo) {
      if (!fluxo) stream.getTracks().forEach((t) => t.stop());
      return;
    }
    microfone = stream;
    fonte = contexto.createMediaStreamSource(stream);
    no = new AudioWorkletNode(contexto, 'captura');
    no.port.onmessage = (ev) => enviar(ev.data);
    // o Safari só processa o worklet se ele chegar até a saída; vai mudo
    mudo = contexto.createGain();
    mudo.gain.value = 0;
    fonte.connect(no).connect(mudo).connect(contexto.destination);
  }

  function parar() {
    ativo = false;
    clearTimeout(espera);
    const s = ws;
    ws = null;
    if (s) {
      try {
        if (s.readyState === WebSocket.OPEN && servico) s.send(JSON.stringify(servico.fim));
        s.close();
      } catch {
        /* já fechada */
      }
    }
    if (no) no.port.onmessage = null;
    for (const n of [fonte, no, mudo]) {
      try {
        n?.disconnect();
      } catch {
        /* já desligado */
      }
    }
    fonte = no = mudo = null;
    if (!fluxo) microfone?.getTracks().forEach((t) => t.stop());
    microfone = null;
    fila = [];
  }

  return {
    /** Chamar dentro do toque: o iOS só libera o áudio a partir de um gesto. */
    iniciar() {
      if (ativo) return;
      ativo = true;
      falhas = 0;
      finais = '';
      parcial = '';
      prepararAudio();
      aoEstado('Conectando', 'ouvindo');
      ligarMicrofone().catch((e) => falhar(e?.name === 'NotAllowedError' ? 'microfone' : 'sem-microfone'));
      conectar();
    },
    parar,
  };
}
