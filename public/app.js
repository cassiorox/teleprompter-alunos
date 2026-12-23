import { prepararRoteiro, Rastreador } from './alinhador.js';
import { buscar, comparar, mover, posicao, tituloDe, trechoDe } from './lista.js';
import { cameraDisponivel, criarCamera, nomeArquivo, relogio } from './camera.js';
import { criarOuvidoNuvem, nuvemDisponivel, palavrasChave, prepararAudio } from './nuvem.js';

const $ = (s) => document.querySelector(s);
const agoraS = () => performance.now() / 1000;

const guarda = {
  ler(chave, padrao) {
    try {
      const v = localStorage.getItem(chave);
      return v ? JSON.parse(v) : padrao;
    } catch {
      return padrao;
    }
  },
  gravar(chave, valor) {
    try {
      localStorage.setItem(chave, JSON.stringify(valor));
    } catch {
      /* modo privado ou armazenamento cheio: segue sem salvar */
    }
  },
};

const Reconhecimento = window.SpeechRecognition || window.webkitSpeechRecognition;
const MODO_TESTE = new URLSearchParams(location.search).has('teste'); // não liga o microfone; fala entra por __tp.ouvir

const PADRAO = { fonte: 34, fonteCam: 26, ladoCam: 'user', margem: 6, linha: 30, espelho: false, espelhoV: false, giro: 0, modo: 'voz', ppm: 140, resposta: 'normal', idioma: 'pt-BR', ouvido: false, motor: 'nuvem' };
const NUVEM = nuvemDisponivel();
// atraso: tempo que o reconhecedor leva para entregar a palavra; janela: quanto seguir andando sem confirmação;
// tau: suavização do movimento (menor = mais seco)
const RESPOSTAS = {
  calma: { atraso: 0, janela: 0, tau: 0.2 },
  normal: { atraso: 0.35, janela: 0.9, tau: 0.15 },
  adiantada: { atraso: 0.55, janela: 1.2, tau: 0.11 },
};

const GIROS = [0, 90, 180, 270];
const ajustes = { ...PADRAO, ...guarda.ler('tp.ajustes', {}) };
if (!GIROS.includes(ajustes.giro)) ajustes.giro = 0;
if (!Reconhecimento && !NUVEM && !MODO_TESTE) ajustes.modo = 'fixo';
// motor da voz: 'nuvem' (AssemblyAI ou Deepgram, streaming) ou 'navegador' (ditado do aparelho)
const motorAtual = () => (ajustes.motor === 'nuvem' && NUVEM) || !Reconhecimento ? 'nuvem' : 'navegador';

/* ------------------------------------------------------------------ editor */

const el = {
  editor: $('#tela-editor'),
  texto: $('#texto'),
  contagem: $('#contagem'),
  lista: $('#lista'),
  roteiros: $('#roteiros'),
  busca: $('#busca'),
  total: $('#total'),
  excluir: $('#btn-excluir'),
  sinc: $('#sinc'),
  prompter: $('#tela-prompter'),
  palco: $('#palco'),
  rolo: $('#rolo'),
  aviso: $('#aviso'),
  avisoTexto: $('#aviso-texto'),
  ponto: $('#ponto'),
  estado: $('#estado'),
  ouvido: $('#ouvido'),
  pausa: $('#btn-pausa'),
  painel: $('#painel'),
};

// Abas de texto. A cópia local (localStorage) faz a tela abrir na hora e segura o que foi escrito sem internet;
// o servidor é o que os outros aparelhos enxergam. Conflito entre aparelhos: vale a última gravação.
// Cada aba: { id, texto, criado, atualizado (carimbo do servidor; 0 = nunca enviada), sujo (tem mudança não enviada),
// ordem (posição na lista; null = pela data), fixado, arranjoSujo (ordem ou fixado ainda não enviados) }
let abas = guarda.ler('tp.abas', []);
// esquema 2 (22/12/2026) trouxe ordem e fixado: relê tudo uma vez, porque a versão antiga descartava esses campos
let cursor = guarda.ler('tp.esquema', 1) >= 2 ? guarda.ler('tp.cursor', 0) : 0;
let aApagar = guarda.ler('tp.apagar', []);
let atualId = guarda.ler('tp.atual', null);
let mutacoes = 0; // conta envios; serve para descartar uma leitura do servidor que cruzou com um envio
let emVoo = 0;
let puxando = false;
let conectado = true;
let tPersistir = 0;
let saindo = false;
const envios = new Map(); // id -> timer do envio agendado
const enviando = new Set(); // ids com envio em andamento
const arrumando = new Set(); // ids com envio de ordem/fixado em andamento
const recusadas = new Set(); // ids que o servidor recusou (texto grande demais)

const abaAtual = () => abas.find((a) => a.id === atualId) || null;
const novoId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);
const contar = (t) => prepararRoteiro(t).total;

function persistir() {
  clearTimeout(tPersistir);
  if (saindo) return; // depois de "Sair" nada volta a ser gravado neste aparelho
  guarda.gravar('tp.abas', abas);
  guarda.gravar('tp.cursor', cursor);
  guarda.gravar('tp.esquema', 2);
  guarda.gravar('tp.apagar', aApagar);
  guarda.gravar('tp.atual', atualId);
}

function tempoDe(n) {
  const min = n / 150;
  return min < 1 ? `${Math.max(5, Math.round((min * 60) / 5) * 5)} s` : `${Math.round(min)} min`;
}

function resumo(texto) {
  const n = contar(texto);
  if (!n) return '0 palavras';
  return `${n} ${n === 1 ? 'palavra' : 'palavras'} · cerca de ${tempoDe(n)} de leitura`;
}

function pintarSinc() {
  const pendente = aApagar.length > 0 || abas.some((a) => (a.sujo && (a.atualizado || a.texto.trim())) || (a.arranjoSujo && a.atualizado));
  let texto = 'Salvo';
  if (abas.some((a) => recusadas.has(a.id))) texto = 'Um roteiro é grande demais para sincronizar';
  else if (!conectado) texto = pendente ? 'Sem conexão. Salvo só neste aparelho' : 'Sem conexão';
  else if (pendente) texto = 'Salvando…';
  el.sinc.textContent = texto;
  el.sinc.classList.toggle('fora', texto !== 'Salvo' && texto !== 'Salvando…');
}

async function api(metodo, caminho, corpo) {
  const res = await fetch(caminho, {
    method: metodo,
    headers: { 'X-TP': '1', ...(corpo ? { 'Content-Type': 'application/json' } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (res.status === 401) {
    persistir(); // o que não subiu fica guardado aqui e sobe depois do login
    location.replace('/login');
    throw new Error('sem-sessao');
  }
  return res;
}

function agendar(aba, ms = 700) {
  clearTimeout(envios.get(aba.id));
  envios.set(aba.id, setTimeout(() => enviar(aba), ms));
}

async function enviar(aba) {
  clearTimeout(envios.get(aba.id));
  envios.delete(aba.id);
  if (!aba.sujo || enviando.has(aba.id) || !abas.includes(aba)) return;
  if (!aba.atualizado && !aba.texto.trim()) return; // aba vazia que nunca subiu fica só neste aparelho
  const texto = aba.texto;
  enviando.add(aba.id);
  mutacoes++;
  emVoo++;
  try {
    const res = await api('PUT', `/api/abas/${aba.id}`, { texto, criado: aba.criado });
    conectado = true;
    if (res.status === 410) {
      // foi excluída em outro aparelho
      abas = abas.filter((a) => a !== aba);
      if (atualId === aba.id) atualId = abas[0]?.id ?? null;
      mostrarAtual();
    } else if (res.ok) {
      aba.atualizado = (await res.json()).atualizado;
      if (aba.texto === texto) aba.sujo = false;
    } else if (res.status === 400 || res.status === 413 || res.status === 409) {
      recusadas.add(aba.id);
    }
  } catch (e) {
    if (e.message !== 'sem-sessao') conectado = false;
  } finally {
    enviando.delete(aba.id);
    emVoo--;
  }
  persistir();
  pintarSinc();
  if (aba.sujo && conectado && abas.includes(aba) && !recusadas.has(aba.id)) agendar(aba, 300);
  if (aba.arranjoSujo) enviarArranjo(aba);
}

/** Ordem e fixado sobem à parte do texto. Roteiro que ainda não está no servidor espera o texto subir primeiro. */
async function enviarArranjo(aba) {
  if (!aba.arranjoSujo || !aba.atualizado || arrumando.has(aba.id) || !abas.includes(aba)) return;
  const ordem = aba.ordem ?? null;
  const fixado = Boolean(aba.fixado);
  arrumando.add(aba.id);
  mutacoes++;
  emVoo++;
  let respondeu = false;
  try {
    const res = await api('PATCH', `/api/abas/${aba.id}`, { ordem, fixado });
    conectado = true;
    // 404: excluído em outro aparelho, some na próxima leitura. Erro do servidor (5xx) tenta de novo depois
    respondeu = res.status < 500;
    if (respondeu && (aba.ordem ?? null) === ordem && Boolean(aba.fixado) === fixado) aba.arranjoSujo = false;
  } catch (e) {
    if (e.message !== 'sem-sessao') conectado = false;
  } finally {
    arrumando.delete(aba.id);
    emVoo--;
  }
  persistir();
  pintarSinc();
  if (respondeu && aba.arranjoSujo) enviarArranjo(aba); // mudou de novo enquanto subia
}

async function apagarPendentes() {
  for (const id of [...aApagar]) {
    if (enviando.has(id)) continue; // espera o envio terminar, senão a aba poderia voltar depois de apagada
    mutacoes++;
    emVoo++;
    try {
      const res = await api('DELETE', `/api/abas/${id}`);
      conectado = true;
      if (res.ok) aApagar = aApagar.filter((x) => x !== id);
    } catch (e) {
      if (e.message !== 'sem-sessao') conectado = false;
      break;
    } finally {
      emVoo--;
    }
  }
  persistir();
  pintarSinc();
}

async function puxar() {
  if (puxando || emVoo > 0) return;
  puxando = true;
  const m = mutacoes;
  try {
    const res = await api('GET', `/api/abas?desde=${cursor}`);
    conectado = true;
    if (!res.ok) return;
    const r = await res.json();
    if (m !== mutacoes || emVoo > 0) return; // algo foi enviado no meio: esta leitura pode estar velha
    let mudou = false;
    for (const s of r.abas) {
      if (aApagar.includes(s.id)) continue;
      const local = abas.find((a) => a.id === s.id);
      if (!local) {
        abas.push({ id: s.id, texto: s.texto, criado: s.criado, atualizado: s.atualizado, sujo: false, ordem: s.ordem ?? null, fixado: Boolean(s.fixado) });
        mudou = true;
        continue;
      }
      if (!local.sujo && s.atualizado > local.atualizado) {
        if (local.texto !== s.texto) mudou = true;
        local.texto = s.texto;
        local.atualizado = s.atualizado;
      }
      const ordem = s.ordem ?? null;
      const fixado = Boolean(s.fixado);
      if (!local.arranjoSujo && ((local.ordem ?? null) !== ordem || Boolean(local.fixado) !== fixado)) {
        local.ordem = ordem;
        local.fixado = fixado;
        mudou = true;
      }
    }
    // aba que já esteve no servidor e sumiu de lá foi excluída em outro aparelho
    const vivas = new Set(r.ids);
    const antes = abas.length;
    abas = abas.filter((a) => !a.atualizado || vivas.has(a.id));
    if (abas.length !== antes) mudou = true;
    cursor = r.cursor;
    if (mudou) {
      abas.sort(comparar);
      if (!abaAtual()) atualId = abas[0]?.id ?? null;
      persistir();
      mostrarAtual();
    } else {
      guarda.gravar('tp.cursor', cursor);
      guarda.gravar('tp.esquema', 2);
    }
  } catch (e) {
    if (e.message !== 'sem-sessao') conectado = false;
  } finally {
    puxando = false;
    pintarSinc();
  }
}

async function sincronizar() {
  if (aberto || document.visibilityState !== 'visible') return;
  await apagarPendentes();
  for (const a of [...abas]) if (a.sujo && !envios.has(a.id) && !recusadas.has(a.id)) await enviar(a);
  for (const a of [...abas]) if (a.arranjoSujo) await enviarArranjo(a);
  await puxar();
}

/* ---- painel lateral: busca, fixados e ordem ---- */

const ICONES = {
  alca: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9h14M5 15h14"/></svg>',
  fixar: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3.5h6l-.8 6.2 3.3 3.3v1.8h-11V13l3.3-3.3z"/><path d="M12 14.8v6"/></svg>',
};
const largo = matchMedia('(min-width: 900px)');
const palavrasDe = new Map(); // id -> { texto, n }: contar de novo só quem mudou
let arrastandoLinha = null;

function previaDe(aba) {
  let c = palavrasDe.get(aba.id);
  if (c?.texto !== aba.texto) palavrasDe.set(aba.id, (c = { texto: aba.texto, n: contar(aba.texto) }));
  if (!c.n) return 'Vazio';
  const trecho = trechoDe(aba.texto);
  return trecho ? `${tempoDe(c.n)} · ${trecho}` : tempoDe(c.n);
}

function criar(tag, classe, texto) {
  const e = document.createElement(tag);
  if (classe) e.className = classe;
  if (texto) e.textContent = texto;
  return e;
}

function pintarPedacos(onde, partes) {
  onde.replaceChildren(...partes.map((p) => (p.achou ? criar('mark', '', p.t) : document.createTextNode(p.t))));
}

function linhaDe(aba, achado) {
  const nome = tituloDe(aba.texto);
  const item = criar('li', aba.id === atualId ? 'roteiro atual' : 'roteiro');
  item.dataset.id = aba.id;

  const abrir = criar('button', 'abrir');
  abrir.type = 'button';
  if (aba.id === atualId) abrir.setAttribute('aria-current', 'true');
  const titulo = criar('span', 'nome', nome);
  const previa = criar('span', 'previa', achado ? '' : previaDe(aba));
  if (achado) {
    pintarPedacos(titulo, achado.titulo);
    pintarPedacos(previa, achado.trecho);
  }
  abrir.append(titulo, previa);
  abrir.addEventListener('click', () => {
    atualId = aba.id;
    guarda.gravar('tp.atual', atualId);
    mostrarAtual();
    abrirLista(false);
  });

  const fixar = criar('button', 'fixar');
  fixar.type = 'button';
  fixar.innerHTML = ICONES.fixar;
  fixar.title = aba.fixado ? 'Desafixar' : 'Fixar para gravar primeiro';
  fixar.setAttribute('aria-pressed', String(Boolean(aba.fixado)));
  fixar.setAttribute('aria-label', `Fixar ${nome}`);
  fixar.addEventListener('click', () => alternarFixado(aba));

  // na busca a lista está incompleta: arrastar ali daria uma posição enganosa
  if (!achado) {
    const alca = criar('button', 'alca');
    alca.type = 'button';
    alca.innerHTML = ICONES.alca;
    alca.title = 'Arraste para mudar a ordem';
    alca.setAttribute('aria-label', `Mudar a ordem de ${nome}: arraste ou use as setas para cima e para baixo`);
    alca.addEventListener('pointerdown', (e) => pegarLinha(e, item, aba));
    alca.addEventListener('keydown', (e) => {
      const passo = { ArrowUp: -1, ArrowDown: 1 }[e.key];
      if (!passo) return;
      e.preventDefault();
      const i = grupoDe(aba).indexOf(aba);
      if (grupoDe(aba)[i + passo]) moverPara(aba, i + passo);
    });
    item.append(alca);
  }
  item.append(abrir, fixar);
  return item;
}

function desenharLista() {
  if (arrastandoLinha) return; // a sincronização não redesenha no meio do arrasto; soltar redesenha
  const consulta = el.busca.value.trim();
  const foco = document.activeElement?.closest?.('#roteiros .roteiro');
  const focoClasse = foco && document.activeElement.className;
  const rolagem = el.roteiros.scrollTop;
  const partes = [];
  const secao = (nome, linhas) => {
    if (!linhas.length) return;
    const ul = criar('ul');
    ul.append(...linhas);
    if (nome) partes.push(criar('h2', '', nome));
    partes.push(ul);
  };

  if (consulta) {
    const linhas = [];
    for (const a of abas) {
      const achado = buscar(a.texto, consulta);
      if (achado) linhas.push(linhaDe(a, achado));
    }
    const n = linhas.length;
    const aviso = n ? `${n} ${n === 1 ? 'roteiro encontrado' : 'roteiros encontrados'}` : 'Nenhum roteiro com essas palavras.';
    $('#lista-aviso').textContent = aviso;
    if (n) secao(aviso, linhas);
    else partes.push(criar('p', 'vazio', aviso));
  } else {
    $('#lista-aviso').textContent = '';
    const fixados = abas.filter((a) => a.fixado);
    const outros = abas.filter((a) => !a.fixado);
    secao('Gravar primeiro', fixados.map((a) => linhaDe(a)));
    secao(fixados.length ? 'Outros roteiros' : '', outros.map((a) => linhaDe(a)));
    if (!abas.length) partes.push(criar('p', 'vazio', 'Nenhum roteiro ainda. Escreva ou cole um texto para começar.'));
  }
  el.roteiros.classList.toggle('busca-ativa', Boolean(consulta));
  el.roteiros.replaceChildren(...partes);
  el.roteiros.scrollTop = rolagem;
  el.total.textContent = abas.length || '';
  if (foco) linhaNaTela(foco.dataset.id)?.querySelector(`.${focoClasse}`)?.focus({ preventScroll: true });
}

const linhaNaTela = (id) => el.roteiros.querySelector(`.roteiro[data-id="${CSS.escape(id)}"]`);
const grupoDe = (aba) => abas.filter((a) => Boolean(a.fixado) === Boolean(aba.fixado));

function arranjoMudou(mudadas) {
  for (const a of mudadas) a.arranjoSujo = true;
  abas.sort(comparar);
  persistir();
  desenharLista();
  pintarSinc();
  for (const a of mudadas) enviarArranjo(a);
}

function moverPara(aba, indice) {
  const mudancas = mover(grupoDe(aba), aba, indice);
  for (const [a, ordem] of mudancas) a.ordem = ordem;
  arranjoMudou(mudancas.map(([a]) => a));
  linhaNaTela(aba.id)?.scrollIntoView({ block: 'nearest' });
}

/** Fixar põe no fim da fila de gravação; desafixar devolve o roteiro ao lugar da data em que foi criado. */
function alternarFixado(aba) {
  const fila = abas.filter((a) => a.fixado && a !== aba);
  aba.fixado = !aba.fixado;
  aba.ordem = aba.fixado && fila.length ? posicao(fila[fila.length - 1]) - 1000 : null;
  arranjoMudou([aba]);
}

/**
 * Arrastar pela alça. A linha arrastada nunca sai do lugar no DOM (no toque isso cortaria o gesto): quem muda de
 * lado são as vizinhas, e ela só acompanha o dedo com transform.
 */
function pegarLinha(e, item, aba) {
  if (e.button || arrastandoLinha) return;
  e.preventDefault();
  const ul = item.parentElement;
  const alca = e.currentTarget;
  const pega = e.clientY - item.getBoundingClientRect().top;
  let y = e.clientY;
  let desloc = 0;
  let laco = 0;
  arrastandoLinha = aba.id;
  item.classList.add('arrastando');
  alca.setPointerCapture(e.pointerId);

  const seguir = () => {
    const caixa = el.roteiros.getBoundingClientRect();
    const borda = 48;
    if (y < caixa.top + borda) el.roteiros.scrollTop -= Math.min(14, (caixa.top + borda - y) / 4);
    else if (y > caixa.bottom - borda) el.roteiros.scrollTop += Math.min(14, (y - caixa.bottom + borda) / 4);
    let topo = item.getBoundingClientRect().top - desloc;
    const altura = item.offsetHeight;
    for (;;) {
      const antes = item.previousElementSibling;
      const depois = item.nextElementSibling;
      const quer = y - pega;
      if (antes && quer < topo - antes.offsetHeight / 2) {
        topo -= antes.offsetHeight;
        item.after(antes);
      } else if (depois && quer + altura > topo + altura + depois.offsetHeight / 2) {
        topo += depois.offsetHeight;
        item.before(depois);
      } else break;
    }
    const lista = ul.getBoundingClientRect();
    desloc = Math.max(lista.top, Math.min(y - pega, lista.bottom - altura)) - topo;
    item.style.transform = `translateY(${desloc}px)`;
    laco = requestAnimationFrame(seguir);
  };
  const andar = (ev) => {
    if (ev.pointerId === e.pointerId) y = ev.clientY;
  };
  const soltar = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    cancelAnimationFrame(laco);
    alca.removeEventListener('pointermove', andar);
    for (const t of ['pointerup', 'pointercancel']) alca.removeEventListener(t, soltar);
    arrastandoLinha = null;
    const indice = [...ul.children].indexOf(item);
    // a aba pode ter sido excluída em outro aparelho durante o arrasto
    if (ev.type === 'pointerup' && abas.includes(aba) && grupoDe(aba).indexOf(aba) !== indice) moverPara(aba, indice);
    else desenharLista();
  };
  alca.addEventListener('pointermove', andar);
  for (const t of ['pointerup', 'pointercancel']) alca.addEventListener(t, soltar);
  laco = requestAnimationFrame(seguir);
}

/** Gaveta do celular. No computador a lista está sempre à vista e isto não faz nada. */
function abrirLista(abrir) {
  const estava = el.lista.classList.contains('aberta');
  const aberta = abrir && !largo.matches;
  el.lista.classList.toggle('aberta', aberta);
  $('#fundo-lista').hidden = !aberta;
  $('#editor').inert = aberta;
  $('#btn-lista').setAttribute('aria-expanded', String(aberta));
  if (aberta) {
    linhaNaTela(atualId ?? '')?.scrollIntoView({ block: 'nearest' });
    $('#btn-fechar-lista').focus({ preventScroll: true });
  } else if (estava && !largo.matches) {
    $('#btn-lista').focus({ preventScroll: true });
  }
}

$('#btn-lista').addEventListener('click', () => abrirLista(true));
$('#btn-fechar-lista').addEventListener('click', () => abrirLista(false));
$('#fundo-lista').addEventListener('click', () => abrirLista(false));
largo.addEventListener('change', () => abrirLista(false));
el.busca.addEventListener('input', () => {
  desenharLista();
  el.roteiros.scrollTop = 0;
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || aberto) return;
  if (el.busca.value && document.activeElement === el.busca) {
    e.preventDefault();
    el.busca.value = '';
    desenharLista();
  } else abrirLista(false);
});
$('#btn-novo').addEventListener('click', () => {
  novaAba('');
  abrirLista(false);
  el.texto.focus();
});

let tExcluir = 0;
function desarmarExcluir() {
  clearTimeout(tExcluir);
  el.excluir.classList.remove('certeza');
  el.excluir.textContent = 'Excluir';
}
el.excluir.addEventListener('click', () => {
  const aba = abaAtual();
  if (!aba) return;
  // com texto pede um segundo toque: excluir aqui apaga em todos os aparelhos
  if (aba.texto.trim() && !el.excluir.classList.contains('certeza')) {
    el.excluir.classList.add('certeza');
    el.excluir.textContent = 'Excluir mesmo?';
    tExcluir = setTimeout(desarmarExcluir, 3000);
    return;
  }
  fecharAba(aba);
});

let mostradaId = null;
function mostrarAtual() {
  const texto = abaAtual()?.texto ?? '';
  if (mostradaId !== atualId) {
    mostradaId = atualId;
    desarmarExcluir();
  }
  el.excluir.hidden = !abaAtual();
  if (el.texto.value !== texto) {
    const comFoco = document.activeElement === el.texto;
    const pos = Math.min(el.texto.selectionStart ?? 0, texto.length);
    el.texto.value = texto;
    if (comFoco) el.texto.setSelectionRange(pos, pos);
  }
  el.contagem.textContent = resumo(texto);
  desenharLista();
}

function novaAba(texto) {
  el.busca.value = '';
  const vazia = abaAtual();
  if (vazia && !vazia.texto.trim() && !texto) {
    desenharLista();
    return vazia;
  }
  const aba = { id: novoId(), texto, criado: Date.now(), atualizado: 0, sujo: Boolean(texto) };
  abas.push(aba);
  abas.sort(comparar);
  atualId = aba.id;
  persistir();
  mostrarAtual();
  if (texto) agendar(aba, 0);
  pintarSinc();
  return aba;
}

function fecharAba(aba) {
  clearTimeout(envios.get(aba.id));
  envios.delete(aba.id);
  const i = abas.indexOf(aba);
  abas = abas.filter((a) => a !== aba);
  if (aba.atualizado || enviando.has(aba.id)) aApagar.push(aba.id);
  if (atualId === aba.id) atualId = (abas[i] || abas[i - 1])?.id ?? null;
  persistir();
  mostrarAtual();
  pintarSinc();
  apagarPendentes();
}

el.texto.addEventListener('input', () => {
  let aba = abaAtual();
  if (!aba) {
    if (!el.texto.value) return;
    aba = { id: novoId(), texto: '', criado: Date.now(), atualizado: 0, sujo: false };
    abas.push(aba);
    abas.sort(comparar);
    atualId = aba.id;
    el.excluir.hidden = false;
    desenharLista();
  }
  aba.texto = el.texto.value;
  aba.sujo = true;
  recusadas.delete(aba.id);
  el.contagem.textContent = resumo(aba.texto);
  const linha = el.busca.value.trim() ? null : linhaNaTela(aba.id);
  if (linha) {
    linha.querySelector('.nome').textContent = tituloDe(aba.texto);
    linha.querySelector('.previa').textContent = previaDe(aba);
  }
  clearTimeout(tPersistir);
  tPersistir = setTimeout(persistir, 250);
  agendar(aba);
  pintarSinc();
});

$('#btn-colar').addEventListener('click', async () => {
  try {
    const colado = await navigator.clipboard.readText();
    if (!colado.trim()) return;
    const atual = abaAtual();
    if (atual && !atual.texto.trim()) {
      atual.texto = colado;
      atual.sujo = true;
      persistir();
      mostrarAtual();
      agendar(atual, 0);
      pintarSinc();
    } else {
      novaAba(colado);
    }
  } catch {
    el.texto.focus(); // sem permissão para ler a área de transferência: a pessoa cola pelo teclado
  }
});

$('#btn-comecar').addEventListener('click', () => {
  if (!el.texto.value.trim()) {
    el.texto.focus();
    return;
  }
  persistir();
  const aba = abaAtual();
  if (aba?.sujo) enviar(aba);
  abrirPrompter();
});

$('#btn-camera').hidden = !cameraDisponivel();
$('#btn-camera').addEventListener('click', () => {
  if (!el.texto.value.trim()) {
    el.texto.focus();
    return;
  }
  persistir();
  const aba = abaAtual();
  if (aba?.sujo) enviar(aba);
  abrirPrompter(true);
});

$('#btn-sair').addEventListener('click', async () => {
  saindo = true;
  clearTimeout(tPersistir);
  try {
    await fetch('/sair', { method: 'POST', headers: { 'X-TP': '1' }, credentials: 'same-origin' });
  } catch {
    /* sem rede: ainda assim limpa este aparelho */
  }
  for (const chave of ['tp.abas', 'tp.cursor', 'tp.apagar', 'tp.atual', 'tp.esquema']) {
    try {
      localStorage.removeItem(chave);
    } catch {
      /* armazenamento indisponível */
    }
  }
  location.replace('/login');
});

/* ------------------------------------------------------------- teleprompter */

let rot = null;
let rast = null;
let spans = [];
let ys = new Float32Array(1);
let meia = 0;
let linhaY = 0;
let yAtual = 0;
let posMostrada = 0;
let marcado = 0;
let rodando = false;
let aberto = false;
let quadro = 0;
let tAnterior = 0;
let tFala = -10;
let posFixa = 0;
let arrasto = null;
let trava = null;
let pontoClasse = '';
let comCamera = false; // tela aberta para gravar com a câmera
let forcarFixo = false; // no modo câmera, sem o serviço de voz a rolagem segue em velocidade fixa
const modoAtual = () => (forcarFixo ? 'fixo' : ajustes.modo);
// giro e espelho são do vidro de teleprompter: com a câmera a tela fica sempre na posição do aparelho
const giroAtual = () => (comCamera ? 0 : ajustes.giro);

function montar() {
  el.rolo.textContent = '';
  spans = [];
  for (const p of rot.paragrafos) {
    const par = document.createElement('p');
    if (p.titulo) par.className = 'titulo';
    for (const item of p.itens) {
      const s = document.createElement('span');
      s.textContent = item.t;
      if (item.dica) s.className = 'dica';
      else if (item.i >= 0) {
        s.className = 'w';
        s.dataset.i = item.i;
        spans[item.i] = s;
      }
      par.append(s, ' ');
    }
    el.rolo.append(par);
  }
  marcado = 0;
}

// Altura de cada palavra no rolo. Dentro da linha o valor cresce palavra a palavra, então o texto sobe de forma
// contínua enquanto a linha é lida, em vez de dar um tranco a cada quebra de linha.
function medir() {
  const n = spans.length;
  ys = new Float32Array(n + 1);
  const linhas = [];
  let topoAnterior = null;
  for (let i = 0; i < n; i++) {
    const topo = spans[i].offsetTop;
    if (topo !== topoAnterior) {
      linhas.push({ topo, altura: spans[i].offsetHeight, ids: [] });
      topoAnterior = topo;
    }
    linhas[linhas.length - 1].ids.push(i);
  }
  linhas.forEach((l, k) => {
    const proximo = k + 1 < linhas.length ? linhas[k + 1].topo : l.topo + l.altura * 1.1;
    // de -meia linha (começo) a +meia linha (fim): a linha em leitura passa centrada pela marca
    l.ids.forEach((i, j) => {
      ys[i] = l.topo + (j / l.ids.length - 0.5) * (proximo - l.topo);
    });
    if (k === linhas.length - 1) ys[n] = l.topo + 0.5 * (proximo - l.topo);
  });
  meia = linhas.length ? linhas[0].altura / 2 : 0;
  linhaY = (el.palco.clientHeight * ajustes.linha) / 100;
}

function yDe(p) {
  const n = spans.length;
  if (!n) return 0;
  const c = Math.max(0, Math.min(p, n));
  const i = Math.floor(c);
  return i >= n ? ys[n] : ys[i] + (c - i) * (ys[i + 1] - ys[i]);
}

function palavraEm(y) {
  let a = 0;
  let b = spans.length;
  while (a < b) {
    const m = (a + b) >> 1;
    if (ys[m] < y) a = m + 1;
    else b = m;
  }
  return a;
}

function marcar(ate) {
  const alvo = Math.max(0, Math.min(ate, spans.length));
  for (; marcado < alvo; marcado++) spans[marcado].classList.add('lida');
  for (; marcado > alvo; marcado--) spans[marcado - 1].classList.remove('lida');
}

function pintarPonto(classe) {
  if (classe === pontoClasse) return;
  pontoClasse = classe;
  el.ponto.className = `ponto ${classe}`;
}

function laco(ts) {
  const agora = ts / 1000;
  const dt = Math.min(0.1, Math.max(0, agora - tAnterior));
  tAnterior = agora;
  if (!arrasto || !arrasto.moveu) {
    if (modoAtual() === 'fixo') {
      if (rodando) posFixa = Math.min(rot.total, posFixa + (dt * ajustes.ppm) / 60);
      posMostrada = posFixa;
    } else {
      posMostrada = rast.alvo(agora);
    }
    const tau = modoAtual() === 'fixo' ? 0.08 : RESPOSTAS[ajustes.resposta].tau;
    yAtual += (yDe(posMostrada) - yAtual) * (1 - Math.exp(-dt / tau));
    // a rolagem segue a previsão; o esmaecido segue só o que a voz confirmou, para não "ler" palavra antes da hora
    marcar(modoAtual() === 'fixo' ? Math.floor(posMostrada) : rast.pos);
    if (rodando && posMostrada >= rot.total) terminar();
  }
  el.rolo.style.transform = `translate3d(0,${(linhaY - meia - yAtual).toFixed(2)}px,0)`;
  if (rodando && modoAtual() === 'voz') pintarPonto(agora - tFala < 0.35 ? 'falando' : 'ouvindo');
  quadro = requestAnimationFrame(laco);
}

function irPara(i) {
  rast.irPara(i, agoraS());
  posFixa = rast.pos;
}

function remedir() {
  if (!aberto) return;
  medir();
  yAtual = yDe(posMostrada);
}

function aplicarAjustes() {
  const raiz = document.documentElement.style;
  const fonte = comCamera ? ajustes.fonteCam : ajustes.fonte;
  raiz.setProperty('--fonte', `${fonte}px`);
  $('#a-fonte').value = fonte;
  raiz.setProperty('--margem', `${ajustes.margem}vw`);
  raiz.setProperty('--linha', `${ajustes.linha}%`);
  el.prompter.classList.toggle('espelho', ajustes.espelho && !comCamera);
  el.prompter.classList.toggle('espelho-v', ajustes.espelhoV && !comCamera);
  for (const g of GIROS) el.prompter.classList.toggle(`giro-${g}`, giroAtual() === g && g !== 0);
  $('#a-giro').value = String(ajustes.giro);
  el.ouvido.hidden = !ajustes.ouvido;
  if (rast) Object.assign(rast, { atraso: RESPOSTAS[ajustes.resposta].atraso, janela: RESPOSTAS[ajustes.resposta].janela });
  const voz = modoAtual() === 'voz';
  $('#campo-resposta').hidden = !voz;
  $('#campo-idioma').hidden = !voz;
  $('#campo-motor').hidden = !voz;
  $('#campo-chave').hidden = !voz || motorAtual() !== 'nuvem';
  $('#campo-ppm').hidden = voz;
  $('#v-fonte').textContent = `${fonte} px`;
  $('#v-linha').textContent = `${ajustes.linha}% da tela`;
  $('#v-margem').textContent = `${ajustes.margem}%`;
  $('#v-ppm').textContent = `${ajustes.ppm} palavras por minuto`;
}

function estado(texto, classe = '') {
  el.estado.textContent = texto;
  pintarPonto(classe);
}

function avisar(texto) {
  el.avisoTexto.textContent = texto;
  el.aviso.hidden = !texto;
}

async function manterTela(ligar) {
  try {
    if (ligar && 'wakeLock' in navigator) {
      if (!trava) {
        trava = await navigator.wakeLock.request('screen');
        trava.addEventListener('release', () => (trava = null));
      }
    } else if (!ligar && trava && !comCamera) {
      await trava.release();
      trava = null;
    }
  } catch {
    /* sem wake lock a tela pode apagar; não impede o uso */
  }
}

/* ----------------------------------------------------------- reconhecimento */

const ERROS = {
  'not-allowed': 'O microfone está bloqueado para este site. Libere o microfone nos ajustes do navegador e toque em Continuar.',
  'service-not-allowed':
    'O reconhecimento de voz não está disponível aqui. No iPhone, ative o Ditado (Ajustes > Geral > Teclado) e abra esta página pelo Safari.',
  'audio-capture': 'Não encontrei um microfone neste aparelho.',
  'language-not-supported': 'Este idioma não é reconhecido neste aparelho. Escolha outro em Ajustes.',
};

const voz = (() => {
  let rec = null;
  let ativo = false;
  let falhas = 0;
  let espera = 0;

  function abrir() {
    clearTimeout(espera);
    if (!ativo) return;
    const r = new Reconhecimento();
    rec = r;
    r.lang = ajustes.idioma;
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    r.onstart = () => {
      if (rec === r && ativo) estado('Ouvindo', 'ouvindo');
    };
    r.onresult = (ev) => {
      falhas = 0;
      // só o fim da transcrição interessa; numa sessão longa a lista de resultados cresce sem parar
      let texto = '';
      for (let i = ev.results.length - 1; i >= 0 && texto.length < 160; i--) texto = `${ev.results[i][0].transcript} ${texto}`;
      receberFala(texto);
    };
    r.onerror = (ev) => {
      if (ERROS[ev.error]) {
        ativo = false;
        pausar();
        estado('Sem microfone', 'erro');
        avisar(ERROS[ev.error]);
      }
    };
    r.onend = () => {
      if (rec !== r) return;
      rec = null;
      if (!ativo) return;
      // o navegador encerra a sessão sozinho (silêncio, limite de tempo); reabre na hora
      falhas++;
      if (falhas > 2) estado('Reconectando', 'ouvindo');
      espera = setTimeout(abrir, falhas > 4 ? 800 : 40);
    };
    try {
      r.start();
    } catch {
      rec = null;
      espera = setTimeout(abrir, 300);
    }
  }

  return {
    iniciar() {
      if (ativo) return;
      ativo = true;
      falhas = 0;
      abrir();
    },
    parar() {
      ativo = false;
      clearTimeout(espera);
      const r = rec;
      rec = null;
      if (r) {
        try {
          r.abort();
        } catch {
          /* já encerrado */
        }
      }
    },
  };
})();

const AVISOS_NUVEM = {
  'sem-chave': 'A transcrição na nuvem ainda não tem chave cadastrada. Usando o reconhecimento do aparelho; cadastre a chave em Ajustes.',
  conexao: 'Não consegui falar com o serviço de voz (internet?). Usando o reconhecimento do aparelho por enquanto.',
};

let nuvem = null;
let chavesRoteiro = [];
let motorSessao = null; // motor em uso nesta leitura (pode cair para o navegador se a nuvem falhar)

function ouvirNuvem() {
  nuvem = criarOuvidoNuvem({
    idioma: ajustes.idioma,
    chaves: chavesRoteiro,
    fluxo: comCamera ? camera.fluxo : null,
    aoOuvir: receberFala,
    aoEstado: (texto, classe) => {
      if (rodando) estado(texto, classe);
    },
    aoErro: (codigo) => {
      nuvem = null;
      if (!rodando) return;
      if (comCamera) return cairParaFixo();
      if (codigo === 'microfone' || codigo === 'sem-microfone') {
        pausar();
        estado('Sem microfone', 'erro');
        avisar(ERROS[codigo === 'microfone' ? 'not-allowed' : 'audio-capture']);
        return;
      }
      if (codigo === 'sem-sessao') {
        pausar();
        avisar('A sessão expirou. Volte e entre de novo.');
        return;
      }
      if (Reconhecimento) {
        motorSessao = 'navegador';
        avisar(AVISOS_NUVEM[codigo] || AVISOS_NUVEM.conexao);
        voz.iniciar();
      } else {
        pausar();
        avisar(AVISOS_NUVEM[codigo] || AVISOS_NUVEM.conexao);
      }
    },
  });
  nuvem.iniciar();
}

function ligarOuvido() {
  if (MODO_TESTE) return;
  if (comCamera) {
    // o ditado do aparelho disputaria o microfone com a gravação: aqui é nuvem ou velocidade fixa
    if (NUVEM) ouvirNuvem();
    else cairParaFixo();
    return;
  }
  motorSessao = motorSessao || motorAtual();
  if (motorSessao === 'nuvem') ouvirNuvem();
  else voz.iniciar();
}

function cairParaFixo() {
  posFixa = posMostrada;
  forcarFixo = true;
  desligarOuvido();
  aplicarAjustes();
  avisar('Sem o serviço de voz agora: o texto segue em velocidade fixa (dá para mudar em Ajustes).');
}

function desligarOuvido() {
  voz.parar();
  const n = nuvem;
  nuvem = null;
  n?.parar();
}

function receberFala(texto) {
  if (!aberto || !rodando || modoAtual() !== 'voz') return;
  const agora = agoraS();
  tFala = agora;
  rast.ouvir(texto, agora);
  if (ajustes.ouvido) el.ouvido.textContent = texto.trim().split(/\s+/).slice(-8).join(' ');
}

/* ------------------------------------------------------------------ controle */

function continuar() {
  if (!aberto || rodando) return;
  if (posMostrada >= rot.total) irPara(0);
  rodando = true;
  avisar('');
  el.prompter.classList.add('rodando');
  el.pausa.textContent = 'Pausar';
  manterTela(true);
  if (modoAtual() === 'voz') {
    estado('Ouvindo', 'ouvindo');
    ligarOuvido();
  } else {
    estado('Rolando em velocidade fixa');
  }
}

function pausar() {
  if (!rodando) return;
  rodando = false;
  desligarOuvido();
  el.prompter.classList.remove('rodando');
  el.pausa.textContent = 'Continuar';
  estado('Pausado');
  manterTela(false);
}

function terminar() {
  pausar();
  estado('Fim do roteiro');
  if (camera.gravando) camEstado('Fim do roteiro. Toque para parar', 'gravando');
}

function abrirPrompter(gravar = false) {
  comCamera = gravar;
  forcarFixo = false;
  el.prompter.classList.toggle('camera', gravar);
  rot = prepararRoteiro(el.texto.value);
  rast = new Rastreador(rot, RESPOSTAS[ajustes.resposta]);
  chavesRoteiro = palavrasChave(el.texto.value);
  motorSessao = null;
  posFixa = 0;
  posMostrada = 0;
  aberto = true;
  el.editor.hidden = true;
  el.prompter.hidden = false;
  el.painel.hidden = true;
  el.ouvido.textContent = '';
  aplicarAjustes();
  montar();
  medir();
  yAtual = yDe(0);
  tAnterior = agoraS();
  cancelAnimationFrame(quadro);
  quadro = requestAnimationFrame(laco);
  avisar('');
  if (gravar) {
    manterTela(true);
    abrirCamera();
    return;
  }
  continuar(); // dentro do toque em "Começar a ler": o iOS só libera o microfone a partir de um gesto
}

function fecharPrompter() {
  pausar();
  aberto = false;
  if (comCamera) {
    comCamera = false;
    forcarFixo = false;
    camera.fechar();
    $('#previa').srcObject = null;
    el.prompter.classList.remove('camera');
    manterTela(false);
  }
  cancelAnimationFrame(quadro);
  avisar('');
  el.prompter.hidden = true;
  el.editor.hidden = false;
  sincronizar();
}

el.pausa.addEventListener('click', () => (rodando ? pausar() : continuar()));
$('#btn-voltar').addEventListener('click', fecharPrompter);
$('#btn-inicio').addEventListener('click', () => irPara(0));
$('#btn-ajustes').addEventListener('click', () => (el.painel.hidden = !el.painel.hidden));
// Girar: passa pelas posições na ordem em que o celular gira na mão (retrato, deitado, de cabeça para baixo, deitado)
$('#btn-girar').addEventListener('click', () => {
  ajustes.giro = GIROS[(GIROS.indexOf(ajustes.giro) + 1) % GIROS.length];
  guarda.gravar('tp.ajustes', ajustes);
  aplicarAjustes();
});
$('#btn-fechar').addEventListener('click', () => (el.painel.hidden = true));
$('#aviso-fixo').addEventListener('click', () => {
  ajustes.modo = 'fixo';
  $('#a-modo').value = 'fixo';
  guarda.gravar('tp.ajustes', ajustes);
  aplicarAjustes();
  posFixa = posMostrada;
  avisar('');
  continuar();
});

// Posição do dedo no eixo em que o texto corre: com a tela girada pelo app (ou espelhada em cima e embaixo),
// "para baixo no texto" deixa de ser "para baixo na tela física".
function eixoTexto(e) {
  const v = { 0: e.clientY, 90: -e.clientX, 180: -e.clientY, 270: e.clientX }[giroAtual()];
  return ajustes.espelhoV && !comCamera ? -v : v;
}

// Toque numa palavra leva a leitura para ela; arrastar move o texto e a leitura retoma de onde ele parar.
el.palco.addEventListener('pointerdown', (e) => {
  if (!e.isPrimary) return;
  arrasto = { id: e.pointerId, y: eixoTexto(e), y0: yAtual, moveu: false, alvo: e.target };
  try {
    el.palco.setPointerCapture(e.pointerId);
  } catch {
    /* ponteiro que o navegador não deixa capturar: o arrasto segue funcionando dentro do palco */
  }
});
el.palco.addEventListener('pointermove', (e) => {
  if (!arrasto || e.pointerId !== arrasto.id) return;
  const dy = eixoTexto(e) - arrasto.y;
  if (!arrasto.moveu && Math.abs(dy) < 8) return;
  arrasto.moveu = true;
  yAtual = Math.max(ys[0], Math.min(ys[spans.length], arrasto.y0 - dy));
});
function soltar(e) {
  if (!arrasto || e.pointerId !== arrasto.id) return;
  const a = arrasto;
  arrasto = null;
  if (e.type === 'pointercancel') return;
  if (a.moveu) irPara(palavraEm(yAtual));
  else if (a.alvo instanceof HTMLElement && a.alvo.dataset.i != null) irPara(Number(a.alvo.dataset.i));
}
el.palco.addEventListener('pointerup', soltar);
el.palco.addEventListener('pointercancel', soltar);

document.addEventListener('keydown', (e) => {
  if (!aberto || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLButtonElement) return;
  if (comCamera && !$('#revisao').hidden) return;
  if (e.key === ' ' && comCamera) {
    e.preventDefault();
    botaoGravar();
  } else if (e.key === ' ') {
    e.preventDefault();
    rodando ? pausar() : continuar();
  } else if (e.key === 'Escape') {
    if (ocupada()) return;
    el.painel.hidden ? fecharPrompter() : (el.painel.hidden = true);
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
    irPara(rast.pos + (e.key === 'ArrowDown' ? 12 : 4));
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
    irPara(rast.pos - (e.key === 'ArrowUp' ? 12 : 4));
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    if (comCamera) sairDaTela();
    pausar();
    persistir();
  } else {
    if (comCamera) voltarParaTela();
    sincronizar();
  }
});
new ResizeObserver(remedir).observe(el.palco);

/* --------------------------------------------------------- gravar com a câmera */

const camera = criarCamera({ aoPerder: perdeuCamera });
const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let contando = 0; // timer da contagem regressiva
let tRelogio = 0;
let inicioTomada = 0; // palavra em que a tomada começou: "Gravar de novo" volta para ela
let tomada = null; // { arquivo, url, salva }

const ERROS_CAMERA = {
  NotAllowedError: 'A câmera ou o microfone estão bloqueados para este site. Libere os dois nos ajustes do navegador, volte e tente de novo.',
  NotFoundError: 'Não encontrei câmera e microfone neste aparelho.',
  NotReadableError: 'Outro aplicativo está usando a câmera ou o microfone. Feche-o, volte e tente de novo.',
};

const ocupada = () => Boolean(contando) || camera.gravando;

function camEstado(texto, classe = '') {
  $('#cam-estado').textContent = texto;
  $('#cam-ponto').className = `ponto ${classe === 'gravando' ? 'erro' : classe}`;
}

function pintarCamera() {
  el.prompter.classList.toggle('ocupada', ocupada());
  const b = $('#cam-gravar');
  b.setAttribute('aria-label', camera.gravando ? 'Parar a gravação' : contando ? 'Cancelar a contagem' : 'Gravar');
  if (!camera.gravando) $('#cam-tempo').textContent = '';
}

async function abrirCamera() {
  const previa = $('#previa');
  const botao = $('#cam-gravar');
  botao.disabled = true;
  camEstado('Abrindo a câmera');
  pintarCamera();
  try {
    const fluxo = await camera.abrir(ajustes.ladoCam);
    if (!fluxo || !comCamera) return;
    const lado = fluxo.getVideoTracks()[0]?.getSettings().facingMode;
    previa.classList.toggle('frontal', (lado || ajustes.ladoCam) !== 'environment');
    previa.srcObject = fluxo;
    previa.play().catch(() => {});
    avisar('');
    botao.disabled = false;
    camEstado('Toque no botão vermelho para gravar', 'ouvindo');
  } catch (e) {
    if (!comCamera) return;
    camEstado('Sem câmera', 'erro');
    avisar(ERROS_CAMERA[e?.name] || 'Não consegui abrir a câmera. Volte e tente de novo.');
  }
}

function botaoGravar() {
  if (camera.gravando) return camera.parar();
  if (contando) return cancelarContagem();
  if (!camera.fluxo) return;
  prepararAudio(); // dentro do toque: a voz só liga depois da contagem
  el.painel.hidden = true;
  avisar('');
  const numero = $('#cam-contagem');
  let n = 3;
  const passo = () => {
    if (n === 0) {
      contando = 0;
      numero.hidden = true;
      gravarTomada();
      return;
    }
    numero.textContent = n--;
    numero.hidden = false;
    contando = setTimeout(passo, 1000);
  };
  passo();
  camEstado('Prepare-se');
  pintarCamera();
}

function cancelarContagem() {
  clearTimeout(contando);
  contando = 0;
  $('#cam-contagem').hidden = true;
  camEstado('Toque no botão vermelho para gravar', 'ouvindo');
  pintarCamera();
}

async function gravarTomada() {
  if (posMostrada >= rot.total) irPara(0);
  inicioTomada = modoAtual() === 'fixo' ? Math.floor(posFixa) : rast.pos;
  let fim;
  try {
    fim = camera.gravar();
  } catch {
    camEstado('Não gravou', 'erro');
    avisar('Este navegador não conseguiu gravar o vídeo. No iPhone use o Safari; no Android, o Chrome.');
    pintarCamera();
    return;
  }
  const inicio = performance.now();
  const tique = () => ($('#cam-tempo').textContent = relogio(performance.now() - inicio));
  tique();
  tRelogio = setInterval(tique, 250);
  camEstado('Gravando', 'gravando');
  pintarCamera();
  continuar();

  const { video, duracao } = await fim;
  clearInterval(tRelogio);
  pausar();
  pintarCamera();
  if (!video.size) {
    camEstado('Não gravou', 'erro');
    avisar('A gravação saiu vazia. Tente de novo.');
    return;
  }
  // com a captura aberta o iPhone toca o som baixo, no alto-falante de ligação: solta a câmera para a revisão
  camera.fechar();
  $('#previa').srcObject = null;
  mostrarRevisao(video, duracao);
}

function mostrarRevisao(video, duracao) {
  const arquivo = new File([video], nomeArquivo(tituloDe(el.texto.value), new Date(), video.type), { type: video.type });
  tomada = { arquivo, url: URL.createObjectURL(arquivo), salva: false };
  $('#rev-video').src = tomada.url;
  $('#rev-info').textContent = `${relogio(duracao)} · ${(arquivo.size / 1e6).toFixed(1).replace('.', ',')} MB · o vídeo está só neste aparelho`;
  const compartilha = Boolean(navigator.canShare?.({ files: [arquivo] }));
  // no iPhone o caminho para a galeria é a folha de compartilhar ("Salvar Vídeo"); nos outros, o download
  tomada.pelaFolha = IOS && compartilha;
  $('#rev-salvar').textContent = tomada.pelaFolha ? 'Salvar ou compartilhar' : 'Salvar vídeo';
  $('#rev-compartilhar').hidden = tomada.pelaFolha || !compartilha;
  for (const b of ['#rev-refazer', '#rev-voltar']) desarmarDescarte($(b));
  $('#revisao').hidden = false;
}

async function compartilharTomada() {
  const t = tomada;
  try {
    await navigator.share({ files: [t.arquivo] });
    t.salva = true;
  } catch (e) {
    if (e.name !== 'AbortError') $('#rev-info').textContent = 'Não deu para abrir o compartilhamento. Tente de novo.';
  }
}

$('#rev-compartilhar').addEventListener('click', compartilharTomada);
$('#rev-salvar').addEventListener('click', () => {
  if (tomada.pelaFolha) return compartilharTomada();
  const a = document.createElement('a');
  a.href = tomada.url;
  a.download = tomada.arquivo.name;
  a.click();
  tomada.salva = true;
  $('#rev-info').textContent = `Salvo nos downloads: ${tomada.arquivo.name}`;
});

function desarmarDescarte(botao) {
  clearTimeout(botao.espera);
  botao.classList.remove('certeza');
  botao.textContent = botao.id === 'rev-refazer' ? 'Gravar de novo' : 'Voltar ao roteiro';
}

/** Sai da revisão; tomada que não foi salva pede um segundo toque. */
function largarTomada(botao, depois) {
  if (!tomada.salva && !botao.classList.contains('certeza')) {
    botao.classList.add('certeza');
    botao.textContent = 'Descartar o vídeo?';
    botao.espera = setTimeout(() => desarmarDescarte(botao), 3000);
    return;
  }
  desarmarDescarte(botao);
  const v = $('#rev-video');
  v.pause();
  v.removeAttribute('src');
  v.load();
  URL.revokeObjectURL(tomada.url);
  tomada = null;
  $('#revisao').hidden = true;
  depois();
}
$('#rev-refazer').addEventListener('click', (e) =>
  largarTomada(e.currentTarget, () => {
    irPara(inicioTomada);
    abrirCamera();
  }),
);
$('#rev-voltar').addEventListener('click', (e) => largarTomada(e.currentTarget, fecharPrompter));

function perdeuCamera() {
  if (contando) cancelarContagem();
  if (camera.gravando) return camera.parar(); // guarda o que já foi gravado e vai para a revisão
  $('#cam-gravar').disabled = true;
  camEstado('A câmera foi interrompida. Toque em Virar para reabrir', 'erro');
}

// Fora da tela o celular corta a câmera: encerra a tomada com o que já tem e reabre a prévia na volta.
function sairDaTela() {
  if (contando) cancelarContagem();
  if (camera.gravando) camera.parar();
}
function voltarParaTela() {
  manterTela(true);
  if ($('#revisao').hidden && !ocupada()) abrirCamera();
}

$('#cam-gravar').addEventListener('click', botaoGravar);
$('#cam-voltar').addEventListener('click', fecharPrompter);
$('#cam-inicio').addEventListener('click', () => irPara(0));
$('#cam-ajustes').addEventListener('click', () => (el.painel.hidden = !el.painel.hidden));
$('#cam-virar').addEventListener('click', () => {
  // depois de uma interrupção o botão só reabre a mesma câmera
  if (camera.fluxo?.getVideoTracks()[0]?.readyState === 'live') {
    ajustes.ladoCam = ajustes.ladoCam === 'user' ? 'environment' : 'user';
    guarda.gravar('tp.ajustes', ajustes);
  }
  abrirCamera();
});
window.addEventListener('beforeunload', (e) => {
  if (camera.gravando || (tomada && !tomada.salva)) e.preventDefault();
});

/* -------------------------------------------------------------------- ajustes */

function ligar(id, chave, tipo) {
  const campo = $(id);
  if (tipo === 'chave') campo.checked = ajustes[chave];
  else campo.value = ajustes[chave];
  campo.addEventListener(tipo === 'numero' ? 'input' : 'change', () => {
    const antes = ajustes[chave];
    ajustes[chave] = tipo === 'chave' ? campo.checked : tipo === 'numero' ? Number(campo.value) : campo.value;
    guarda.gravar('tp.ajustes', ajustes);
    aplicarAjustes();
    if (chave === 'margem' || chave === 'linha') remedir();
    if (chave === 'modo' && antes !== ajustes.modo) {
      forcarFixo = false;
      aplicarAjustes();
      const estava = rodando;
      pausar();
      // cada modo guarda a posição de um jeito; leva a posição atual para o modo novo
      irPara(Math.floor(posMostrada));
      if (estava) continuar();
    }
    if (chave === 'motor') {
      motorSessao = null;
      if (rodando) {
        pausar();
        continuar();
      }
    }
    if (chave === 'idioma' && rodando) {
      pausar();
      continuar();
    }
  });
}
// a letra tem um tamanho para ler de longe e outro, menor, para o texto sobre a câmera
$('#a-fonte').addEventListener('input', () => {
  ajustes[comCamera ? 'fonteCam' : 'fonte'] = Number($('#a-fonte').value);
  guarda.gravar('tp.ajustes', ajustes);
  aplicarAjustes();
  remedir();
});
ligar('#a-linha', 'linha', 'numero');
ligar('#a-margem', 'margem', 'numero');
ligar('#a-ppm', 'ppm', 'numero');
ligar('#a-modo', 'modo', 'texto');
ligar('#a-resposta', 'resposta', 'texto');
ligar('#a-idioma', 'idioma', 'texto');
ligar('#a-motor', 'motor', 'texto');
ligar('#a-espelho', 'espelho', 'chave');
ligar('#a-espelho-v', 'espelhoV', 'chave');
ligar('#a-giro', 'giro', 'numero');
ligar('#a-ouvido', 'ouvido', 'chave');

if (!NUVEM) $('#a-motor').querySelector('[value="nuvem"]').disabled = true;
if (!Reconhecimento) $('#a-motor').querySelector('[value="navegador"]').disabled = true;
if (!Reconhecimento && !NUVEM) {
  $('#a-modo').querySelector('[value="voz"]').disabled = !MODO_TESTE;
  const nota = $('#nota-voz');
  nota.hidden = false;
  nota.textContent = 'Este navegador não tem reconhecimento de voz. No iPhone use o Safari; no computador, Chrome ou Edge.';
}

// Chave do serviço de voz (AssemblyAI ou Deepgram): vai para o servidor, que descobre de qual serviço ela é,
// confere no próprio serviço antes de gravar e nunca a devolve.
async function pintarChave() {
  try {
    const res = await api('GET', '/api/voz/chave');
    if (!res.ok) return;
    const { configurada, provedor } = await res.json();
    const nome = { assemblyai: 'AssemblyAI', deepgram: 'Deepgram' }[provedor] || '';
    $('#v-chave').textContent = configurada ? `${nome} cadastrada` : 'não cadastrada';
    $('#btn-chave-apagar').hidden = !configurada;
  } catch {
    /* sem internet: fica como estava */
  }
}
$('#btn-chave').addEventListener('click', async () => {
  const campo = $('#a-chave');
  const chave = campo.value.trim();
  if (!chave) return campo.focus();
  const botao = $('#btn-chave');
  botao.disabled = true;
  $('#v-chave').textContent = 'conferindo…';
  try {
    const res = await api('PUT', '/api/voz/chave', { chave });
    const corpo = await res.json().catch(() => ({}));
    if (res.ok) {
      campo.value = '';
      motorSessao = null;
    } else {
      $('#v-chave').textContent = corpo.erro === 'chave-recusada' ? 'chave recusada pela AssemblyAI e pela Deepgram' : 'não deu para salvar, tente de novo';
      return;
    }
  } catch {
    $('#v-chave').textContent = 'sem internet, tente de novo';
    return;
  } finally {
    botao.disabled = false;
  }
  pintarChave();
});
$('#btn-chave-apagar').addEventListener('click', async () => {
  await api('DELETE', '/api/voz/chave').catch(() => {});
  pintarChave();
});

/* --------------------------------------------------------------------- início */

abas.sort(comparar);
if (!abaAtual()) atualId = abas[0]?.id ?? null;
aplicarAjustes();
pintarChave();
mostrarAtual();
pintarSinc();
sincronizar();
setInterval(sincronizar, 5000);
window.addEventListener('online', sincronizar);
window.addEventListener('pagehide', persistir);

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// Gancho para testar sem microfone (com ?teste na URL) e para depurar pelo console.
window.__tp = {
  ouvir: (texto) => {
    const agora = agoraS();
    tFala = agora;
    return rast ? rast.ouvir(texto, agora) : false;
  },
  estado: () => ({ aberto, rodando, modo: ajustes.modo, pos: rast?.pos ?? 0, mostrada: posMostrada, total: rot?.total ?? 0, vel: rast?.vel ?? 0, y: yAtual }),
};
