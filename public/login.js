const form = document.querySelector('#form-login');
const senha = document.querySelector('#senha');
const erro = document.querySelector('#erro');
const botao = document.querySelector('#btn-entrar');

const MENSAGENS = {
  401: 'Senha incorreta.',
  429: 'Muitas tentativas seguidas. Espere alguns minutos e tente de novo.',
  503: 'A senha ainda não foi criada. Abra o link de criação de senha.',
};

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (botao.disabled) return;
  botao.disabled = true;
  botao.textContent = 'Entrando…';
  erro.hidden = true;
  try {
    const res = await fetch('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TP': '1' },
      body: JSON.stringify({ senha: senha.value }),
      credentials: 'same-origin',
    });
    if (res.ok) {
      const volta = new URLSearchParams(location.search).get('volta') || '';
      location.replace(volta.startsWith('/oauth/authorize?') ? volta : '/');
      return;
    }
    erro.textContent = MENSAGENS[res.status] || 'Não foi possível entrar agora. Tente de novo.';
  } catch {
    erro.textContent = 'Sem conexão com o servidor.';
  }
  erro.hidden = false;
  botao.disabled = false;
  botao.textContent = 'Entrar';
  senha.select();
});
