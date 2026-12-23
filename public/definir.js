const form = document.querySelector('#form-login');
const senha = document.querySelector('#senha');
const senha2 = document.querySelector('#senha2');
const erro = document.querySelector('#erro');
const botao = document.querySelector('#btn-entrar');

function avisar(texto) {
  erro.textContent = texto;
  erro.hidden = false;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (botao.disabled) return;
  erro.hidden = true;
  if (senha.value.length < 8) return avisar('A senha precisa ter pelo menos 8 caracteres.');
  if (senha.value !== senha2.value) return avisar('As duas senhas estão diferentes.');
  botao.disabled = true;
  botao.textContent = 'Salvando…';
  try {
    const res = await fetch(location.pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TP': '1' },
      body: JSON.stringify({ senha: senha.value }),
      credentials: 'same-origin',
    });
    if (res.ok) {
      location.replace('/');
      return;
    }
    avisar(res.status === 410 ? 'Este link expirou ou já foi usado. Peça um link novo.' : 'Não foi possível salvar a senha. Tente de novo.');
  } catch {
    avisar('Sem conexão com o servidor.');
  }
  botao.disabled = false;
  botao.textContent = 'Salvar a senha e entrar';
});
