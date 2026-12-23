// Lógica pura da lista de roteiros (painel lateral): título, busca e ordem. Sem DOM, para testar com node --test.

/** Primeira linha com texto, sem as marcas de título e negrito. */
export function tituloDe(texto) {
  const linha = texto.split('\n').map((s) => s.trim()).find(Boolean) || '';
  return limpar(linha) || 'Sem título';
}

/** O que vem depois do título, numa linha só: ajuda a diferenciar roteiros de nome parecido. */
export function trechoDe(texto, max = 120) {
  const linhas = texto.split('\n').map((s) => s.trim()).filter(Boolean);
  return limpar(linhas.slice(1).join(' ').slice(0, max * 2)).slice(0, max);
}

const limpar = (s) => s.replace(/^#+\s*/, '').replace(/\*\*|__|`/g, '').trim();

/**
 * Minúsculas e sem acento, mantendo o mesmo comprimento do texto (já em NFC): assim a posição achada na busca
 * serve para destacar o trecho no texto original.
 */
export function dobrar(texto) {
  return texto.replace(/[^\x00-\x7f]|[A-Z]/g, (c) => {
    const d = c.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    return d.length === 1 ? d : c;
  });
}

/**
 * Procura todas as palavras digitadas, em qualquer ordem, no texto inteiro. Devolve null se faltar alguma, ou
 * { titulo, trecho } em pedaços [{ t, achou }] prontos para desenhar.
 */
export function buscar(texto, consulta) {
  const termos = [...new Set(dobrar(consulta.normalize('NFC')).split(/\s+/).filter(Boolean))];
  if (!termos.length) return null;
  const nfc = texto.normalize('NFC');
  const dobrado = dobrar(nfc);
  if (!termos.every((t) => dobrado.includes(t))) return null;

  const titulo = tituloDe(nfc);
  const inicioTitulo = Math.max(0, nfc.indexOf(titulo));
  const corpo = inicioTitulo + titulo.length;
  // mostra o ponto do texto onde aparece um termo que o título não tem; se o título já tem todos, o começo do texto
  const noTitulo = dobrar(titulo);
  const fora = termos.find((t) => !noTitulo.includes(t));
  const onde = fora ? dobrado.indexOf(fora, corpo) : -1;
  let trecho;
  if (onde >= 0) {
    let de = Math.max(corpo, onde - 30);
    if (de > corpo) {
      const espaco = nfc.slice(de, onde).search(/\s/);
      if (espaco >= 0) de += espaco + 1;
    }
    trecho = `${de > corpo ? '… ' : ''}${nfc.slice(de, onde + 110).replace(/\s+/g, ' ').trim()}`;
  } else {
    trecho = trechoDe(nfc);
  }
  return { titulo: destacar(titulo, termos), trecho: destacar(trecho, termos) };
}

function destacar(texto, termos) {
  const d = dobrar(texto);
  const marca = new Uint8Array(texto.length);
  for (const t of termos) for (let i = d.indexOf(t); i >= 0; i = d.indexOf(t, i + t.length)) marca.fill(1, i, i + t.length);
  const partes = [];
  for (let i = 0; i < texto.length; ) {
    let j = i;
    while (j < texto.length && marca[j] === marca[i]) j++;
    partes.push({ t: texto.slice(i, j), achou: Boolean(marca[i]) });
    i = j;
  }
  return partes;
}

/** Posição na lista: maior aparece primeiro. Sem posição própria vale a data de criação (mais novo em cima). */
export const posicao = (a) => a.ordem ?? a.criado;

/** Fixados primeiro; dentro de cada grupo, pela posição. */
export const comparar = (a, b) =>
  Number(Boolean(b.fixado)) - Number(Boolean(a.fixado)) || posicao(b) - posicao(a) || (a.id < b.id ? -1 : 1);

const PASSO = 1000;

/**
 * Coloca `aba` no índice `para` do seu grupo. Devolve [[aba, ordem], ...] só com quem muda: normalmente a própria,
 * no meio das vizinhas; se não houver espaço entre elas, o grupo inteiro é renumerado.
 */
export function mover(grupo, aba, para) {
  const resto = grupo.filter((a) => a !== aba);
  const i = Math.max(0, Math.min(para, resto.length));
  const acima = resto[i - 1];
  const abaixo = resto[i];
  if (!acima && !abaixo) return [];
  if (!acima) return [[aba, posicao(abaixo) + PASSO]];
  if (!abaixo) return [[aba, posicao(acima) - PASSO]];
  const meio = (posicao(acima) + posicao(abaixo)) / 2;
  if (posicao(acima) - meio > 0.01 && meio - posicao(abaixo) > 0.01) return [[aba, meio]];
  const topo = posicao(resto[0]);
  return [...resto.slice(0, i), aba, ...resto.slice(i)].map((a, n) => [a, topo - n * PASSO]);
}
