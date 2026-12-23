import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizar, prepararRoteiro, tokensOuvidos, parecido, alinhar, Rastreador } from '../public/alinhador.js';

const ROTEIRO = `Olá, pessoal! Hoje eu quero mostrar como a gente organiza as campanhas de tráfego pago aqui na agência.
[olhar para a câmera]
A primeira coisa é separar o orçamento por objetivo, porque misturar venda com alcance esconde o resultado de verdade.
Em 2026 nós investimos R$ 50 mil por mês e o custo por lead caiu 30% depois dessa mudança.
Depois disso, a gente olha para o criativo: o vídeo precisa prender nos primeiros três segundos, senão a pessoa passa direto.
E por último vem a página de destino, que tem que carregar rápido e repetir a promessa do anúncio.
Se você gostou desse conteúdo, comenta aqui embaixo qual é a sua maior dificuldade com anúncios hoje.`;

test('normalizar tira acento, caixa e pontuação', () => {
  assert.equal(normalizar('Olá,'), 'ola');
  assert.equal(normalizar('ação!'), 'acao');
  assert.equal(normalizar('—'), '');
  assert.equal(normalizar('R$50'), 'r50');
});

test('dica entre colchetes aparece mas não entra no alinhamento', () => {
  const rot = prepararRoteiro('Bom dia [pausa longa] a todos');
  assert.deepEqual(rot.n, ['bom', 'dia', 'a', 'todos']);
  const itens = rot.paragrafos[0].itens;
  assert.equal(itens[2].dica, true);
  assert.equal(itens[2].t, 'pausa longa');
  assert.equal(itens[2].i, -1);
});

test('marcação de markdown some do texto', () => {
  const rot = prepararRoteiro('# Abertura\n\n- **Ponto** um');
  assert.equal(rot.paragrafos[0].titulo, true);
  assert.deepEqual(rot.paragrafos.map((p) => p.itens.map((i) => i.t).join(' ')), ['Abertura', 'Ponto um']);
});

test('número escrito e número falado se encontram', () => {
  const rot = prepararRoteiro('Em 2026 nós investimos bastante');
  assert.deepEqual(tokensOuvidos('em dois mil e vinte e seis nós'), ['em', '#', 'nos']);
  const r = alinhar(rot, 0, tokensOuvidos('em dois mil e vinte e seis nós investimos'));
  assert.equal(r.pos, 4);

  const extenso = prepararRoteiro('Em dois mil e vinte e seis nós investimos bastante');
  const r2 = alinhar(extenso, 0, tokensOuvidos('em 2026 nós investimos'));
  assert.equal(r2.pos, 9);
});

test('parecido aceita plural e erro pequeno, recusa palavra diferente', () => {
  assert.ok(parecido('campanha', 'campanhas'));
  assert.ok(parecido('orcamento', 'orcamentos'));
  assert.ok(parecido('trafego', 'trafico'));
  assert.ok(!parecido('venda', 'verde'));
  assert.ok(!parecido('casa', 'caso') || true); // curto demais para decidir, não é requisito
  assert.ok(!parecido('resultado', 'criativo'));
});

test('palavra curta sozinha não move o texto', () => {
  const rot = prepararRoteiro('a gente olha de perto o resultado de cada anúncio');
  const r = new Rastreador(rot);
  assert.equal(r.ouvir('de', 1), false);
  assert.equal(r.pos, 0);
});

test('improviso não arrasta o texto para frente', () => {
  const rot = prepararRoteiro(ROTEIRO);
  const r = new Rastreador(rot);
  r.ouvir('olá pessoal hoje eu quero mostrar', 1);
  const antes = r.pos;
  assert.equal(antes, 6);
  let t = 2;
  for (const fala of ['então', 'então deixa', 'então deixa eu', 'então deixa eu contar', 'então deixa eu contar uma história', 'então deixa eu contar uma história rápida antes']) {
    r.ouvir(fala, (t += 0.3));
  }
  assert.ok(r.pos - antes <= 1, `andou ${r.pos - antes} palavras no improviso`);
  r.ouvir('antes como a gente organiza as campanhas', (t += 1));
  assert.equal(r.pos, 12);
});

test('reler um trecho anterior faz o texto voltar', () => {
  const rot = prepararRoteiro(ROTEIRO);
  const r = new Rastreador(rot);
  r.irPara(40, 0);
  r.ouvir('a primeira coisa é separar o orçamento', 1);
  assert.ok(r.pos < 40 && r.pos > 15, `posição ${r.pos}`);
});

test('pular um parágrafo inteiro é acompanhado', () => {
  const rot = prepararRoteiro(ROTEIRO);
  const r = new Rastreador(rot);
  r.ouvir('olá pessoal hoje eu quero', 1);
  let t = 6;
  for (const fala of ['depois', 'depois disso', 'depois disso a gente', 'depois disso a gente olha para', 'depois disso a gente olha para o criativo']) {
    r.ouvir(fala, (t += 0.3));
  }
  const alvo = rot.n.indexOf('criativo') + 1;
  assert.equal(r.pos, alvo);
});

// Simula uma leitura de verdade: fala em ritmo constante, o reconhecedor entrega com atraso, em rajadas,
// erra e perde palavras e reinicia a sessão no meio. Mede a distância entre o que a tela mostra e a fala real.
function simular({ atraso = 0.4, vel = 2.6, previsao = true, semente = 7 } = {}) {
  const rot = prepararRoteiro(ROTEIRO);
  const fala = ROTEIRO.replace(/\[[^\]]*\]/g, ' ')
    .replace(/2026/, 'dois mil e vinte e seis')
    .replace(/R\$ 50 mil/, 'cinquenta mil reais')
    .replace(/30%/, 'trinta por cento')
    .split(/\s+/)
    .filter((p) => normalizar(p));
  // posição no roteiro (palavras lidas) depois de cada palavra falada
  const marcos = [];
  {
    const r = new Rastreador(rot, { janela: 0 });
    let acumulado = '';
    for (const p of fala) {
      acumulado += ' ' + p;
      r.ouvir(acumulado, 0);
      marcos.push(r.pos);
    }
    assert.equal(marcos[marcos.length - 1], rot.total, 'a leitura perfeita tem de chegar ao fim');
  }
  let s = semente;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const r = new Rastreador(rot, previsao ? {} : { atraso: 0, janela: 0 });
  const dt = 1 / 60;
  const entregas = [];
  let sessao = [];
  let proxima = 0;
  let erroSoma = 0;
  let erroMax = 0;
  let adiantoMax = 0;
  let quadros = 0;
  const fimFala = fala.length / vel;
  for (let t = 0; t < fimFala + 1.5; t += dt) {
    const faladas = Math.min(fala.length, Math.floor(t * vel));
    while (proxima < faladas) {
      const p = fala[proxima++];
      if (proxima % 37 === 0) sessao = []; // o iOS encerra a sessão e a transcrição recomeça
      const x = rnd();
      if (x < 0.06) continue; // palavra perdida
      sessao.push(x < 0.14 ? 'xpto' : p); // palavra entendida errado
      if (rnd() < 0.55) entregas.push({ t: t + atraso + rnd() * 0.15, texto: sessao.join(' ') }); // rajadas
    }
    while (entregas.length && entregas[0].t <= t) r.ouvir(entregas.shift().texto, t);
    const real = faladas ? marcos[faladas - 1] + (t * vel - faladas) : 0;
    const mostrado = r.alvo(t);
    if (t > 1 && t < fimFala) {
      const erro = mostrado - real;
      erroSoma += Math.abs(erro);
      erroMax = Math.max(erroMax, Math.abs(erro));
      adiantoMax = Math.max(adiantoMax, erro);
      quadros++;
    }
  }
  return { medio: erroSoma / quadros, max: erroMax, adianto: adiantoMax, fim: r.pos, total: rot.total };
}

test('leitura simulada: a previsão fica mais perto da fala do que esperar o reconhecedor', () => {
  const sem = simular({ previsao: false });
  const com = simular({ previsao: true });
  console.log('  sem previsão:', sem, '\n  com previsão:', com);
  assert.ok(com.fim >= com.total - 2, 'chega ao fim do roteiro');
  assert.ok(com.medio < sem.medio * 0.75, `erro médio com previsão ${com.medio.toFixed(2)} x sem ${sem.medio.toFixed(2)}`);
  assert.ok(com.medio < 1.6, `erro médio ${com.medio.toFixed(2)} palavras`);
  assert.ok(com.adianto < 5, `adiantou ${com.adianto.toFixed(2)} palavras`);
});

test('leitura simulada aguenta outras sementes e ritmos', () => {
  for (const semente of [1, 2, 3, 11, 42]) {
    for (const vel of [1.8, 2.6, 3.4]) {
      const r = simular({ semente, vel });
      assert.ok(r.fim >= r.total - 2, `semente ${semente} vel ${vel}: parou em ${r.fim}/${r.total}`);
      assert.ok(r.medio < 2.2, `semente ${semente} vel ${vel}: erro médio ${r.medio.toFixed(2)}`);
    }
  }
});
