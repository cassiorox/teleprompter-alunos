// Testes do Worker rodando de verdade no wrangler dev (workerd local, Durable Object com SQLite em pasta temporária).
// Um serviço de voz falso (AssemblyAI e Deepgram) roda ao lado, para testar a troca de chave sem rede.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, scryptSync, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEGREDO = randomBytes(32).toString('hex');
const ADMIN = randomBytes(32).toString('hex');
const AAI = 'aai' + randomBytes(14).toString('hex');
const DG = 'dg' + randomBytes(19).toString('hex');

function hashDe(senha) {
  const sal = randomBytes(16);
  const chave = scryptSync(senha, sal, 32, { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
  return `scrypt:32768:8:1:${sal.toString('base64url')}:${chave.toString('base64url')}`;
}

function vozFalsa() {
  const srv = http.createServer((req, res) => {
    let corpo = '';
    req.on('data', (d) => (corpo += d));
    req.on('end', () => {
      const json = (st, o) => {
        res.writeHead(st, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      if (req.url === '/v1/token') return req.headers.authorization === AAI ? json(200, { token: 'tok-aai' }) : json(404, { detail: 'Invalid API key' });
      if (req.url === '/v1/auth/grant') return req.headers.authorization === `Token ${DG}` ? json(200, { access_token: 'jwt-dg' }) : json(400, { err_msg: 'Invalid credentials.' });
      json(404, {});
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

async function subir(baseVoz) {
  const dados = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-worker-'));
  const porta = 18000 + Math.floor(Math.random() * 2000);
  const args = ['wrangler', 'dev', '--port', String(porta), '--ip', '127.0.0.1', '--persist-to', dados, '--show-interactive-dev-session=false',
    '--var', `SEGREDO:${SEGREDO}`, '--var', `ADMIN:${ADMIN}`, '--var', `ASSEMBLYAI_BASE:${baseVoz}`, '--var', `DEEPGRAM_BASE:${baseVoz}`];
  const proc = spawn('npx', args, { cwd: RAIZ, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false' } });
  let log = '';
  await new Promise((ok, falha) => {
    const t = setTimeout(() => falha(new Error(`wrangler dev não subiu:\n${log}`)), 60_000);
    const ver = (d) => {
      log += d;
      if (/Ready on/.test(log)) { clearTimeout(t); ok(); }
    };
    proc.stdout.on('data', ver);
    proc.stderr.on('data', ver);
    proc.on('exit', (c) => { clearTimeout(t); falha(new Error(`wrangler saiu (${c}):\n${log}`)); });
    const erro = setInterval(() => { if (/ERROR/.test(log)) { clearInterval(erro); clearTimeout(t); proc.kill('SIGTERM'); falha(new Error(log.slice(-1500))); } }, 200);
    proc.stdout.on('data', () => { if (/Ready on/.test(log)) clearInterval(erro); });
  });
  const base = `http://127.0.0.1:${porta}`;
  const pedir = async (metodo, caminho, { corpo, cookie, cabecalhos = {} } = {}) => {
    const res = await fetch(base + caminho, {
      method: metodo,
      redirect: 'manual',
      headers: { ...(corpo ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), 'X-TP': '1', ...cabecalhos },
      body: corpo ? JSON.stringify(corpo) : undefined,
    });
    const texto = await res.text();
    let json = null;
    try { json = JSON.parse(texto); } catch { /* não é JSON */ }
    return { status: res.status, json, texto, cabecalhos: res.headers };
  };
  const admin = (caminho, corpo) => pedir('POST', caminho, { corpo: corpo || {}, cabecalhos: { Authorization: `Bearer ${ADMIN}` } });
  const fechar = () => new Promise((r) => { proc.once('exit', r); proc.kill('SIGTERM'); });
  return { pedir, admin, fechar, base };
}

const cookieDe = (r) => r.cabecalhos.get('set-cookie').split(';')[0];

test('worker: senha pelo link, sessão, abas, voz, entradas inválidas e bloqueio', { timeout: 180_000 }, async () => {
  const voz = await vozFalsa();
  const s = await subir(`http://127.0.0.1:${voz.address().port}`);
  try {
    // sem senha definida ninguém entra; página manda para o login e a API dá 401
    assert.equal((await s.pedir('POST', '/login', { corpo: { senha: 'qualquer-coisa' } })).status, 503);
    const raiz = await s.pedir('GET', '/');
    assert.equal(raiz.status, 302);
    assert.equal(raiz.cabecalhos.get('location'), '/login');
    assert.equal((await s.pedir('GET', '/api/abas')).status, 401);
    assert.equal((await s.pedir('GET', '/login')).status, 200);
    assert.equal(raiz.cabecalhos.get('x-frame-options'), 'DENY');
    assert.match(raiz.cabecalhos.get('content-security-policy'), /streaming\.assemblyai\.com/);
    assert.match(raiz.cabecalhos.get('content-security-policy'), /media-src 'self' blob:/);
    assert.match(raiz.cabecalhos.get('permissions-policy'), /camera=\(self\)/);
    assert.match((await s.pedir('GET', '/robots.txt')).texto, /Disallow: \//);

    // administração só com o token
    assert.equal((await s.pedir('POST', '/admin/link', { corpo: {} })).status, 401);
    assert.equal((await s.pedir('POST', '/admin/link', { corpo: {}, cabecalhos: { Authorization: 'Bearer errado' } })).status, 401);

    // link de criação: cria a senha, entra logado e só funciona uma vez
    const link = new URL((await s.admin('/admin/link')).json.link).pathname;
    assert.equal((await s.pedir('GET', link)).status, 200);
    assert.equal((await s.pedir('POST', link, { corpo: { senha: 'curta' } })).status, 400);
    const senha = randomBytes(9).toString('base64url');
    const criou = await s.pedir('POST', link, { corpo: { senha } });
    assert.equal(criou.status, 200);
    const c1 = cookieDe(criou);
    assert.match(criou.cabecalhos.get('set-cookie'), /HttpOnly; SameSite=Lax; Max-Age=2592000; Secure/);
    assert.equal((await s.pedir('GET', '/api/abas', { cookie: c1 })).status, 200);
    assert.equal((await s.pedir('GET', link)).status, 410);
    assert.equal((await s.pedir('POST', link, { corpo: { senha: 'outra-senha-qualquer' } })).status, 410);
    const [exp, sig] = link.split('/').pop().split('.');
    assert.equal((await s.pedir('POST', `/definir-senha/${Number(exp) + 1}.${sig}`, { corpo: { senha: 'outra-senha-qualquer' } })).status, 410);

    // importação só com estado vazio
    assert.equal((await s.admin('/admin/importar', { abas: {}, senhaHash: 'x' })).status, 409);

    // login e cookie adulterado
    assert.equal((await s.pedir('POST', '/login', { corpo: { senha } })).status, 200);
    const [cExp, cSig] = c1.split('=')[1].split('.');
    assert.equal((await s.pedir('GET', '/api/abas', { cookie: `tp_s=${Number(cExp) + 999_999}.${cSig}` })).status, 401);
    assert.equal((await s.pedir('GET', '/', { cookie: c1 })).status, 200);
    assert.equal((await s.pedir('GET', '/login', { cookie: c1 })).status, 302);

    // abas: criar, editar, listar só o que mudou, apagar e não ressuscitar
    const a = await s.pedir('PUT', '/api/abas/aba-um-0001', { cookie: c1, corpo: { texto: 'Primeiro roteiro', criado: 100 } });
    assert.equal(a.status, 200);
    const b = await s.pedir('PUT', '/api/abas/aba-dois-0002', { cookie: c1, corpo: { texto: 'Segundo', criado: 200 } });
    assert.ok(b.json.atualizado > a.json.atualizado);
    const tudo = await s.pedir('GET', '/api/abas', { cookie: c1 });
    assert.deepEqual(tudo.json.abas.map((x) => x.texto), ['Primeiro roteiro', 'Segundo']);
    assert.equal(tudo.json.cursor, b.json.atualizado);
    const nada = await s.pedir('GET', `/api/abas?desde=${tudo.json.cursor}`, { cookie: c1 });
    assert.equal(nada.json.abas.length, 0);
    assert.equal(nada.json.ids.length, 2);
    await s.pedir('PUT', '/api/abas/aba-um-0001', { cookie: c1, corpo: { texto: 'Primeiro roteiro, revisado', criado: 999 } });
    const mudou = await s.pedir('GET', `/api/abas?desde=${tudo.json.cursor}`, { cookie: c1 });
    assert.deepEqual(mudou.json.abas.map((x) => [x.id, x.texto, x.criado]), [['aba-um-0001', 'Primeiro roteiro, revisado', 100]]);

    // ordem e fixado: aparecem na próxima leitura, e editar o texto não desfaz a arrumação
    const patch = (id, corpo, extra = {}) => s.pedir('PATCH', `/api/abas/${id}`, { cookie: c1, corpo, ...extra });
    const antes = (await s.pedir('GET', '/api/abas', { cookie: c1 })).json.cursor;
    assert.equal((await patch('aba-um-0001', { ordem: 12.5, fixado: true })).status, 200);
    await s.pedir('PUT', '/api/abas/aba-um-0001', { cookie: c1, corpo: { texto: 'Primeiro roteiro, de novo' } });
    const arrumada = await s.pedir('GET', `/api/abas?desde=${antes}`, { cookie: c1 });
    assert.deepEqual(arrumada.json.abas.map((x) => [x.id, x.texto, x.criado, x.ordem, x.fixado]), [['aba-um-0001', 'Primeiro roteiro, de novo', 100, 12.5, true]]);
    assert.equal((await patch('aba-um-0001', { ordem: null, fixado: false })).status, 200);
    assert.equal((await patch('aba-um-0001', { ordem: 'x', fixado: true })).status, 400);
    assert.equal((await patch('aba-um-0001', { ordem: 1 })).status, 400);
    assert.equal((await patch('aba-nenhuma-9', { ordem: 1, fixado: true })).status, 404);
    assert.equal((await patch('aba-um-0001', { ordem: 1, fixado: true }, { cookie: '' })).status, 401);
    assert.equal((await s.pedir('DELETE', '/api/abas/aba-dois-0002', { cookie: c1 })).status, 200);
    assert.deepEqual((await s.pedir('GET', '/api/abas', { cookie: c1 })).json.ids, ['aba-um-0001']);
    assert.equal((await s.pedir('PUT', '/api/abas/aba-dois-0002', { cookie: c1, corpo: { texto: 'voltei' } })).status, 410);

    // entradas inválidas
    assert.equal((await s.pedir('PUT', '/api/abas/aba-um-0001', { cookie: c1, corpo: { texto: 123 } })).status, 400);
    assert.equal((await s.pedir('PUT', '/api/abas/aba-um-0001', { cookie: c1, corpo: { texto: 'x'.repeat(300_001) } })).status, 400);
    assert.equal((await s.pedir('PUT', '/api/abas/curto', { cookie: c1, corpo: { texto: 'x' } })).status, 404);
    assert.equal((await s.pedir('PUT', '/api/abas/aba-um-0001', { cookie: c1, corpo: { texto: 'x' }, cabecalhos: { 'X-TP': '0' } })).status, 403);
    for (const caminho of ['/../worker/index.js', '/..%2Fworker%2Findex.js', '/wrangler.jsonc', '/index.html', '/definir.html', '/sw.js.bak']) {
      const r = await s.pedir('GET', caminho);
      assert.ok([302, 404].includes(r.status), `${caminho} devolveu ${r.status}`);
      assert.ok(!r.texto.includes('DurableObject'), `${caminho} vazou código do Worker`);
    }
    assert.equal((await s.pedir('GET', '/app.js')).status, 200);

    // voz: sem chave, chave recusada, descoberta do serviço, token sem expor a chave
    assert.equal((await s.pedir('POST', '/api/voz/token')).status, 401);
    assert.deepEqual((await s.pedir('GET', '/api/voz/chave', { cookie: c1 })).json, { configurada: false, provedor: null });
    assert.equal((await s.pedir('POST', '/api/voz/token', { cookie: c1 })).status, 503);
    const ruim = await s.pedir('PUT', '/api/voz/chave', { cookie: c1, corpo: { chave: 'chave-ruim-' + 'x'.repeat(20) } });
    assert.equal(ruim.json.erro, 'chave-recusada');
    const dg = await s.pedir('PUT', '/api/voz/chave', { cookie: c1, corpo: { chave: DG } });
    assert.deepEqual(dg.json, { configurada: true, provedor: 'deepgram' });
    const tok = await s.pedir('POST', '/api/voz/token', { cookie: c1 });
    assert.deepEqual(tok.json, { token: 'jwt-dg', provedor: 'deepgram' });
    assert.ok(!JSON.stringify((await s.pedir('GET', '/api/voz/chave', { cookie: c1 })).json).includes(DG));
    assert.equal((await s.pedir('PUT', '/api/voz/chave', { cookie: c1, corpo: { chave: AAI } })).json.provedor, 'assemblyai');
    assert.equal((await s.pedir('POST', '/api/voz/token', { cookie: c1 })).json.token, 'tok-aai');
    assert.deepEqual((await s.pedir('DELETE', '/api/voz/chave', { cookie: c1 })).json, { configurada: false, provedor: null });

    // link de troca: senha nova derruba as sessões antigas
    const troca = new URL((await s.admin('/admin/link')).json.link).pathname;
    const nova = randomBytes(9).toString('base64url');
    const trocou = await s.pedir('POST', troca, { corpo: { senha: nova } });
    assert.equal(trocou.status, 200);
    assert.equal((await s.pedir('GET', '/api/abas', { cookie: c1 })).status, 401);
    assert.equal((await s.pedir('GET', '/api/abas', { cookie: cookieDe(trocou) })).status, 200);
    assert.equal((await s.pedir('POST', '/login', { corpo: { senha } })).status, 401);

    // cinco senhas erradas bloqueiam o IP por um tempo (a certa também fica barrada)
    for (let i = 0; i < 4; i++) assert.equal((await s.pedir('POST', '/login', { corpo: { senha: 'errada' } })).status, 401);
    assert.equal((await s.pedir('POST', '/login', { corpo: { senha: nova } })).status, 429);
  } finally {
    await s.fechar();
    voz.close();
  }
});

test('worker: importa abas e senha de outra instalação e continua o cursor', { timeout: 120_000 }, async () => {
  const s = await subir('http://127.0.0.1:9');
  try {
    const senha = randomBytes(9).toString('base64url');
    const abas = {
      'aba-velha-001': { texto: 'Roteiro antigo', criado: 1_700_000_000_000, atualizado: 1_763_500_000_000 },
      'aba-velha-002': { texto: 'Outro', criado: 1_700_000_000_001, atualizado: 1_763_500_000_005 },
    };
    const apagadas = { 'aba-morta-003': 1_763_500_000_009 };
    const r = await s.admin('/admin/importar', { abas, apagadas, senhaHash: hashDe(senha) });
    assert.deepEqual(r.json, { ok: true, abas: 2 });
    const c = cookieDe(await s.pedir('POST', '/login', { corpo: { senha } }));
    const l = await s.pedir('GET', '/api/abas', { cookie: c });
    assert.deepEqual(l.json.abas.map((a) => a.texto), ['Roteiro antigo', 'Outro']);
    assert.equal(l.json.cursor, 1_763_500_000_009);
    assert.equal((await s.pedir('PUT', '/api/abas/aba-morta-003', { cookie: c, corpo: { texto: 'x' } })).status, 410);
    assert.equal((await s.admin('/admin/importar', { abas })).status, 409);
  } finally {
    await s.fechar();
  }
});

test('worker: conector de IA (OAuth com PKCE + MCP) cria e atualiza roteiros', { timeout: 180_000 }, async () => {
  const s = await subir('http://127.0.0.1:9');
  const sha = (x) => createHash('sha256').update(x).digest('base64url');
  const form = async (caminho, campos, { cookie, cabecalhos = {} } = {}) => {
    const res = await fetch(s.base + caminho, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}), ...cabecalhos },
      body: new URLSearchParams(campos).toString(),
    });
    const texto = await res.text();
    let json = null;
    try { json = JSON.parse(texto); } catch { /* html */ }
    return { status: res.status, json, texto, cabecalhos: res.headers };
  };
  const VOLTA = 'https://claude.ai/api/mcp/auth_callback';
  try {
    // antes da senha: metadados respondem, o resto não
    // com domínio próprio o wrangler dev troca o host pelo de produção: a origem vem dos metadados
    const prm = await s.pedir('GET', '/.well-known/oauth-protected-resource/mcp');
    const ORIGEM = prm.json.authorization_servers[0];
    assert.match(ORIGEM, /^https?:\/\/[^/]+$/);
    assert.equal(prm.json.resource, `${ORIGEM}/mcp`);
    const as = await s.pedir('GET', '/.well-known/oauth-authorization-server');
    assert.equal(as.json.issuer, ORIGEM);
    assert.equal(as.json.token_endpoint, `${ORIGEM}/oauth/token`);
    assert.deepEqual(as.json.code_challenge_methods_supported, ['S256']);
    assert.equal(as.json.client_id_metadata_document_supported, true);

    const link = new URL((await s.admin('/admin/link')).json.link).pathname;
    const senha = randomBytes(9).toString('base64url');
    const cookie = cookieDe(await s.pedir('POST', link, { corpo: { senha } }));

    // sem token: 401 apontando para os metadados
    const sem = await s.pedir('POST', '/mcp', { corpo: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.equal(sem.status, 401);
    assert.match(sem.cabecalhos.get('www-authenticate'), /resource_metadata=".*\/\.well-known\/oauth-protected-resource\/mcp"/);

    // registro dinâmico
    assert.equal((await s.pedir('POST', '/oauth/register', { corpo: { redirect_uris: ['http://maligno.com/cb'] } })).status, 400);
    const reg = await s.pedir('POST', '/oauth/register', { corpo: { redirect_uris: [VOLTA], client_name: 'Claude', token_endpoint_auth_method: 'none' } });
    assert.equal(reg.status, 201);
    const clientId = reg.json.client_id;
    assert.ok(!reg.json.client_secret);

    const pedirCodigo = async (verifier, state) => {
      const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: VOLTA, code_challenge: sha(verifier), code_challenge_method: 'S256', state, scope: 'roteiros', resource: `${ORIGEM}/mcp` });
      const caminho = `/oauth/authorize?${q}`;
      // sem sessão: vai para o login e volta para a tela de autorização
      const semSessao = await s.pedir('GET', caminho);
      assert.equal(semSessao.status, 302);
      const login = semSessao.cabecalhos.get('location');
      assert.ok(login.startsWith('/login?volta='));
      assert.equal((await s.pedir('GET', login, { cookie })).cabecalhos.get('location'), caminho);
      const tela = await s.pedir('GET', caminho, { cookie });
      assert.equal(tela.status, 200);
      assert.match(tela.texto, /Claude<\/strong> quer acesso/);
      assert.match(tela.cabecalhos.get('content-security-policy'), /form-action 'self' https:\/\/claude\.ai/);
      const campos = Object.fromEntries([...tela.texto.matchAll(/name="([a-z_]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2].replace(/&amp;/g, '&')]));
      return campos;
    };

    // tela adulterada, recusa e PKCE errado
    const v1 = randomBytes(40).toString('base64url');
    const c1 = await pedirCodigo(v1, 'estado-1');
    assert.equal((await form('/oauth/authorize', { ...c1, state: 'outro', decisao: 'autorizar' }, { cookie })).status, 400);
    assert.equal((await form('/oauth/authorize', { ...c1, decisao: 'autorizar' })).status, 400); // sem sessão
    const negou = await form('/oauth/authorize', { ...c1, decisao: 'negar' }, { cookie });
    assert.match(negou.cabecalhos.get('location'), /error=access_denied&state=estado-1/);
    const r1 = await form('/oauth/authorize', { ...c1, decisao: 'autorizar' }, { cookie });
    const cod1 = new URL(r1.cabecalhos.get('location')).searchParams.get('code');
    const errado = await form('/oauth/token', { grant_type: 'authorization_code', code: cod1, code_verifier: randomBytes(40).toString('base64url'), client_id: clientId, redirect_uri: VOLTA });
    assert.equal(errado.json.error, 'invalid_grant');

    // fluxo certo
    const v2 = randomBytes(40).toString('base64url');
    const c2 = await pedirCodigo(v2, 'estado-2');
    const r2 = await form('/oauth/authorize', { ...c2, decisao: 'autorizar' }, { cookie });
    assert.equal(r2.status, 302);
    const volta = new URL(r2.cabecalhos.get('location'));
    assert.equal(volta.origin + volta.pathname, VOLTA);
    assert.equal(volta.searchParams.get('state'), 'estado-2');
    assert.equal(volta.searchParams.get('iss'), ORIGEM);
    const troca = { grant_type: 'authorization_code', code: volta.searchParams.get('code'), code_verifier: v2, client_id: clientId, redirect_uri: VOLTA, resource: `${ORIGEM}/mcp` };
    const tok = await form('/oauth/token', troca);
    assert.equal(tok.status, 200);
    assert.equal(tok.json.token_type, 'Bearer');
    assert.equal((await form('/oauth/token', troca)).json.error, 'invalid_grant'); // código é de uso único

    let acesso = tok.json.access_token;
    let id = 0;
    const rpc = async (method, params, versao) => {
      const r = await s.pedir('POST', '/mcp', {
        corpo: { jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) },
        cabecalhos: { Authorization: `Bearer ${acesso}`, Accept: 'application/json, text/event-stream', ...(versao ? { 'MCP-Protocol-Version': versao } : {}) },
      });
      return r;
    };

    const ini = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teste', version: '1' } });
    assert.equal(ini.json.result.protocolVersion, '2025-06-18');
    assert.match(ini.json.result.instructions, /colchetes/);
    const aviso = await s.pedir('POST', '/mcp', { corpo: { jsonrpc: '2.0', method: 'notifications/initialized' }, cabecalhos: { Authorization: `Bearer ${acesso}` } });
    assert.equal(aviso.status, 202);
    const lista = await rpc('tools/list', null, '2025-06-18');
    assert.deepEqual(lista.json.result.tools.map((t) => t.name), ['listar_roteiros', 'ler_roteiro', 'enviar_roteiro', 'atualizar_roteiro']);

    // enviar aparece no app como aba nova, com o título na primeira linha
    const env = await rpc('tools/call', { name: 'enviar_roteiro', arguments: { titulo: 'Reels de teste', texto: 'Olá, pessoal. [sorrir] Hoje são 3 dicas.' } }, '2025-06-18');
    assert.equal(env.json.result.isError, undefined);
    const novoId = env.json.result.structuredContent.id;
    assert.match(novoId, /^ia-[0-9a-f-]{36}$/);
    assert.equal(env.json.result.structuredContent.palavras, 9); // título + texto, sem a dica
    const abas = await s.pedir('GET', '/api/abas', { cookie });
    assert.equal(abas.json.abas.find((a) => a.id === novoId).texto, '# Reels de teste\n\nOlá, pessoal. [sorrir] Hoje são 3 dicas.');
    const listou = await rpc('tools/call', { name: 'listar_roteiros', arguments: {} }, '2025-06-18');
    assert.equal(listou.json.result.structuredContent.roteiros[0].titulo, 'Reels de teste');
    const leu = await rpc('tools/call', { name: 'ler_roteiro', arguments: { id: novoId } }, '2025-06-18');
    assert.match(leu.json.result.content[0].text, /Hoje são 3 dicas/);
    const atu = await rpc('tools/call', { name: 'atualizar_roteiro', arguments: { id: novoId, texto: '# Reels de teste\n\nVersão dois.' } }, '2025-06-18');
    assert.match(atu.json.result.content[0].text, /Roteiro atualizado/);
    assert.equal((await s.pedir('GET', '/api/abas', { cookie })).json.abas.find((a) => a.id === novoId).texto, '# Reels de teste\n\nVersão dois.');
    assert.equal((await rpc('tools/call', { name: 'ler_roteiro', arguments: { id: 'nao-existe-00' } }, '2025-06-18')).json.result.isError, true);
    assert.equal((await rpc('tools/call', { name: 'enviar_roteiro', arguments: { titulo: 'x', texto: '   ' } }, '2025-06-18')).json.result.isError, true);
    assert.equal((await rpc('tools/call', { name: 'apagar_tudo', arguments: {} }, '2025-06-18')).json.error.code, -32602);

    // versão moderna (sem estado) e versão desconhecida
    const desc = await rpc('server/discover', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } }, '2026-07-28');
    assert.equal(desc.json.result.resultType, 'complete');
    assert.ok(desc.json.result.supportedVersions.includes('2025-11-25'));
    const moderna = await rpc('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } }, '2026-07-28');
    assert.equal(moderna.json.result.tools.length, 4);
    const velha = await rpc('tools/list', null, '1900-01-01');
    assert.equal(velha.status, 400);
    assert.equal(velha.json.error.code, -32022);

    // refresh gira os tokens; desconectar e trocar a senha derrubam o acesso
    const ref = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: tok.json.refresh_token, client_id: clientId });
    assert.equal(ref.status, 200);
    acesso = ref.json.access_token;
    assert.equal((await rpc('ping', null, '2025-06-18')).status, 200);
    assert.equal((await s.admin('/admin/desconectar')).json.ok, true);
    assert.equal((await rpc('ping', null, '2025-06-18')).status, 401);
    assert.equal((await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: ref.json.refresh_token, client_id: clientId })).json.error, 'invalid_grant');

    // cliente confidencial: segredo obrigatório no /oauth/token
    const conf = await s.pedir('POST', '/oauth/register', { corpo: { redirect_uris: [VOLTA], client_name: 'Outro', token_endpoint_auth_method: 'client_secret_post' } });
    assert.ok(conf.json.client_secret);
    assert.equal((await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'x', client_id: conf.json.client_id })).status, 401);
  } finally {
    await s.fechar();
  }
});
