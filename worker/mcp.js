// Conector de IA (MCP) do teleprompter, criado em 13/12/2026 para o Claude (Duet, claude.ai, Desktop) mandar roteiros.
// O Worker é ao mesmo tempo o servidor de autorização OAuth 2.1 e o recurso protegido (/mcp). O assistente descobre
// tudo sozinho a partir do endereço https://<host>/mcp: 401 com resource_metadata, metadados, registro (dinâmico ou
// documento CIMD), login com a senha do app, tela de autorização, código com PKCE e tokens.
// Tokens ficam no Durable Object só como sha256 e são presos ao hash da senha: trocar a senha desconecta tudo.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const ESCOPO = 'roteiros';
const VIDA_CODIGO = 5 * 60_000;
const VIDA_ACESSO = 3_600_000;
const VIDA_REFRESH = 90 * 86_400_000;
const GRACA_REFRESH = 60_000; // o refresh antigo ainda vale um minuto depois de girar (cliente que repete o pedido)
const VIDA_TELA = 10 * 60_000; // a tela de autorização vale 10 minutos
const VIDA_CIMD = 3_600_000;
const MAX_TEXTO = 300_000;

// legadas: com o aperto de mão initialize; a 2026-07-28 é sem estado (versão em cada pedido)
const LEGADAS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MODERNA = '2026-07-28';
const VERSOES = [MODERNA, ...LEGADAS];
const SERVIDOR = { name: 'teleprompter', title: 'Teleprompter', version: '1.0.0' };

const INSTRUCOES = `Teleprompter que rola o texto acompanhando a voz de quem lê, usado para gravar vídeos.
Cada roteiro é uma aba do app; um roteiro enviado aparece no celular e no computador em poucos segundos.
Escreva o roteiro como vai ser falado, em parágrafos curtos. A primeira linha vira o nome da aba.
Linha começando com "# " vira título. Trechos entre [colchetes] são dicas de cena: aparecem em amarelo e a voz não precisa lê-los.
Negrito, itálico e listas viram texto simples. Números podem ficar em algarismos. Ritmo de leitura: cerca de 150 palavras por minuto.
Para mudar um roteiro que já existe, use atualizar_roteiro com o id de listar_roteiros em vez de criar outro. Não existe ferramenta de excluir: quem exclui é a pessoa, no app.`;

const FERRAMENTAS = [
  {
    name: 'listar_roteiros',
    title: 'Listar roteiros',
    description: 'Lista os roteiros (abas) do teleprompter, do mais antigo ao mais novo, com id, título, número de palavras e tempo estimado de leitura.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'ler_roteiro',
    title: 'Ler roteiro',
    description: 'Devolve o texto completo de um roteiro pelo id (veja listar_roteiros).',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'id do roteiro, como listar_roteiros devolve' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'enviar_roteiro',
    title: 'Enviar roteiro',
    description:
      'Cria um roteiro novo no teleprompter (uma aba nova), pronto para ler em voz alta. Devolve o id. O título vira a primeira linha e o nome da aba.',
    inputSchema: {
      type: 'object',
      properties: {
        titulo: { type: 'string', maxLength: 200, description: 'nome curto do roteiro, por exemplo "Reels: 3 erros no tráfego pago"' },
        texto: { type: 'string', maxLength: MAX_TEXTO, description: 'o roteiro como vai ser falado; [colchetes] para dicas de cena' },
      },
      required: ['titulo', 'texto'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'atualizar_roteiro',
    title: 'Atualizar roteiro',
    description:
      'Troca o texto inteiro de um roteiro que já existe (o texto antigo é substituído). Use o id de listar_roteiros. Com titulo, ele vira a primeira linha.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id do roteiro' },
        texto: { type: 'string', maxLength: MAX_TEXTO, description: 'o texto novo, completo' },
        titulo: { type: 'string', maxLength: 200, description: 'opcional: nome do roteiro' },
      },
      required: ['id', 'texto'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

/* ----------------------------------------------------------------- utilidades */

const sha = (s) => createHash('sha256').update(String(s)).digest('base64url');
const novo = (prefixo) => `${prefixo}${randomBytes(32).toString('base64url')}`;
const igual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const marcaSenha = (senhaHash) => sha(`tp-oauth.${senhaHash}`).slice(0, 22);
const escapar = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, MCP-Protocol-Version',
  'Access-Control-Max-Age': '86400',
};

function json(status, corpo, cabecalhos = {}) {
  return new Response(corpo === null ? null : JSON.stringify(corpo), {
    status,
    headers: { ...(corpo === null ? {} : { 'Content-Type': 'application/json; charset=utf-8' }), 'Cache-Control': 'no-store', ...CORS, ...cabecalhos },
  });
}

const erroOauth = (status, error, descricao) => json(status, { error, ...(descricao ? { error_description: descricao } : {}) });

async function lerCorpo(req, limite = 1_300_000) {
  if (Number(req.headers.get('content-length') || 0) > limite) throw Object.assign(new Error('grande'), { status: 413 });
  const texto = await req.text();
  if (texto.length > limite) throw Object.assign(new Error('grande'), { status: 413 });
  return texto;
}

/** Corpo de formulário (padrão do OAuth) ou JSON (alguns clientes mandam assim). */
async function lerParametros(req) {
  const texto = await lerCorpo(req, 20_000);
  const tipo = String(req.headers.get('content-type') || '');
  if (tipo.includes('application/json')) {
    try {
      const v = JSON.parse(texto);
      return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)])) : {};
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(texto));
}

/** Redirecionamento de volta: https, ou http em loopback (apps de desktop, RFC 8252). */
function uriValida(u) {
  if (typeof u !== 'string' || u.length > 500) return false;
  try {
    const x = new URL(u);
    if (x.hash) return false;
    if (x.protocol === 'https:') return true;
    return x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname);
  } catch {
    return false;
  }
}

/** Confere o redirect_uri pedido contra os registrados (em loopback a porta pode variar, RFC 8252 7.3). */
function uriRegistrada(cliente, uri) {
  if (!uriValida(uri)) return false;
  if (cliente.redirect_uris.includes(uri)) return true;
  const x = new URL(uri);
  if (x.protocol !== 'http:') return false;
  return cliente.redirect_uris.some((r) => {
    const y = new URL(r);
    return y.protocol === 'http:' && y.hostname === x.hostname && y.pathname === x.pathname && y.search === x.search;
  });
}

/* --------------------------------------------------------------------- clientes */

/** Cliente pelo id: registrado aqui (tpc_...) ou documento público CIMD (o id é a URL https do documento). */
async function acharCliente(estado, id, agora) {
  if (typeof id !== 'string' || !id || id.length > 500) return null;
  if (!/^https:\/\//.test(id)) return (await estado.oauthLer(`oc:${id}`)) || null;
  const guardado = await estado.oauthLer(`oc:${id}`);
  if (guardado && guardado.ate > agora) return guardado;
  const doc = await baixarCimd(id);
  if (!doc) return null;
  const cliente = { client_id: id, client_name: doc.client_name, redirect_uris: doc.redirect_uris, auth: 'none', cimd: true, ate: agora + VIDA_CIMD };
  await estado.oauthGravar(`oc:${id}`, cliente);
  return cliente;
}

async function baixarCimd(id) {
  let url;
  try {
    url = new URL(id);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.pathname === '/' || url.hash || url.username || url.password) return null;
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[)/.test(url.hostname) || !url.hostname.includes('.')) return null;
  try {
    const res = await fetch(url, { redirect: 'manual', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const texto = await res.text();
    if (texto.length > 20_000) return null;
    const doc = JSON.parse(texto);
    if (!doc || doc.client_id !== id || !Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length) return null;
    if (doc.redirect_uris.length > 20 || !doc.redirect_uris.every(uriValida)) return null;
    if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== 'none') return null;
    return { client_name: String(doc.client_name || url.hostname).slice(0, 100), redirect_uris: doc.redirect_uris };
  } catch {
    return null;
  }
}

async function registrar(req, estado, ip, agora) {
  if (!(await estado.oauthCota(`reg:${ip}`, 20, 3_600_000, agora))) return erroOauth(429, 'too_many_requests', 'muitos registros');
  let d;
  try {
    d = JSON.parse(await lerCorpo(req, 20_000));
  } catch {
    return erroOauth(400, 'invalid_client_metadata', 'json');
  }
  if (!d || typeof d !== 'object') return erroOauth(400, 'invalid_client_metadata', 'json');
  const uris = d.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(uriValida)) {
    return erroOauth(400, 'invalid_redirect_uri', 'redirect_uris precisam ser https (ou http em localhost)');
  }
  const pedido = d.token_endpoint_auth_method || 'none';
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(pedido)) {
    return erroOauth(400, 'invalid_client_metadata', 'token_endpoint_auth_method');
  }
  const tipos = d.grant_types || ['authorization_code', 'refresh_token'];
  if (!Array.isArray(tipos) || !tipos.includes('authorization_code')) return erroOauth(400, 'invalid_client_metadata', 'grant_types');
  const client_id = `tpc_${randomBytes(16).toString('base64url')}`;
  const segredo = pedido === 'none' ? null : novo('tps_');
  const cliente = {
    client_id,
    client_name: String(d.client_name || 'Assistente').slice(0, 100),
    redirect_uris: uris,
    auth: pedido,
    segredo: segredo ? sha(segredo) : null,
    criado: agora,
  };
  await estado.oauthRegistrar(cliente, agora);
  return json(201, {
    client_id,
    client_id_issued_at: Math.floor(agora / 1000),
    client_name: cliente.client_name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: pedido,
    scope: ESCOPO,
    ...(segredo ? { client_secret: segredo, client_secret_expires_at: 0 } : {}),
  });
}

/* ------------------------------------------------------------------ autorização */

const CAMPOS = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'resource', 'scope'];

function assinarTela(segredo, campos, exp) {
  return createHmac('sha256', segredo).update(`autorizar.${exp}.${JSON.stringify(CAMPOS.map((k) => campos[k] || ''))}`).digest('base64url');
}

function voltar(uri, params, emissor) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  u.searchParams.set('iss', emissor);
  return new Response(null, { status: 302, headers: { Location: u.toString(), 'Cache-Control': 'no-store' } });
}

function paginaErro(msg) {
  return new Response(
    `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Teleprompter</title><link rel="stylesheet" href="/estilo.css"></head><body><main id="tela-login"><img src="/icons/icon.svg" alt="" width="64" height="64" class="selo"><h1>Não deu para conectar</h1><p class="erro">${escapar(msg)}</p><p class="nota-login">Volte ao assistente e tente conectar de novo.</p></main></body></html>`,
    { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  );
}

function recursoValido(resource, origem) {
  return !resource || [`${origem}/mcp`, origem, `${origem}/`].includes(resource);
}

async function autorizar(req, c) {
  const { url, estado, segredo, agora, logado } = c;
  const origem = url.origin;
  const p = req.method === 'POST' ? await lerParametros(req) : Object.fromEntries(url.searchParams);
  const cliente = await acharCliente(estado, p.client_id, agora);
  if (!cliente) return paginaErro('Assistente desconhecido. O cadastro dele aqui pode ter expirado.');
  const uri = p.redirect_uri || (cliente.redirect_uris.length === 1 ? cliente.redirect_uris[0] : '');
  if (!uriRegistrada(cliente, uri)) return paginaErro('O endereço de volta não confere com o cadastro do assistente.');
  // daqui em diante os erros voltam para o assistente
  if (req.method === 'GET') {
    if (p.response_type !== 'code') return voltar(uri, { error: 'unsupported_response_type', state: p.state }, origem);
    if (!p.code_challenge || p.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)) {
      return voltar(uri, { error: 'invalid_request', error_description: 'PKCE S256 obrigatório', state: p.state }, origem);
    }
    if (!recursoValido(p.resource, origem)) return voltar(uri, { error: 'invalid_target', state: p.state }, origem);
    if (!logado) return new Response(null, { status: 302, headers: { Location: `/login?volta=${encodeURIComponent(url.pathname + url.search)}`, 'Cache-Control': 'no-store' } });
    const campos = { ...p, redirect_uri: uri };
    const exp = String(agora + VIDA_TELA);
    const ocultos = [...CAMPOS.map((k) => [k, campos[k] || '']), ['exp', exp], ['assin', assinarTela(segredo, campos, exp)]]
      .map(([k, v]) => `<input type="hidden" name="${k}" value="${escapar(v)}">`)
      .join('');
    const destino = new URL(uri);
    const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Conectar assistente</title><meta name="robots" content="noindex, nofollow"><link rel="icon" href="/icons/icon.svg" type="image/svg+xml"><link rel="stylesheet" href="/estilo.css"></head><body><main id="tela-login"><img src="/icons/icon.svg" alt="" width="64" height="64" class="selo"><h1>Conectar assistente</h1><p class="texto-autorizar"><strong>${escapar(cliente.client_name)}</strong> quer acesso aos seus roteiros: ler as abas, criar roteiros novos e atualizar os que existem. Ele não consegue excluir nada.</p><form id="form-login" method="post" action="/oauth/authorize">${ocultos}<button type="submit" name="decisao" value="autorizar" class="botao primario">Autorizar</button><button type="submit" name="decisao" value="negar" class="botao discreto">Agora não</button></form><p class="nota-login">Depois você volta para ${escapar(destino.host)}. Para desconectar todos os assistentes, troque a senha.</p></main></body></html>`;
    return new Response(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        // o envio do formulário termina num redirecionamento para o assistente: o form-action precisa liberar esse destino
        'Content-Security-Policy': `default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${destino.origin}`,
      },
    });
  }
  // POST: a resposta da tela
  if (!logado) return paginaErro('Sua sessão expirou. Volte ao assistente e conecte de novo.');
  if (!/^\d{13}$/.test(p.exp || '') || Number(p.exp) < agora || !igual(assinarTela(segredo, { ...p, redirect_uri: uri }, p.exp), p.assin || '')) {
    return paginaErro('A tela de autorização expirou. Volte ao assistente e conecte de novo.');
  }
  if (p.decisao !== 'autorizar') return voltar(uri, { error: 'access_denied', state: p.state }, origem);
  const codigo = novo('tpa_');
  await estado.oauthGravar(`ok:${sha(codigo)}`, {
    cliente: cliente.client_id,
    uri,
    desafio: p.code_challenge,
    resource: p.resource || '',
    marca: marcaSenha(c.senhaHash),
    exp: agora + VIDA_CODIGO,
  });
  return voltar(uri, { code: codigo, state: p.state }, origem);
}

/* ------------------------------------------------------------------------ tokens */

async function emitir(estado, cliente, marca, agora) {
  const acesso = novo('tpt_');
  const refresh = novo('tpr_');
  await estado.oauthGravar(`ot:${sha(acesso)}`, { tipo: 'a', cliente, marca, exp: agora + VIDA_ACESSO });
  await estado.oauthGravar(`ot:${sha(refresh)}`, { tipo: 'r', cliente, marca, exp: agora + VIDA_REFRESH });
  return json(200, { access_token: acesso, token_type: 'Bearer', expires_in: VIDA_ACESSO / 1000, refresh_token: refresh, scope: ESCOPO });
}

/** Autentica o cliente no /oauth/token: público (só o id) ou com segredo (post ou basic). */
async function clienteDoPedido(req, p, estado, agora) {
  let id = p.client_id;
  let segredo = p.client_secret;
  const basic = String(req.headers.get('authorization') || '').match(/^Basic\s+(.+)$/i);
  if (basic) {
    const [u, s] = Buffer.from(basic[1], 'base64').toString().split(':');
    id = decodeURIComponent(u || '');
    segredo = decodeURIComponent(s || '');
  }
  const cliente = await acharCliente(estado, id, agora);
  if (!cliente) return null;
  if (cliente.segredo && !(segredo && igual(sha(segredo), cliente.segredo))) return null;
  return cliente;
}

async function token(req, c) {
  const { estado, agora, url } = c;
  const p = await lerParametros(req);
  const cliente = await clienteDoPedido(req, p, estado, agora);
  if (!cliente) return erroOauth(401, 'invalid_client');
  const marca = marcaSenha(c.senhaHash);
  if (p.grant_type === 'authorization_code') {
    const cod = p.code ? await estado.oauthTomar(`ok:${sha(p.code)}`) : null; // uso único: sai do estado ao ser lido
    if (!cod || cod.exp < agora || cod.cliente !== cliente.client_id || cod.marca !== marca) return erroOauth(400, 'invalid_grant');
    if (p.redirect_uri && p.redirect_uri !== cod.uri) return erroOauth(400, 'invalid_grant', 'redirect_uri');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(p.code_verifier || '') || !igual(sha(p.code_verifier), cod.desafio)) {
      return erroOauth(400, 'invalid_grant', 'code_verifier');
    }
    if (!recursoValido(p.resource, url.origin)) return erroOauth(400, 'invalid_target');
    return emitir(estado, cliente.client_id, marca, agora);
  }
  if (p.grant_type === 'refresh_token') {
    const chave = `ot:${sha(p.refresh_token || '')}`;
    const r = await estado.oauthLer(chave);
    if (!r || r.tipo !== 'r' || r.exp < agora || r.cliente !== cliente.client_id || r.marca !== marca) return erroOauth(400, 'invalid_grant');
    await estado.oauthGravar(chave, { ...r, exp: Math.min(r.exp, agora + GRACA_REFRESH) });
    return emitir(estado, cliente.client_id, marca, agora);
  }
  return erroOauth(400, 'unsupported_grant_type');
}

async function revogar(req, c) {
  const p = await lerParametros(req);
  if (p.token) await c.estado.oauthApagar(`ot:${sha(p.token)}`);
  return json(200, {});
}

/* --------------------------------------------------------------------------- MCP */

function contarPalavras(texto) {
  return String(texto)
    .replace(/\[[^\]]*\]/g, ' ')
    .split(/\s+/)
    .filter((p) => /[\p{L}\p{N}]/u.test(p)).length;
}

function tituloDe(texto) {
  const linha = String(texto).split('\n').map((s) => s.trim()).find(Boolean) || '';
  return linha.replace(/^#+\s*/, '').replace(/\*\*|__|`/g, '').slice(0, 120) || 'Sem título';
}

function comTitulo(titulo, texto) {
  const t = String(titulo || '').replace(/\s+/g, ' ').trim();
  const corpo = String(texto).replace(/\r/g, '').trim();
  if (!t || tituloDe(corpo).toLowerCase() === t.toLowerCase()) return corpo;
  return `# ${t}\n\n${corpo}`;
}

const resumoAba = (a) => {
  const palavras = contarPalavras(a.texto);
  return {
    id: a.id,
    titulo: tituloDe(a.texto),
    palavras,
    minutos: Math.round((palavras / 150) * 10) / 10,
    atualizado: new Date(a.atualizado).toISOString(),
  };
};

const resultado = (texto, estruturado) => ({
  content: [{ type: 'text', text: texto }],
  ...(estruturado ? { structuredContent: estruturado } : {}),
});
const falha = (texto) => ({ content: [{ type: 'text', text: texto }], isError: true });

async function chamarFerramenta(nome, args, c) {
  const { estado, agora } = c;
  const a = args && typeof args === 'object' ? args : {};
  if (nome === 'listar_roteiros') {
    const abas = (await estado.abas()).sort((x, y) => x.criado - y.criado).map(resumoAba);
    const linhas = abas.map((r) => `- ${r.titulo} (id ${r.id}, ${r.palavras} palavras, ~${r.minutos} min)`);
    return resultado(abas.length ? linhas.join('\n') : 'Nenhum roteiro ainda.', { roteiros: abas });
  }
  if (nome === 'ler_roteiro') {
    const aba = typeof a.id === 'string' ? await estado.aba(a.id) : null;
    if (!aba) return falha('Roteiro não encontrado. Use listar_roteiros para ver os ids.');
    return resultado(aba.texto, { ...resumoAba(aba), texto: aba.texto });
  }
  if (nome === 'enviar_roteiro' || nome === 'atualizar_roteiro') {
    if (typeof a.texto !== 'string' || !a.texto.trim()) return falha('O texto do roteiro está vazio.');
    if (a.titulo !== undefined && typeof a.titulo !== 'string') return falha('titulo precisa ser texto.');
    const texto = comTitulo(a.titulo, a.texto);
    if (texto.length > MAX_TEXTO) return falha(`Roteiro grande demais: o limite é ${MAX_TEXTO} caracteres.`);
    let id;
    let criado = agora;
    if (nome === 'atualizar_roteiro') {
      const aba = typeof a.id === 'string' ? await estado.aba(a.id) : null;
      if (!aba) return falha('Roteiro não encontrado. Use listar_roteiros para ver os ids.');
      id = aba.id;
      criado = aba.criado;
    } else {
      id = `ia-${randomUUID()}`;
    }
    const r = await estado.salvar(id, texto, criado, agora);
    if (r.status === 409) return falha('O teleprompter chegou ao limite de abas. Peça para a pessoa excluir algumas no app.');
    if (r.status !== 200) return falha('Não foi possível gravar o roteiro.');
    const info = resumoAba({ id, texto, atualizado: r.atualizado });
    const verbo = nome === 'enviar_roteiro' ? 'Roteiro enviado' : 'Roteiro atualizado';
    return resultado(`${verbo}: "${info.titulo}" (id ${id}, ${info.palavras} palavras, ~${info.minutos} min). Aparece no app em poucos segundos.`, info);
  }
  return null;
}

const ERRO_RPC = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });

async function responderMensagem(m, versao, c) {
  if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
    return { status: 400, corpo: ERRO_RPC(m?.id, -32600, 'Invalid Request') };
  }
  if (m.id === undefined || m.id === null) return null; // notificação: nada a responder
  const moderna = versao === MODERNA;
  const ok = (result) => ({
    status: 200,
    corpo: { jsonrpc: '2.0', id: m.id, result: moderna ? { resultType: 'complete', ...result, _meta: { 'io.modelcontextprotocol/serverInfo': SERVIDOR } } : result },
  });
  const params = m.params && typeof m.params === 'object' ? m.params : {};
  switch (m.method) {
    case 'initialize': {
      const pedida = params.protocolVersion;
      return ok({
        protocolVersion: LEGADAS.includes(pedida) ? pedida : LEGADAS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVIDOR,
        instructions: INSTRUCOES,
      });
    }
    case 'server/discover':
      return ok({ supportedVersions: VERSOES, capabilities: { tools: {} }, instructions: INSTRUCOES, ttlMs: 3_600_000, cacheScope: 'public' });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: FERRAMENTAS, ...(moderna ? { ttlMs: 3_600_000, cacheScope: 'public' } : {}) });
    case 'tools/call': {
      if (typeof params.name !== 'string') return { status: 200, corpo: ERRO_RPC(m.id, -32602, 'name obrigatório') };
      const r = await chamarFerramenta(params.name, params.arguments, c);
      if (!r) return { status: 200, corpo: ERRO_RPC(m.id, -32602, `Ferramenta desconhecida: ${params.name}`) };
      return ok(r);
    }
    case 'resources/list':
      return ok({ resources: [] });
    case 'prompts/list':
      return ok({ prompts: [] });
    default:
      return { status: moderna ? 404 : 200, corpo: ERRO_RPC(m.id, -32601, 'Method not found') };
  }
}

async function mcp(req, c) {
  const { estado, agora, url } = c;
  const metadados = `${url.origin}/.well-known/oauth-protected-resource/mcp`;
  const auth = String(req.headers.get('authorization') || '').match(/^Bearer\s+(\S+)$/i);
  const registro = auth ? await estado.oauthLer(`ot:${sha(auth[1])}`) : null;
  if (!registro || registro.tipo !== 'a' || registro.exp < agora || registro.marca !== marcaSenha(c.senhaHash)) {
    const extra = auth ? ', error="invalid_token"' : '';
    return json(401, { erro: 'sem-token' }, { 'WWW-Authenticate': `Bearer resource_metadata="${metadados}", scope="${ESCOPO}"${extra}` });
  }
  if (req.method !== 'POST') return json(405, { erro: 'metodo' }, { Allow: 'POST' });

  let corpo;
  try {
    corpo = JSON.parse(await lerCorpo(req));
  } catch (e) {
    if (e.status) throw e;
    return json(400, ERRO_RPC(null, -32700, 'Parse error'));
  }
  const primeira = Array.isArray(corpo) ? corpo[0] : corpo;
  const cabecalho = req.headers.get('mcp-protocol-version');
  const versao = cabecalho || primeira?.params?._meta?.['io.modelcontextprotocol/protocolVersion'] || '2025-03-26';
  if (!VERSOES.includes(versao) && primeira?.method !== 'initialize') {
    return json(400, ERRO_RPC(primeira?.id, -32022, 'Unsupported protocol version', { supported: VERSOES, requested: versao }));
  }
  const cab = { 'MCP-Protocol-Version': versao };
  if (Array.isArray(corpo)) {
    if (!corpo.length || corpo.length > 20) return json(400, ERRO_RPC(null, -32600, 'Invalid Request'));
    const respostas = (await Promise.all(corpo.map((m) => responderMensagem(m, versao, c)))).filter(Boolean).map((r) => r.corpo);
    return respostas.length ? json(200, respostas, cab) : json(202, null, cab);
  }
  const r = await responderMensagem(corpo, versao, c);
  return r ? json(r.status, r.corpo, cab) : json(202, null, cab);
}

/* -------------------------------------------------------------------- roteamento */

/**
 * Atende as rotas do conector. Devolve null quando o caminho não é dele.
 * c = { url, caminho, estado, segredo, senhaHash, logado, ip, agora }
 */
export async function rotasMcp(req, c) {
  const { caminho, url } = c;
  const origem = url.origin;
  const nossa =
    caminho === '/mcp' || caminho.startsWith('/oauth/') || caminho.startsWith('/.well-known/oauth-') || caminho === '/.well-known/openid-configuration';
  if (!nossa) return null;
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  if (caminho.startsWith('/.well-known/oauth-protected-resource')) {
    return json(200, {
      resource: `${origem}/mcp`,
      authorization_servers: [origem],
      scopes_supported: [ESCOPO],
      bearer_methods_supported: ['header'],
      resource_name: 'Teleprompter',
    });
  }
  if (caminho.startsWith('/.well-known/oauth-authorization-server') || caminho === '/.well-known/openid-configuration') {
    return json(200, {
      issuer: origem,
      authorization_endpoint: `${origem}/oauth/authorize`,
      token_endpoint: `${origem}/oauth/token`,
      registration_endpoint: `${origem}/oauth/register`,
      revocation_endpoint: `${origem}/oauth/revoke`,
      scopes_supported: [ESCOPO],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  }
  if (!c.senhaHash) return json(503, { erro: 'sem-senha' });
  if (caminho === '/oauth/register' && req.method === 'POST') return registrar(req, c.estado, c.ip, c.agora);
  if (caminho === '/oauth/authorize' && (req.method === 'GET' || req.method === 'POST')) return autorizar(req, c);
  if (caminho === '/oauth/token' && req.method === 'POST') return token(req, c);
  if (caminho === '/oauth/revoke' && req.method === 'POST') return revogar(req, c);
  if (caminho === '/mcp') return mcp(req, c);
  return json(404, { erro: 'rota' });
}
