# ⚜️ Ágio Dourado

Loja clandestina e mural de contratos com estética **Dark Fantasy / Terror Investigativo** para mesas de RPG, usando **Node.js + Express + SQLite** (`node:sqlite` nativo no Node 24, banco em arquivo único `agio_dourado.db`).

## Instalação e Inicialização

```bash
npm install
node server.js
```

Acesse em: `http://localhost:3000`

### Contas iniciais
- **Mestre (Admin):** `mestre` / `admin123` *(pode ser alterada no Painel do Mestre > Configurações ou via variáveis `ADMIN_USER` e `ADMIN_PASS`)*
- **Jogador de exemplo:** `investigador` / `123456`

## Onde colocar os áudios

Coloque os arquivos `.mp3` na pasta `public/audio/` com estes nomes exatos:

- `compra.mp3` — ao finalizar compra com sucesso
- `erro_esgotado.mp3` — ao clicar em item indisponível/esgotado
- `remover_carrinho.mp3` — ao remover item da sacola
- `notificacao_divina.mp3` — quando a notificação dourada do mercador aparecer
- `hover.mp3` — ao passar o mouse em botões e cards
- `click.mp3` — cliques gerais na interface
- `musica_ambiente.mp3` — música ambiente em loop

*(Se algum arquivo ainda não estiver presente, a aplicação ignora o erro silenciosamente.)*

## Uploads e Banco de Dados
- Imagens enviadas pelo Mestre são salvas em `public/uploads/`.
- Cada item aceita até três imagens; no cadastro ou edição, o Mestre escolhe a proporção quadrada (1:1) ou retrato (9:16). As imagens originais são mantidas e exibidas por completo, sem recorte. Itens com mais de uma imagem exibem um carrossel próprio.
- Ao editar um item sem selecionar novas imagens, a galeria atual é mantida.
- Todos os dados (usuários, sessões, tags, itens, compras, contratos) ficam em `agio_dourado.db`.

## Abrir para os jogadores via internet (Cloudflare Tunnel)

Com o servidor rodando em `http://localhost:3000`, execute em outro terminal:

```bash
npx cloudflared tunnel --url http://localhost:3000
```

Copie a URL `https://*.trycloudflare.com` exibida no terminal e envie aos jogadores.
