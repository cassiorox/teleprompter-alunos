// Imprime um link de uso único (2 horas) para criar ou trocar a senha do teleprompter pelo navegador.
// Uso: npm run link-senha   (lê ADMIN do .env desta pasta; o mesmo valor está no secret ADMIN do Worker)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = Object.fromEntries(
  fs.readFileSync(path.join(raiz, '.env'), 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.split('=')[0], l.slice(l.indexOf('=') + 1).trim()]),
);
// endereço: URL_PUBLICA do .env ou, na falta, o domínio próprio do wrangler.jsonc
const dominio = fs.readFileSync(path.join(raiz, 'wrangler.jsonc'), 'utf8').match(/"pattern":\s*"([^"/]+)"/)?.[1];
const base = process.env.URL_PUBLICA || env.URL_PUBLICA || (dominio && `https://${dominio}`);
if (!base) {
  console.error('Falta URL_PUBLICA no .env: o endereço do seu teleprompter (npm run instalar preenche sozinho).');
  process.exit(1);
}
const res = await fetch(`${base}/admin/link`, { method: 'POST', headers: { Authorization: `Bearer ${env.ADMIN}`, 'Content-Type': 'application/json' }, body: '{}' });
if (!res.ok) {
  console.error(`falhou: ${res.status} ${await res.text()}`);
  process.exit(1);
}
console.log((await res.json()).link);
