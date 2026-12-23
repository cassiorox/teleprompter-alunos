// Instala ou atualiza o teleprompter na conta da Cloudflare de quem roda. Uso: npm run instalar
// Pode rodar de novo quantas vezes quiser: roteiros, senha e chaves continuam os mesmos.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arquivoEnv = path.join(raiz, '.env');
const pastaTemp = path.join(raiz, '.wrangler');
const wrangler = path.join(raiz, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

const passo = (t) => console.log(`\n== ${t}`);
const sair = (t) => {
  console.error(`\nNão deu certo: ${t}`);
  process.exit(1);
};
const rodar = (args, opcoes = {}) =>
  spawnSync(process.execPath, [wrangler, ...args], { cwd: raiz, stdio: 'inherit', ...opcoes, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', ...opcoes.env } });

if (!fs.existsSync(wrangler)) sair('faltam as dependências. Rode antes: npm install');

passo('1 de 3: conta da Cloudflare');
if (rodar(['whoami', '--json'], { stdio: 'ignore' }).status !== 0) {
  console.log('O navegador vai abrir. Entre na sua conta da Cloudflare e clique em Allow.');
  if (rodar(['login']).status !== 0) sair('o login na Cloudflare não terminou. Rode npm run instalar de novo.');
} else console.log('Já conectada.');

passo('2 de 3: chaves internas');
const env = {};
if (fs.existsSync(arquivoEnv)) {
  for (const l of fs.readFileSync(arquivoEnv, 'utf8').split(/\r?\n/)) {
    const m = l.match(/^([A-Z_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim();
  }
}
const gravarEnv = () => fs.writeFileSync(arquivoEnv, `${Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n')}\n`, { mode: 0o600 });
for (const k of ['SEGREDO', 'ADMIN']) env[k] ||= randomBytes(32).toString('hex');
gravarEnv();
console.log('Guardadas no arquivo .env desta pasta. Não mande esse arquivo para ninguém.');

passo('3 de 3: publicando');
console.log('Se for a sua primeira vez, a Cloudflare pede um nome para o seu endereço workers.dev. Responda y e escolha.');
fs.mkdirSync(pastaTemp, { recursive: true });
const segredos = path.join(pastaTemp, 'segredos.json');
const saida = path.join(pastaTemp, 'saida.ndjson');
fs.rmSync(saida, { force: true });
let publicou;
try {
  const enviar = Object.fromEntries(['SEGREDO', 'ADMIN', 'ASSEMBLYAI_API_KEY', 'DEEPGRAM_API_KEY'].filter((k) => env[k]).map((k) => [k, env[k]]));
  fs.writeFileSync(segredos, JSON.stringify(enviar), { mode: 0o600 });
  publicou = rodar(['deploy', '--secrets-file', segredos], { env: { WRANGLER_OUTPUT_FILE_PATH: saida } }).status === 0;
} finally {
  fs.rmSync(segredos, { force: true });
}
if (!publicou) sair('a Cloudflare recusou a publicação. Leia a mensagem acima, corrija e rode npm run instalar de novo.');

const dominio = fs.readFileSync(path.join(raiz, 'wrangler.jsonc'), 'utf8').match(/^\s*"routes".*?"pattern":\s*"([^"/]+)"/m)?.[1];
const alvos = fs.existsSync(saida)
  ? fs.readFileSync(saida, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).flatMap((e) => (e.type === 'deploy' && e.targets) || [])
  : [];
// o wrangler devolve o endereço só com o nome (teleprompter.conta.workers.dev); aceita também com https://
const workersDev = alvos.map((t) => String(t).match(/^(?:https:\/\/)?([a-z0-9.-]+\.workers\.dev)\/?$/i)?.[1]).find(Boolean);
const url = dominio ? `https://${dominio}` : workersDev ? `https://${workersDev}` : env.URL_PUBLICA;
if (!url) sair('publicou, mas não achei o endereço. Copie o https://...workers.dev que apareceu acima, grave no .env como URL_PUBLICA=endereço e rode npm run link-senha.');
env.URL_PUBLICA = url;
gravarEnv();

// endereço novo leva alguns segundos (às vezes minutos) para existir no mundo todo
process.stdout.write('\nEsperando o endereço ficar no ar');
let link = '';
for (let i = 0; i < 40 && !link; i++) {
  try {
    const res = await fetch(`${url}/admin/link`, { method: 'POST', headers: { Authorization: `Bearer ${env.ADMIN}`, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(8000) });
    if (res.ok) link = (await res.json()).link;
  } catch {
    /* ainda não respondeu */
  }
  if (!link) {
    process.stdout.write('.');
    await new Promise((r) => setTimeout(r, 4000));
  }
}
console.log(`\n\nPronto. Seu teleprompter: ${url}`);
if (link) console.log(`\nCrie ou troque a sua senha neste link (vale 2 horas e funciona uma vez):\n${link}\n`);
else console.log('\nO endereço ainda não respondeu. Espere uns minutos e rode: npm run link-senha\n');
