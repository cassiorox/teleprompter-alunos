// Teleprompter no Cloudflare Workers.
// O Worker atende tudo antes dos arquivos estáticos (run_worker_first): login por senha, sessão de 30 dias,
// API das abas e token curto do serviço de voz. O estado (abas, senha, chave de voz) mora num único
// Durable Object com SQLite, que serializa as gravações e mantém o cursor de sincronização sempre crescente.
import { DurableObject } from 'cloudflare:workers';
import { createHmac, scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { rotasMcp } from './mcp.js';

const scryptP = promisify(scrypt);

const COOKIE = 'tp_s';
const DIAS_SESSAO = 30;
const MAX_TEXTO = 300_000; // caracteres por aba
const MAX_ABAS = 300;
const MAX_CORPO = 1_300_000; // bytes
const TENTATIVAS = 5;
const JANELA_TENTATIVAS = 15 * 60_000;
const GUARDAR_APAGADAS = 30 * 86_400_000;

const SEGURANCA = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Strict-Transport-Security': 'max-age=31536000',
  'Permissions-Policy': 'microphone=(self), camera=(self), geolocation=()',
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self' wss://streaming.assemblyai.com wss://api.deepgram.com; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

/* ------------------------------------------------------------------- senha */

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

async function gerarHash(senha) {
  const sal = randomBytes(16);
  const chave = await scryptP(senha, sal, 32, SCRYPT);
  return `scrypt:${SCRYPT.N}:${SCRYPT.r}:${SCRYPT.p}:${sal.toString('base64url')}:${chave.toString('base64url')}`;
}

async function conferirSenha(senha, hash) {
  const [alg, N, r, p, sal, chave] = String(hash).split(':');
  if (alg !== 'scrypt' || !chave) return false;
  const esperado = Buffer.from(chave, 'base64url');
  const obtido = await scryptP(String(senha), Buffer.from(sal, 'base64url'), esperado.length, {
    N: Number(N),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  });
  return obtido.length === esperado.length && timingSafeEqual(obtido, esperado);
}

const igual = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Link de uso único para criar ou trocar a senha pelo navegador. A assinatura inclui o hash da senha atual:
 * assim que a senha muda, o link deixa de valer sozinho, sem precisar guardar nada.
 */
function gerarLink({ segredo, senhaHash = '', agora = Date.now(), horas = 2 }) {
  const exp = String(agora + horas * 3_600_000);
  return `${exp}.${assinarLink(segredo, senhaHash, exp)}`;
}
function assinarLink(segredo, senhaHash, exp) {
  return createHmac('sha256', segredo).update(`definir.${exp}.${senhaHash}`).digest('base64url');
}

/* ------------------------------------------------- estado (Durable Object) */

export class Estado extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.falhas = new Map(); // tentativas de login por IP (memória basta: é só um freio)
    ctx.blockConcurrencyWhile(async () => {
      this.ultimo = (await ctx.storage.get('ultimo')) || 0;
      this.apagadas = (await ctx.storage.get('apagadas')) || {};
    });
  }

  // carimbo sempre crescente: é o cursor que os aparelhos usam para pedir só o que mudou
  carimbo(agora) {
    this.ultimo = Math.max(agora, this.ultimo + 1);
    return this.ultimo;
  }

  async abas() {
    const m = await this.ctx.storage.list({ prefix: 'aba:' });
    return [...m].map(([k, a]) => ({ id: k.slice(4), ...a }));
  }

  async aba(id) {
    const a = await this.ctx.storage.get(`aba:${id}`);
    return a ? { id, ...a } : null;
  }

  async senha() {
    return (await this.ctx.storage.get('senha')) || '';
  }

  /* --- conector de IA (worker/mcp.js): clientes oc:, códigos ok:, tokens ot: (só o sha256 do token) --- */

  async oauthLer(chave) {
    return (await this.ctx.storage.get(chave)) || null;
  }

  async oauthGravar(chave, valor) {
    await this.ctx.storage.put(chave, valor);
    if (Math.random() < 0.05) await this.oauthFaxina(Date.now());
  }

  /** Lê e apaga na mesma vez (código de autorização é de uso único). */
  async oauthTomar(chave) {
    const v = await this.ctx.storage.get(chave);
    if (v) await this.ctx.storage.delete(chave);
    return v || null;
  }

  async oauthApagar(chave) {
    await this.ctx.storage.delete(chave);
  }

  async oauthRegistrar(cliente, agora) {
    const clientes = [...(await this.ctx.storage.list({ prefix: 'oc:tpc_' }))];
    if (clientes.length >= 200) {
      // cadastro aberto na internet: guarda os 150 mais novos
      const velhos = clientes.sort((a, b) => (a[1].criado || 0) - (b[1].criado || 0)).slice(0, clientes.length - 150);
      await this.ctx.storage.delete(velhos.map(([k]) => k));
    }
    await this.ctx.storage.put(`oc:${cliente.client_id}`, { ...cliente, criado: agora });
  }

  /** Freio por chave na memória (registro de cliente por IP). */
  oauthCota(chave, limite, janela, agora) {
    const f = this.falhas.get(chave);
    const atual = f && agora < f.ate ? f : { n: 0, ate: agora + janela };
    if (atual.n >= limite) return false;
    atual.n++;
    this.falhas.set(chave, atual);
    return true;
  }

  async oauthFaxina(agora) {
    for (const prefixo of ['ok:', 'ot:']) {
      const m = await this.ctx.storage.list({ prefix: prefixo });
      const mortos = [...m].filter(([, v]) => v.exp < agora).map(([k]) => k);
      for (let i = 0; i < mortos.length; i += 128) await this.ctx.storage.delete(mortos.slice(i, i + 128));
    }
  }

  /** Desconecta todos os assistentes (tokens e códigos; os cadastros ficam). */
  async oauthDesconectar() {
    let n = 0;
    for (const prefixo of ['ok:', 'ot:']) {
      const chaves = [...(await this.ctx.storage.list({ prefix: prefixo })).keys()];
      n += chaves.length;
      for (let i = 0; i < chaves.length; i += 128) await this.ctx.storage.delete(chaves.slice(i, i + 128));
    }
    return { ok: true, apagados: n };
  }

  // A conta do scrypt (~40 ms de CPU) roda aqui, e não no Worker: no plano grátis o Worker tem 10 ms por requisição,
  // e o Durable Object tem 30 s.
  async senhaConfere(senha) {
    return conferirSenha(senha, await this.senha());
  }

  /** Grava a senha nova e devolve o hash, que entra na assinatura da sessão. */
  async trocarSenha(senha, agora) {
    const hash = await gerarHash(senha);
    await this.ctx.storage.put('senha', hash);
    await this.ctx.storage.put('senha_em', agora);
    this.falhas.clear();
    return hash;
  }

  async listar(desde) {
    const todas = await this.abas();
    return {
      ids: todas.map((a) => a.id),
      abas: todas.filter((a) => a.atualizado > desde).sort((a, b) => a.criado - b.criado),
      cursor: this.ultimo,
    };
  }

  async salvar(id, texto, criado, agora) {
    if (this.apagadas[id]) return { status: 410 };
    const atual = await this.ctx.storage.get(`aba:${id}`);
    if (!atual && (await this.ctx.storage.list({ prefix: 'aba:' })).size >= MAX_ABAS) return { status: 409 };
    const atualizado = this.carimbo(agora);
    // ...atual: a ordem e o fixado da lista continuam como estavam quando só o texto muda
    const aba = { ...atual, texto, criado: atual?.criado ?? (Number.isFinite(criado) && criado > 0 ? criado : agora), atualizado };
    await this.ctx.storage.put({ [`aba:${id}`]: aba, ultimo: this.ultimo });
    return { status: 200, atualizado };
  }

  /** Ordem na lista e fixado, separados do texto: arrumar a lista num aparelho não atropela a edição em outro. */
  async arrumar(id, { ordem, fixado }, agora) {
    const atual = await this.ctx.storage.get(`aba:${id}`);
    if (!atual) return { status: 404 };
    const atualizado = this.carimbo(agora);
    await this.ctx.storage.put({ [`aba:${id}`]: { ...atual, ordem, fixado, atualizado }, ultimo: this.ultimo });
    return { status: 200, atualizado };
  }

  async apagar(id, agora) {
    if (await this.ctx.storage.get(`aba:${id}`)) {
      this.apagadas[id] = this.carimbo(agora);
      for (const [k, t] of Object.entries(this.apagadas)) if (agora - t > GUARDAR_APAGADAS) delete this.apagadas[k];
      await this.ctx.storage.delete(`aba:${id}`);
      await this.ctx.storage.put({ apagadas: this.apagadas, ultimo: this.ultimo });
    }
    return { status: 200 };
  }

  async voz() {
    return (await this.ctx.storage.get('voz')) || null;
  }

  async trocarVoz(d) {
    if (d) await this.ctx.storage.put('voz', d);
    else await this.ctx.storage.delete('voz');
  }

  bloqueado(ip, agora) {
    const f = this.falhas.get(ip);
    return Boolean(f && agora < f.ate && f.n >= TENTATIVAS);
  }

  errou(ip, agora) {
    const f = this.falhas.get(ip);
    const atual = f && agora < f.ate ? f : { n: 0, ate: agora + JANELA_TENTATIVAS };
    atual.n++;
    this.falhas.set(ip, atual);
    if (this.falhas.size > 5000) for (const [k, v] of this.falhas) if (agora >= v.ate) this.falhas.delete(k);
  }

  acertou(ip) {
    this.falhas.delete(ip);
  }

  /** Importação única de dados de outra instalação (abas + hash da senha). Só roda com o estado vazio. */
  async importar({ abas = {}, apagadas = {}, senhaHash = '' }) {
    if ((await this.senha()) || (await this.ctx.storage.list({ prefix: 'aba:', limit: 1 })).size) return { ok: false, erro: 'ja-tem-dados' };
    const lote = {};
    for (const [id, a] of Object.entries(abas)) {
      lote[`aba:${id}`] = { texto: String(a.texto), criado: Number(a.criado), atualizado: Number(a.atualizado) };
      this.ultimo = Math.max(this.ultimo, Number(a.atualizado));
    }
    for (const t of Object.values(apagadas)) this.ultimo = Math.max(this.ultimo, Number(t));
    this.apagadas = apagadas;
    const chaves = Object.entries(lote);
    for (let i = 0; i < chaves.length; i += 100) await this.ctx.storage.put(Object.fromEntries(chaves.slice(i, i + 100)));
    await this.ctx.storage.put({ apagadas, ultimo: this.ultimo });
    if (senhaHash) await this.ctx.storage.put('senha', senhaHash);
    return { ok: true, abas: chaves.length };
  }
}

/* --------------------------------------------------------------------- voz */

/**
 * Chave do serviço de transcrição por streaming (AssemblyAI ou Deepgram). Fica só no servidor e nunca volta
 * para o navegador: o aparelho recebe um token curto, que só precisa valer na abertura da conexão.
 */
const PROVEDORES = {
  // AssemblyAI: chave inválida volta como 404 "Invalid API key"
  assemblyai: async (chave, bases) =>
    pedirToken(`${bases.assemblyai}/v1/token`, chave, {
      product: 'streaming',
      expires_in_seconds: 60,
      access: { tts: { enabled: false }, speech_to_speech: { enabled: false }, llm_gateway: { enabled: false } },
    }, (j) => j.token),
  // Deepgram: chave inválida volta como 400 "Invalid credentials"
  deepgram: async (chave, bases) =>
    pedirToken(`${bases.deepgram}/v1/auth/grant`, `Token ${chave}`, { ttl_seconds: 30 }, (j) => j.access_token),
};

async function pedirToken(url, autorizacao, corpo, extrair) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: autorizacao, 'Content-Type': 'application/json' },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(8000),
    });
    if (res.status >= 400 && res.status < 500) return { ok: false, erro: 'chave-recusada' };
    if (!res.ok) return { ok: false, erro: `servico-${res.status}` };
    const token = extrair(await res.json());
    return token ? { ok: true, token } : { ok: false, erro: 'servico-sem-token' };
  } catch {
    return { ok: false, erro: 'servico-fora' };
  }
}

/* ---------------------------------------------------------------- aplicação */

function responder(status, corpo, cabecalhos = {}) {
  const json = corpo !== null && typeof corpo === 'object';
  return new Response(json ? JSON.stringify(corpo) : corpo, {
    status,
    headers: {
      'Content-Type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      ...cabecalhos,
    },
  });
}

function erro(status, msg) {
  return Object.assign(new Error(msg), { status });
}

async function lerJson(req) {
  if (!String(req.headers.get('content-type') || '').startsWith('application/json')) throw erro(415, 'tipo');
  if (Number(req.headers.get('content-length') || 0) > MAX_CORPO) throw erro(413, 'grande');
  const texto = await req.text();
  if (texto.length > MAX_CORPO) throw erro(413, 'grande');
  try {
    const v = JSON.parse(texto);
    if (v && typeof v === 'object') return v;
  } catch {
    /* cai no erro abaixo */
  }
  throw erro(400, 'json');
}

function comSeguranca(res) {
  const r = new Response(res.body, res);
  // a tela de autorização do conector traz a própria CSP (form-action precisa liberar a volta ao assistente)
  for (const [k, v] of Object.entries(SEGURANCA)) if (!(k === 'Content-Security-Policy' && r.headers.has(k))) r.headers.set(k, v);
  return r;
}

async function tratar(req, env) {
  const agora = () => Date.now();
  const segredo = env.SEGREDO || '';
  if (segredo.length < 32) return responder(500, { erro: 'sem-segredo' });
  const cookieSeguro = env.COOKIE_SEGURO !== '0';
  const bases = {
    assemblyai: env.ASSEMBLYAI_BASE || 'https://token.assemblyai.com',
    deepgram: env.DEEPGRAM_BASE || 'https://api.deepgram.com',
  };
  const estado = env.ESTADO.get(env.ESTADO.idFromName('principal'));

  const url = new URL(req.url);
  let caminho;
  try {
    caminho = decodeURIComponent(url.pathname);
  } catch {
    return responder(400, 'Caminho inválido');
  }
  const metodo = req.method;

  if (caminho === '/saude') return responder(200, 'ok');
  if (caminho === '/robots.txt') return responder(200, 'User-agent: *\nDisallow: /\n');

  const senhaHash = await estado.senha();
  // a assinatura inclui o hash da senha: trocar a senha derruba todas as sessões abertas
  const assinar = (exp, hash = senhaHash) => createHmac('sha256', segredo).update(`${exp}.${hash}`).digest('base64url');
  const novoToken = (hash = senhaHash) => {
    const exp = String(agora() + DIAS_SESSAO * 86_400_000);
    return `${exp}.${assinar(exp, hash)}`;
  };
  const tokenValido = (t) => {
    if (!t || !senhaHash) return false;
    const [exp, sig] = t.split('.');
    if (!exp || !sig) return false;
    return igual(assinar(exp), sig) && Number(exp) > agora();
  };
  const cookieDe = () => {
    for (const parte of String(req.headers.get('cookie') || '').split(';')) {
      const [k, ...v] = parte.trim().split('=');
      if (k === COOKIE) return v.join('=');
    }
    return '';
  };
  const cookie = (valor, segundos) =>
    `${COOKIE}=${valor}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${segundos}${cookieSeguro ? '; Secure' : ''}`;
  const ip = req.headers.get('cf-connecting-ip') || '?';
  const logado = tokenValido(cookieDe());

  // conector de IA: /mcp, /oauth/* e /.well-known/oauth-* (worker/mcp.js)
  const doMcp = await rotasMcp(req, { url, caminho, estado, segredo, senhaHash, logado, ip, agora: agora() });
  if (doMcp) return doMcp;

  const arquivo = async (nome, status = 200) => {
    const res = await env.ASSETS.fetch(new Request(new URL(`/${nome}`, url), { method: metodo === 'HEAD' ? 'HEAD' : 'GET' }));
    if (!res.ok) return responder(404, 'Não encontrado');
    const r = new Response(res.body, { status, headers: res.headers });
    r.headers.set('Cache-Control', 'no-cache');
    return r;
  };

  // administração pelo Mac (link de senha e importação): só com o token ADMIN, que fica fora do navegador
  if (caminho.startsWith('/admin/')) {
    const auth = req.headers.get('authorization') || '';
    if (!env.ADMIN || env.ADMIN.length < 32 || !igual(auth, `Bearer ${env.ADMIN}`)) return responder(401, { erro: 'admin' });
    if (caminho === '/admin/link' && metodo === 'POST') {
      return responder(200, { link: `${url.origin}/definir-senha/${gerarLink({ segredo, senhaHash, agora: agora() })}` });
    }
    if (caminho === '/admin/desconectar' && metodo === 'POST') return responder(200, await estado.oauthDesconectar());
    if (caminho === '/admin/importar' && metodo === 'POST') {
      const r = await estado.importar(await lerJson(req));
      return responder(r.ok ? 200 : 409, r);
    }
    return responder(404, { erro: 'rota' });
  }

  if (caminho === '/login') {
    if (metodo === 'POST') {
      if (await estado.bloqueado(ip, agora())) return responder(429, { erro: 'muitas-tentativas' });
      if (!senhaHash) return responder(503, { erro: 'sem-senha' });
      const { senha } = await lerJson(req);
      if (typeof senha === 'string' && senha.length <= 200 && (await estado.senhaConfere(senha))) {
        await estado.acertou(ip);
        return responder(200, { ok: true }, { 'Set-Cookie': cookie(novoToken(), DIAS_SESSAO * 86400) });
      }
      await estado.errou(ip, agora());
      return responder(401, { erro: 'senha-incorreta' });
    }
    if (metodo !== 'GET' && metodo !== 'HEAD') return responder(405, 'Método não permitido');
    // volta: depois do login, a tela de autorização do conector de IA (só esse caminho, para não virar redirecionador)
    const volta = url.searchParams.get('volta') || '';
    if (logado) return responder(302, '', { Location: volta.startsWith('/oauth/authorize?') ? volta : '/' });
    return arquivo('login.html');
  }
  if (caminho === '/sair' && metodo === 'POST') {
    return responder(200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
  }

  const link = caminho.match(/^\/definir-senha\/(\d{10,16}\.[A-Za-z0-9_-]{20,100})$/);
  if (link) {
    const ler = metodo === 'GET' || metodo === 'HEAD';
    if (!ler && metodo !== 'POST') return responder(405, 'Método não permitido');
    const [exp, sig] = link[1].split('.');
    const valido = igual(assinarLink(segredo, senhaHash, exp), sig) && Number(exp) > agora();
    if (!valido) return ler ? arquivo('link-expirado.html', 410) : responder(410, { erro: 'link' });
    if (ler) return arquivo('definir.html');
    const { senha } = await lerJson(req);
    if (typeof senha !== 'string' || senha.length < 8 || senha.length > 200) return responder(400, { erro: 'senha' });
    const novo = await estado.trocarSenha(senha, agora()); // a partir daqui o link usado e as sessões antigas deixam de valer
    return responder(200, { ok: true }, { 'Set-Cookie': cookie(novoToken(novo), DIAS_SESSAO * 86400) });
  }

  if (caminho.startsWith('/api/')) {
    if (!logado) return responder(401, { erro: 'sem-sessao' });
    // cabeçalho próprio: um formulário de outro site não consegue mandar, então não há como forjar a requisição
    if (metodo !== 'GET' && req.headers.get('x-tp') !== '1') return responder(403, { erro: 'origem' });
    if (caminho === '/api/abas' && metodo === 'GET') {
      return responder(200, await estado.listar(Number(url.searchParams.get('desde')) || 0));
    }
    const m = caminho.match(/^\/api\/abas\/([A-Za-z0-9-]{8,40})$/);
    if (m && metodo === 'PUT') {
      const { texto, criado } = await lerJson(req);
      if (typeof texto !== 'string' || texto.length > MAX_TEXTO) return responder(400, { erro: 'texto' });
      const r = await estado.salvar(m[1], texto, Number(criado), agora());
      return responder(r.status, r.status === 200 ? { atualizado: r.atualizado } : { erro: r.status === 410 ? 'apagada' : 'limite' });
    }
    if (m && metodo === 'PATCH') {
      const { ordem, fixado } = await lerJson(req);
      if ((ordem !== null && !Number.isFinite(ordem)) || typeof fixado !== 'boolean') return responder(400, { erro: 'arranjo' });
      const r = await estado.arrumar(m[1], { ordem, fixado }, agora());
      return responder(r.status, r.status === 200 ? { atualizado: r.atualizado } : { erro: 'nao-existe' });
    }
    if (m && metodo === 'DELETE') {
      await estado.apagar(m[1], agora());
      return responder(200, { ok: true });
    }
    const ambiente = env.ASSEMBLYAI_API_KEY
      ? { provedor: 'assemblyai', chave: env.ASSEMBLYAI_API_KEY }
      : env.DEEPGRAM_API_KEY
        ? { provedor: 'deepgram', chave: env.DEEPGRAM_API_KEY }
        : null;
    const vozAtual = async () => (await estado.voz()) || ambiente;
    if (caminho === '/api/voz/chave') {
      if (metodo === 'GET') {
        const v = await vozAtual();
        return responder(200, { configurada: Boolean(v), provedor: v?.provedor || null });
      }
      if (metodo === 'PUT') {
        const { chave } = await lerJson(req);
        if (typeof chave !== 'string' || !/^[A-Za-z0-9_.-]{20,200}$/.test(chave.trim())) return responder(400, { erro: 'chave' });
        // descobre de qual serviço é a chave testando-a em cada um, e só grava se algum aceitar
        let ultimo = { ok: false, erro: 'chave-recusada' };
        for (const provedor of Object.keys(PROVEDORES)) {
          const r = await PROVEDORES[provedor](chave.trim(), bases);
          if (r.ok) {
            await estado.trocarVoz({ provedor, chave: chave.trim() });
            return responder(200, { configurada: true, provedor });
          }
          if (r.erro !== 'chave-recusada') ultimo = r;
        }
        return responder(400, { erro: ultimo.erro });
      }
      if (metodo === 'DELETE') {
        await estado.trocarVoz(null);
        return responder(200, { configurada: Boolean(ambiente), provedor: ambiente?.provedor || null });
      }
    }
    if (caminho === '/api/voz/token' && metodo === 'POST') {
      const v = await vozAtual();
      if (!v) return responder(503, { erro: 'sem-chave' });
      const r = await PROVEDORES[v.provedor](v.chave, bases);
      return responder(r.ok ? 200 : 502, r.ok ? { token: r.token, provedor: v.provedor } : { erro: r.erro });
    }
    return responder(404, { erro: 'rota' });
  }

  if (metodo !== 'GET' && metodo !== 'HEAD') return responder(405, 'Método não permitido');
  if (caminho === '/' || caminho === '/index.html') {
    if (!logado) return responder(302, '', { Location: '/login' });
    return arquivo('index.html');
  }
  if (caminho === '/login.html') return responder(302, '', { Location: '/login' });
  if (/\.html$/.test(caminho)) return responder(404, 'Não encontrado'); // páginas só pelas rotas acima
  return env.ASSETS.fetch(req);
}

export default {
  async fetch(req, env) {
    try {
      return comSeguranca(await tratar(req, env));
    } catch (e) {
      if (!e.status) console.error('erro', req.method, req.url, e);
      return comSeguranca(responder(e.status || 500, { erro: e.status ? e.message : 'interno' }));
    }
  },
};
