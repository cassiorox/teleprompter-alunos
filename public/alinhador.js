// Lógica pura do teleprompter: normalização, alinhamento da fala com o roteiro e previsão de posição.
// Sem DOM, para rodar igual no navegador e nos testes (node --test).

const NUMEROS = new Set(
  ('zero um uma dois duas tres quatro cinco seis sete oito nove dez onze doze treze catorze quatorze quinze ' +
    'dezesseis dezessete dezoito dezenove vinte trinta quarenta cinquenta sessenta setenta oitenta noventa cem cento ' +
    'duzentos duzentas trezentos trezentas quatrocentos quinhentos seiscentos setecentos oitocentos novecentos ' +
    'mil milhao milhoes bilhao bilhoes').split(' '),
);

/** Minúsculas, sem acento e sem pontuação: "Olá," vira "ola". */
export function normalizar(palavra) {
  return palavra
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

const ehNumero = (n) => NUMEROS.has(n) || /\d/.test(n);

/**
 * Número vira "#" dos dois lados, porque o reconhecedor ora devolve "2026", ora "dois mil e vinte e seis".
 * Só a primeira palavra de uma sequência numérica conta; as demais ficam "livres" (podem ser puladas sem custo).
 */
export function marcarNumeros(norms) {
  const n = norms.slice();
  const livre = new Array(n.length).fill(false);
  let emSerie = false;
  for (let i = 0; i < n.length; i++) {
    if (!ehNumero(n[i])) {
      emSerie = false;
      continue;
    }
    if (emSerie) {
      livre[i] = true;
      n[i] = '';
    } else if (i >= 2 && n[i - 1] === 'e' && (n[i - 2] === '#' || livre[i - 2])) {
      livre[i] = livre[i - 1] = true;
      n[i] = n[i - 1] = '';
    } else {
      n[i] = '#';
    }
    emSerie = true;
  }
  return { n, livre };
}

/**
 * Quebra o roteiro em parágrafos e palavras. Texto entre [colchetes] é dica: aparece, mas a voz não acompanha.
 * Devolve os itens para desenhar (com o índice da palavra, ou -1) e as palavras normalizadas para alinhar.
 */
export function prepararRoteiro(texto) {
  const paragrafos = [];
  const norms = [];
  for (const bruta of String(texto).replace(/\r/g, '').split('\n')) {
    let linha = bruta.trim();
    if (!linha) continue;
    let titulo = false;
    const m = linha.match(/^#{1,6}\s+(.*)$/);
    if (m) {
      titulo = true;
      linha = m[1];
    }
    linha = linha.replace(/\*\*|__|`/g, '').replace(/^[-*]\s+/, '');
    const itens = [];
    for (const parte of linha.split(/(\[[^\]]*\])/)) {
      if (!parte) continue;
      if (parte.startsWith('[') && parte.endsWith(']')) {
        const dica = parte.slice(1, -1).trim();
        if (dica) itens.push({ t: dica, i: -1, dica: true });
        continue;
      }
      for (const pedaco of parte.split(/\s+/)) {
        if (!pedaco) continue;
        const n = normalizar(pedaco);
        if (n) {
          itens.push({ t: pedaco, i: norms.length });
          norms.push(n);
        } else {
          itens.push({ t: pedaco, i: -1 });
        }
      }
    }
    if (itens.length) paragrafos.push({ titulo, itens });
  }
  const { n, livre } = marcarNumeros(norms);
  return { paragrafos, n, livre, total: n.length };
}

/** As últimas palavras ouvidas, já normalizadas e com as sequências numéricas reduzidas a um "#". */
export function tokensOuvidos(texto, quantas = 6) {
  const brutas = String(texto).split(/\s+/).map(normalizar).filter(Boolean).slice(-(quantas + 8));
  const { n, livre } = marcarNumeros(brutas);
  return n.filter((_, i) => !livre[i]).slice(-quantas);
}

function distancia(a, b, limite) {
  let ant = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let menor = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(ant[j] + 1, cur[j - 1] + 1, ant[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < menor) menor = cur[j];
    }
    if (menor > limite) return menor;
    ant = cur;
  }
  return ant[b.length];
}

/** Plural, conjugação e erro pequeno do reconhecedor contam como a mesma palavra. */
export function parecido(a, b) {
  if (a.length < 4 || b.length < 4) return false;
  const m = Math.min(a.length, b.length);
  let k = 0;
  while (k < m && a[k] === b[k]) k++;
  if (k >= 4 && k >= m - 2) return true;
  if (Math.abs(a.length - b.length) > 2) return false;
  const limite = m >= 7 ? 2 : 1;
  return distancia(a, b, limite) <= limite;
}

// Palavra curta ("de", "a", "que") vale pouco: sozinha não pode mover o texto.
function peso(ouvida, roteiro) {
  if (!ouvida || !roteiro) return 0;
  if (ouvida === roteiro) return roteiro === '#' ? 2 : roteiro.length <= 2 ? 1 : roteiro.length === 3 ? 2 : 3;
  return parecido(ouvida, roteiro) ? 2 : 0;
}

// Quanto mais longe o salto, mais palavras seguidas precisam casar.
function minimo(d) {
  if (d < -2) return 11;
  if (d <= 0) return 1;
  if (d === 1) return 2;
  if (d <= 3) return 3;
  if (d <= 7) return 5;
  if (d <= 25) return 8;
  return 11;
}

/**
 * Alinha o fim do que foi ouvido com uma janela do roteiro em volta da posição atual (alinhamento local,
 * tolera palavra errada, pulada ou a mais). Devolve a nova posição (quantidade de palavras já lidas) ou null.
 */
export function alinhar(rot, pos, ouvidas, perdido = false) {
  const H = ouvidas.length;
  if (!H) return null;
  const ini = Math.max(0, pos - (perdido ? 80 : 30));
  const fim = Math.min(rot.total, pos + (perdido ? 250 : 40));
  const W = fim - ini;
  if (W <= 0) return null;
  let ant = new Float32Array(W + 1);
  let cur = new Float32Array(W + 1);
  let melhor = null;
  for (let i = 1; i <= H; i++) {
    const o = ouvidas[i - 1];
    cur[0] = 0;
    for (let j = 1; j <= W; j++) {
      const k = ini + j - 1;
      const p = peso(o, rot.n[k]);
      const diag = ant[j - 1] + (p || -2);
      cur[j] = Math.max(0, diag, ant[j] - 1, cur[j - 1] - (rot.livre[k] ? 0 : 1));
      if (i === H && p) {
        let novo = k + 1;
        while (novo < rot.total && rot.livre[novo]) novo++;
        const d = novo - pos;
        if (diag >= minimo(d)) {
          const q = diag - 0.12 * Math.abs(d) - (d < 0 ? 2 : 0);
          if (!melhor || q > melhor.q) melhor = { pos: novo, pontos: diag, q };
        }
      }
    }
    [ant, cur] = [cur, ant];
  }
  return melhor;
}

const limitar = (v, a, b) => Math.max(a, Math.min(b, v));

/**
 * Guarda a posição confirmada pela voz e prevê onde a pessoa está agora. O reconhecedor entrega cada palavra
 * com algum atraso; esperar por ele é o que deixa a rolagem "atrás" da fala. Enquanto a leitura flui, o alvo
 * anda sozinho no ritmo medido e cada palavra reconhecida só corrige o rumo.
 */
export class Rastreador {
  constructor(rot, { atraso = 0.35, janela = 0.9, vel = 2.4 } = {}) {
    this.rot = rot;
    this.atraso = atraso; // segundos entre falar e o reconhecedor entregar
    this.janela = janela; // por quanto tempo seguir andando sem nova confirmação
    this.vel = vel; // palavras por segundo
    this.irPara(0, null);
  }

  irPara(i, agora) {
    this.pos = limitar(Math.round(i), 0, this.rot.total);
    this.piso = this.pos;
    this.evs = [];
    this.tAvanco = null;
    this.tSinc = agora;
    this.ultima = '';
  }

  /** Recebe o texto reconhecido até aqui (basta o trecho final). Devolve true se a posição mudou. */
  ouvir(texto, agora) {
    const ouvidas = tokensOuvidos(texto);
    const chave = ouvidas.join(' ');
    if (!chave || chave === this.ultima) return false;
    this.ultima = chave;
    if (this.tSinc == null) this.tSinc = agora;
    const r = alinhar(this.rot, this.pos, ouvidas, agora - this.tSinc > 4);
    if (!r) return false;
    this.tSinc = agora;
    if (r.pos > this.pos) {
      this.avancar(r.pos, agora);
      return true;
    }
    if (r.pos < this.pos - 2) {
      this.irPara(r.pos, agora);
      return true;
    }
    return false;
  }

  avancar(novo, agora) {
    const evs = this.evs;
    const ultimo = evs[evs.length - 1];
    if ((ultimo && agora - ultimo.t > 1.5) || novo - this.pos > 8) evs.length = 0;
    evs.push({ t: agora, p: novo });
    while (evs.length > 2 && agora - evs[0].t > 5) evs.shift();
    const dt = agora - evs[0].t;
    if (evs.length >= 3 && dt > 0.8) {
      const medida = limitar((novo - evs[0].p) / dt, 1, 5);
      this.vel = limitar(0.7 * this.vel + 0.3 * medida, 1, 5);
    }
    this.pos = novo;
    this.tAvanco = agora;
  }

  /** Posição a mostrar agora, em palavras (fracionária). Nunca recua sozinha. */
  alvo(agora) {
    let a = this.pos;
    // só prevê quando há leitura fluindo: duas confirmações seguidas, a última há pouco
    if (this.tAvanco != null && this.janela > 0 && this.evs.length >= 2) {
      const desde = Math.min(agora - this.tAvanco, this.janela);
      a += Math.min(this.vel * (this.atraso + desde), 4);
    }
    a = Math.min(a, this.rot.total);
    if (a > this.piso) this.piso = a;
    return this.piso;
  }

  get fim() {
    return this.pos >= this.rot.total;
  }
}
