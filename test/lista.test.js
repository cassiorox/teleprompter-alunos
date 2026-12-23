import test from 'node:test';
import assert from 'node:assert/strict';
import { buscar, comparar, dobrar, mover, tituloDe, trechoDe } from '../public/lista.js';

const juntar = (p) => p.map((x) => (x.achou ? `<${x.t}>` : x.t)).join('');
const aplicar = (grupo, mudancas) => {
  for (const [a, ordem] of mudancas) a.ordem = ordem;
  return [...grupo].sort(comparar).map((a) => a.id).join('');
};
const grupoDe = (ids, passo = 1) => [...ids].map((id, i) => ({ id, criado: 1_760_000_000_000 - i * passo }));

test('título e trecho', () => {
  assert.equal(tituloDe('\n\n# **Reels** 12\nCorpo'), 'Reels 12');
  assert.equal(tituloDe('  \n'), 'Sem título');
  assert.equal(trechoDe('# Título\n\nPrimeira linha\nSegunda'), 'Primeira linha Segunda');
});

test('busca ignora acento e maiúscula, no texto todo e em qualquer ordem', () => {
  const t = '# Reels sobre tráfego\n\nVocê já perdeu dinheiro com anúncio que não vende?';
  assert.equal(juntar(buscar(t, 'TRAFEGO').titulo), 'Reels sobre <tráfego>');
  const r = buscar(t, 'anuncio reels');
  assert.equal(juntar(r.titulo), '<Reels> sobre tráfego');
  assert.match(juntar(r.trecho), /<anúncio>/);
  assert.equal(buscar(t, 'anuncio imovel'), null);
  assert.equal(buscar(t, '   '), null);
  // acento digitado como duas letras (texto colado do Mac) e emoji não quebram o destaque
  assert.equal(juntar(buscar('😀 Promoc\u0327a\u0303o', 'promocao').titulo), '😀 <Promoção>');
  assert.equal(dobrar('İß😀Ç').length, 'İß😀Ç'.length);
});

test('ordem: mais novo em cima, fixados antes de todos', () => {
  const l = [{ id: 'a', criado: 1 }, { id: 'b', criado: 3 }, { id: 'c', criado: 2, fixado: true }];
  assert.equal(l.sort(comparar).map((x) => x.id).join(''), 'cba');
});

test('mover para o topo, para o fim e para o meio', () => {
  let g = grupoDe('abcd', 5000);
  assert.equal(aplicar(g, mover(g, g[2], 0)), 'cabd');
  g = grupoDe('abcd', 5000);
  assert.equal(aplicar(g, mover(g, g[0], 3)), 'bcda');
  g = grupoDe('abcd', 5000);
  const m = mover(g, g[3], 1);
  assert.equal(m.length, 1);
  assert.equal(aplicar(g, m), 'adbc');
  assert.deepEqual(mover([g[0]], g[0], 0), []);
});

test('mover muitas vezes no mesmo lugar nunca perde a ordem', () => {
  let g = grupoDe('abcdef');
  for (let i = 0; i < 300; i++) {
    const ids = g.map((a) => a.id);
    const [x] = ids.splice(5, 1);
    ids.splice(1, 0, x);
    assert.equal(aplicar(g, mover(g, g[5], 1)), ids.join(''));
    g = [...g].sort(comparar);
  }
});
