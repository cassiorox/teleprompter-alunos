# Teleprompter

Teleprompter que acompanha a sua voz e grava vídeo com a câmera do celular. Funciona no iPhone, no Android e no
computador, pelo navegador. Você instala na sua própria conta da Cloudflare: os roteiros e a senha são só seus.

![Lista de roteiros com busca, fixados e o editor ao lado](guia/painel.png)

- O texto rola no ritmo da sua fala, ou em velocidade fixa.
- Grava com a câmera com o roteiro perto da lente. O texto não sai no vídeo.
- Painel com busca, roteiros fixados e ordem por arrasto.
- O que você escreve no computador aparece no celular em segundos.

## O que você precisa

| Item | Custo |
| --- | --- |
| Um computador (Mac, Windows ou Linux) para instalar | |
| [Node.js](https://nodejs.org), versão 22 ou mais nova (baixe a "LTS") | Grátis |
| Conta na [Cloudflare](https://dash.cloudflare.com/sign-up), com o e-mail confirmado | O plano grátis basta para uso pessoal |
| Conta na [AssemblyAI](https://www.assemblyai.com) para o texto acompanhar a voz (opcional) | Cobrada por hora de uso. Veja o preço no site deles |

## Instalar

1. Nesta página, clique em **Code > Download ZIP** e descompacte. Prefira uma pasta fácil de achar, como Documentos.
2. Abra o terminal **dentro da pasta**:
   - **Mac:** abra o app Terminal, digite `cd ` (com espaço no fim), arraste a pasta para a janela e aperte Enter.
   - **Windows:** abra a pasta no Explorador, clique na barra de endereço, digite `cmd` e aperte Enter.
3. Rode os dois comandos, um de cada vez:

   ```bash
   npm install
   ```

   ```bash
   npm run instalar
   ```

4. O navegador abre pedindo acesso à sua conta da Cloudflare. Entre e clique em **Allow**.
5. Na primeira vez, o terminal pergunta se você quer registrar um endereço `workers.dev`. Responda `y` e escolha um
   nome, por exemplo o da sua empresa.
6. No fim aparecem o endereço do seu teleprompter e um **link para criar a senha**. Abra o link e crie a sua.

Guarde a pasta: ela serve para atualizar e para trocar a senha. O arquivo `.env` que fica nela tem as chaves da sua
instalação. **Não envie esse arquivo a ninguém nem suba para o GitHub.**

### Com a ajuda do Claude Code

Se você usa o Claude Code, abra-o na pasta e peça:

> Leia o README deste projeto e me ajude a instalar o teleprompter na minha conta da Cloudflare, um passo por vez.
> Não mostre o conteúdo do arquivo .env.

## Colocar no celular

- **iPhone:** abra o endereço no Safari, toque em Compartilhar e em **Adicionar à Tela de Início**.
- **Android:** abra no Chrome, toque nos três pontos e em **Adicionar à tela inicial**.

O ícone pede a senha uma vez, mesmo que você já tenha entrado pelo navegador.

## Ligar o acompanhamento por voz

1. Crie a conta na AssemblyAI e copie a sua chave de API (API key).
2. No teleprompter, abra um roteiro, toque em **Começar a ler** e em **Ajustes**.
3. Cole a chave em **Chave do serviço de voz** e toque em **Salvar**.

Sem a chave, a leitura comum usa o reconhecimento de voz do próprio aparelho, que é menos preciso. A gravação com câmera
rola em velocidade fixa, que você regula em Ajustes.

## Usar

**Escrever.** Toque em **Novo roteiro** e cole o texto. A primeira linha vira o nome na lista. Use `# ` no começo da linha
para um título e `[colchetes]` para lembretes, como `[pausa]`: eles aparecem em amarelo, e a voz não precisa lê-los.

**Organizar.** O alfinete coloca o roteiro em "Gravar primeiro". Os dois tracinhos à esquerda servem para arrastar. A busca
procura no texto inteiro.

**Gravar.** Toque em **Gravar com câmera**, permita câmera e microfone e aperte o botão vermelho. Depois da contagem, leia.
Aperte de novo para parar, assista e salve:

- **iPhone:** **Salvar ou compartilhar > Salvar Vídeo**. Vai para o app Fotos.
- **Android e computador:** **Salvar vídeo**. Vai para os downloads.

Salve antes de fechar: o vídeo só existe naquele aparelho até você salvar.

**Ler em um vidro de teleprompter.** Em **Começar a ler > Ajustes** há espelhamento e giro da tela.

## Resolver problemas

| O que acontece | O que fazer |
| --- | --- |
| `npm` não é reconhecido | Instale o Node.js, feche o terminal e abra de novo |
| `package.json` não encontrado | O terminal está na pasta errada. Refaça o passo 2 |
| O link da senha expirou, ou você esqueceu a senha | Rode `npm run link-senha` na pasta |
| O endereço não abre logo depois de instalar | Espere alguns minutos: endereço novo demora a aparecer |
| Câmera ou microfone bloqueados | Libere os dois para o site nos ajustes do navegador e recarregue |
| A câmera não abre pelo ícone no iPhone | Abra pelo Safari |
| O texto não acompanha a voz | Confira a chave em Ajustes e a internet |

## Atualizar

Baixe o ZIP novo, copie o arquivo `.env` da pasta antiga para a nova e rode `npm install` e `npm run instalar`. Roteiros e
senha continuam como estavam. O `.env` começa com ponto e pode estar oculto: no Mac, aperte Cmd+Shift+. para ver.

## Privacidade

- O vídeo fica no seu aparelho e não é enviado para nenhum servidor.
- Os roteiros ficam na sua conta da Cloudflare.
- Com a chave de voz ligada, o áudio vai do seu aparelho direto para a AssemblyAI enquanto você lê.

## Para quem programa

HTML, CSS e JavaScript puros em `public/`, um Worker em `worker/` e um Durable Object com SQLite para os dados. Testes:
`npm test`. Há também um servidor MCP em `/mcp`, para o Claude e outros assistentes enviarem roteiros: adicione
`https://seu-endereço/mcp` como conector personalizado e entre com a senha do teleprompter.

Licença [MIT](LICENSE).
