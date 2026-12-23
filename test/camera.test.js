import test from 'node:test';
import assert from 'node:assert/strict';
import { escolherTipo, nomeArquivo, relogio } from '../public/camera.js';

test('formato: MP4 quando existe, WebM só na falta dele', () => {
  assert.match(escolherTipo(() => true), /^video\/mp4;codecs=avc1/);
  assert.equal(escolherTipo((t) => t === 'video/mp4' || t === 'video/webm'), 'video/mp4');
  assert.equal(escolherTipo((t) => t === 'video/webm'), 'video/webm');
  assert.equal(escolherTipo(() => false), '');
});

test('nome do arquivo e relógio', () => {
  const q = new Date(2026, 11, 22, 9, 5, 7);
  assert.equal(nomeArquivo('Reels 3: Promoção é já!', q, 'video/mp4'), 'reels-3-promocao-e-ja-2026-12-22-090507.mp4');
  assert.equal(nomeArquivo('???', q, 'video/webm'), 'roteiro-2026-12-22-090507.webm');
  assert.equal(relogio(75_400), '1:15');
  assert.equal(relogio(-5), '0:00');
});
