// Câmera e gravação. Não mexe na tela: quem desenha é o app.js.
// Uma captura só (imagem + som) serve à prévia, ao vídeo e ao reconhecimento de voz: no iPhone, abrir o microfone
// pela segunda vez silencia a primeira captura (WebKit 179363) e o vídeo sairia mudo.

const TIPOS = [
  'video/mp4;codecs=avc1.640028,mp4a.40.2', // H.264 + AAC: o que Instagram, WhatsApp e editores aceitam sem converter
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4',
  'video/webm;codecs=h264,opus',
  'video/webm',
];

export const escolherTipo = (aceita) => TIPOS.find((t) => aceita(t)) || '';

export const cameraDisponivel = () => Boolean(navigator.mediaDevices?.getUserMedia) && 'MediaRecorder' in window;

/** 75_400 ms -> "1:15" */
export function relogio(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Nome do arquivo a partir do título: sem acento nem símbolo, com data e hora para uma tomada não cobrir a outra. */
export function nomeArquivo(titulo, quando, tipo) {
  const base = titulo
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 50)
    .replace(/^-+|-+$/g, '');
  const d = (n) => String(n).padStart(2, '0');
  const data = `${quando.getFullYear()}-${d(quando.getMonth() + 1)}-${d(quando.getDate())}-${d(quando.getHours())}${d(quando.getMinutes())}${d(quando.getSeconds())}`;
  return `${base || 'roteiro'}-${data}.${tipo.startsWith('video/webm') ? 'webm' : 'mp4'}`;
}

/** aoPerder: a captura caiu sozinha (ligação, outro app tomou a câmera). */
export function criarCamera({ aoPerder }) {
  let fluxo = null;
  let gravador = null;
  let pedido = 0;

  function fechar() {
    pedido++;
    const f = fluxo;
    fluxo = null;
    f?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
  }

  return {
    get fluxo() {
      return fluxo;
    },
    get gravando() {
      return Boolean(gravador);
    },
    /** Devolve o fluxo, ou null se a câmera foi fechada (ou trocada) enquanto a permissão era pedida. */
    async abrir(lado) {
      fechar(); // no iPhone só uma câmera funciona por vez: solta a atual antes de pedir a outra
      const meu = pedido;
      const f = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: lado }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
        audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true },
      });
      if (meu !== pedido) {
        f.getTracks().forEach((t) => t.stop());
        return null;
      }
      fluxo = f;
      for (const t of f.getTracks()) {
        t.onended = () => {
          if (fluxo === f) aoPerder();
        };
      }
      return f;
    },
    fechar,
    /** Começa a gravar. `fim` resolve com o vídeo, tanto no parar() quanto se o navegador encerrar sozinho. */
    gravar() {
      const tipo = escolherTipo((t) => MediaRecorder.isTypeSupported(t));
      const g = new MediaRecorder(fluxo, { ...(tipo ? { mimeType: tipo } : {}), videoBitsPerSecond: 8_000_000, audioBitsPerSecond: 160_000 });
      const pedacos = [];
      const inicio = performance.now();
      const fim = new Promise((resolver) => {
        g.ondataavailable = (e) => {
          if (e.data.size) pedacos.push(e.data);
        };
        g.onstop = () => {
          if (gravador === g) gravador = null;
          // sem os codecs no tipo: é como a folha de compartilhar do celular reconhece o arquivo
          const limpo = (g.mimeType || tipo || 'video/mp4').split(';')[0];
          resolver({ video: new Blob(pedacos, { type: limpo }), duracao: performance.now() - inicio });
        };
      });
      g.start();
      gravador = g;
      return fim;
    },
    parar() {
      if (gravador && gravador.state !== 'inactive') gravador.stop();
    },
  };
}
