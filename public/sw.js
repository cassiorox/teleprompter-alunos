// Rede primeiro, cache só quando estiver sem internet: assim uma versão nova nunca fica presa atrás do cache.
// Login, sessão e API nunca passam pelo cache.
const CACHE = 'teleprompter-v7';
const ARQUIVOS = ['estilo.css', 'app.js', 'alinhador.js', 'lista.js', 'camera.js', 'nuvem.js', 'captura.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ARQUIVOS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((chaves) => Promise.all(chaves.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/login' || url.pathname === '/sair' || url.pathname === '/saude' || url.pathname.startsWith('/definir-senha/') || url.pathname.startsWith('/oauth/') || url.pathname === '/mcp') return;
  e.respondWith(
    fetch(req)
      .then((resp) => {
        // a página só entra no cache quando veio de verdade (logado); um redirecionamento para o login não
        if (resp.ok && !resp.redirected) {
          const copia = resp.clone();
          caches.open(CACHE).then((c) => c.put(req, copia));
        }
        return resp;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((m) => m || caches.match('/', { ignoreSearch: true })).then((m) => m || Response.error())),
  );
});
