# OpenGitDesktop

**Português** · [English](README.en.md) · [Español](README.es.md)

Cliente Git multiplataforma (Windows, macOS, Linux), inspirado no GitDesktop — a versão WinUI 3 (só Windows) deste mesmo projeto. Este é um app novo e independente; o GitDesktop continua sendo mantido em paralelo, fora deste repositório.

## Stack

| Área | Tecnologia |
|---|---|
| Shell desktop | Tauri 2 (Rust; WebView2 no Windows, WKWebView no macOS, WebKitGTK no Linux) |
| UI | React + TypeScript + Zustand |
| Ícones | lucide-react |
| Build/dev | Vite + Tauri CLI |
| Empacotamento | Tauri bundler (NSIS, dmg, AppImage, deb) |
| Git | Git CLI, executado pelo lado Rust (`src-tauri/src/proc.rs`) |
| GitHub | REST API (pelo cliente HTTP do Rust) + OAuth Device Flow ou PAT, ambos também usados para autenticar o `git` CLI |
| IA | OpenAI, Claude, OpenRouter, Ollama, LM Studio ou endpoint local compatível com OpenAI; sem chave de API, o Claude Code, o Codex, o opencode, o Cursor, o Grok, o GitHub Copilot ou o Antigravity instalado na máquina |
| Credenciais | AES-256-GCM com a chave guardada no cofre do sistema (Credential Manager no Windows, Keychain no macOS, Secret Service no Linux), cifradas em `secrets.json` na pasta de dados do app (`src-tauri/src/secrets.rs`) |

## Requisitos

- Node.js 22.12+ (recomendado: 26, a versão do CI e do `.nvmrc`)
- Rust estável (`rustup`) e os [pré-requisitos do Tauri](https://v2.tauri.app/start/prerequisites/) do seu sistema (no Linux, WebKitGTK 4.1 e `libdbus-1-dev`)
- Git instalado e disponível no `PATH`

## Desenvolvimento

```bash
npm install
npm run dev
```

## Build

```bash
npm run build        # empacota para o sistema atual (src-tauri/target/release/bundle/)
npm run build:win    # Windows (.exe via NSIS)
npm run build:mac    # macOS (.app/.dmg)
npm run build:linux  # Linux (.AppImage/.deb)
npm run build:web    # só a interface (out/renderer), sem empacotar
```

Empacotamento multiplataforma real roda via CI (`.github/workflows/gitweb-build.yml`, matrix Windows/macOS/Linux). O pacote gera também os arquivos da atualização automática, assinados: sem a chave em `TAURI_SIGNING_PRIVATE_KEY` o build falha — para testar sem ela, `npx tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'`.

## Release

**Automático:** todo push em `main`/`master` que altera `GitWeb/` (fora arquivos `.md`, que só mudam a documentação) gera um release **patch** (ex.: 0.1.0 → 0.1.1) depois que lint, typecheck e testes passam: sobe a tag e publica os instaladores (Windows/macOS/Linux) na GitHub Release. Um push cujo último commit traz `[skip release]` não gera release — num merge de PR esse commit é o de merge, que leva o título do PR, então a marcação vai no título. O workflow é `.github/workflows/gitweb-auto-release.yml`.

**Manual** (minor/major, ou forçar um patch):

```bash
npm run release:minor   # ou :major / :patch; "-- --dry-run" só mostra a versão
```

O script (`scripts/tag-release.mjs`) calcula a próxima versão a partir da última tag — a versão do `package.json` fica para trás de propósito — e envia só a tag; o workflow `.github/workflows/gitweb-release.yml` empacota e publica a Release. Exige working tree limpo e `HEAD` igual a `origin/main`.

**Local, só Windows** (quando o CI não puder empacotar): `npm run release:local` — ou o `publicar-release.bat` na raiz do repositório — empacota nesta máquina e publica a Release com o instalador do Windows.

## Estrutura

```text
src-tauri/src/    # backend em Rust — git, API do GitHub, chamadas de IA, credenciais, diálogos, settings
src/
├─ preload/       # window.api — API tipada exposta ao renderer
├─ tauri/         # ponte para o backend: um só comando `ipc`, e as mensagens no idioma do usuário
├─ shared/        # tipos e regras compartilhados entre a interface e o backend
│  └─ i18n/       # idiomas e dicionários de tradução (pt-BR, en, es)
└─ renderer/
   └─ src/
      ├─ views/       # Initial, Changes, History, Stashes, PullRequests, Collaborators, Dashboard, Messages, Settings, About, AiChat, Welcome
      ├─ components/  # SideMenu, TopBar, DiffViewer, ConflictResolver, …
      ├─ store/       # estado global (zustand): repo, pull requests, colaboradores, login do GitHub, mensagens, configurações, IA
      └─ lib/         # github.ts (tipos e leitura de remotes; a API roda em src-tauri/src/github/), ai/ (providers, tools, commit message, skills/)
```

## Funcionalidades

- Abrir, clonar (URL ou login GitHub via OAuth Device Flow/PAT com listagem de repositórios) e criar repositórios; lista de recentes.
- Changes: stage/unstage/discard por arquivo, diff, commit, geração de descrição de commit por IA.
- History: log de commits, arquivos alterados, diff por commit.
- Branches: trocar, criar, mesclar (com editor básico de resolução de conflitos quando houver).
- Stash: criar, aplicar, pop, descartar — conectado à navegação principal.
- Sync: fetch/pull/push/publicar branch adaptativo conforme o estado ahead/behind/upstream.
- Pull Requests: login com OAuth Device Flow (GitHub.com) ou PAT (GitHub.com ou Enterprise), listar, criar, ver arquivos/comentários, mesclar, fechar/reabrir.
- Colaboradores: ver quem tem acesso, convidar por username, cancelar convites, remover pessoas e mudar permissões (em repositórios de organização), direto no app.
- Gitin, o assistente de IA: fica no canto inferior direito do app (clique para abrir, arraste para mudar de lugar; o alfinete fixa o chat ao lado do trabalho) e também na tela inicial, sem repositório aberto, quando a IA está configurada. Tem ferramentas para branches, commits, push/pull/fetch, stash, tags, worktrees, pull requests (listar, buscar, revisar, comentar, mesclar), Mensagens, clone, tema e verificação, fetch e pull em lote nos repositórios recentes; também procura no histórico e nos PRs por assunto. Toda ação que altera algo pede aprovação antes de rodar; as de leitura rodam direto. O modelo pode ser trocado no próprio chat.
- Aparência do Gitin em Configurações › Gitin: vidro escuro, perolado (padrão) ou branco, com cor dos olhos e do corpo e prévia nos temas escuro e claro.
- Boas-vindas no primeiro uso: idioma, tema, pasta de repositórios, GitHub, IA e aparência do Gitin. Só aparece numa instalação sem nada cadastrado.
- Reorganizar repositórios (Configurações): move os repositórios do computador para pasta › conta › repositório, mostra o plano antes, o progresso de cada um e confere se cada pasta chegou inteira.
- Interface, mensagens do processo principal e respostas da IA em português (Brasil), inglês ou espanhol — segue o idioma do sistema por padrão e pode ser trocado na hora em Configurações.
- Tema claro/escuro que segue o sistema ou é escolhido em Configurações (Sistema/Escuro/Claro), e suporte a alto contraste (Windows High Contrast Mode / `prefers-contrast`).

## Autenticação GitHub

OpenGitDesktop oferece dois métodos de login com o GitHub, lado a lado — nenhum substitui o outro:

- **OAuth Device Flow** (padrão, só `github.com`): clica em "Continuar com GitHub", confirma um código de uso único em `github.com/login/device` e o app recebe o token. Requer um OAuth App registrado com Device Flow habilitado, cujo `client_id` fica em `GitWeb/src-tauri/src/github/device_flow.rs` (ou na variável de ambiente `GITWEB_GITHUB_OAUTH_CLIENT_ID` para quem builda a partir do fonte e quiser usar seu próprio OAuth App).
- **Personal Access Token**: obrigatório para GitHub Enterprise Server (Device Flow exigiria um OAuth App próprio por instância), disponível também em `github.com`.

O token resultante — de qualquer um dos dois métodos — é salvo criptografado com a chave do cofre do sistema (`GitWeb/src-tauri/src/credentials.rs`) e usado tanto para as chamadas REST da API quanto para autenticar as operações do `git` CLI (clone/fetch/pull/push) sobre HTTPS, via um `http.extraHeader` aplicado só por invocação (nunca gravado em `.git/config`). Isso elimina a necessidade de configurar separadamente o Git Credential Manager para repositórios GitHub. Remotes SSH continuam usando a configuração SSH do sistema, sem alteração.

### Escopos pedidos

O Device Flow pede `repo` e `workflow`. `repo` dá leitura e escrita em todos os repositórios públicos e privados que a conta alcança — é o menor escopo que o GitHub oferece para um cliente Git de uso geral, já que não existe granularidade por repositório em OAuth Apps. `workflow` é exigido pelo GitHub para enviar commits que alterem arquivos em `.github/workflows/`; sem ele o `git push` é rejeitado nesses casos. A tela de login mostra os dois escopos antes de você autorizar.

### Como o token é isolado

O backend roda em Rust (`GitWeb/src-tauri/src/`), fora da página da interface: o token nunca entra no JavaScript. A página só alcança o backend pelo comando `ipc`, que atende canais de alto nível (commit, push, listar PRs…), sem acesso genérico a arquivos, processos ou rede (`src-tauri/capabilities/default.json`). O `Content-Security-Policy` só deixa a página falar com ela mesma e com o Tauri (`connect-src 'self' ipc:`). A janela nunca mostra uma página que o app não trouxe: o Rust manda qualquer outro endereço para o navegador (`src-tauri/src/lib.rs`), e as permissões do Tauri valem só para a janela do app. O markdown de issues, PRs e IA passa pelo `rehype-sanitize`. As chamadas à API do GitHub ficam em `GitWeb/src-tauri/src/github/`, que lê o token do cofre a cada chamada, e o cofre exposto à interface (`window.api.secrets`) aceita apenas chaves com prefixo `GitWeb/AI/` — as chaves de provedores de IA.

### Nunca digite um código de device flow que você não gerou

O `client_id` é público por natureza do Device Flow — qualquer pessoa pode iniciar um login usando o mesmo
`client_id` (o GitHub CLI tem exatamente a mesma característica). O ataque que isso viabiliza é *device code
phishing*: alguém inicia o fluxo, te manda o código de oito caracteres e pede para você confirmá-lo em
`github.com/login/device`. A tela do GitHub vai mostrar "OpenGitDesktop" normalmente, mas quem recebe o token é o
atacante. Não há como um cliente público impedir isso. A regra é simples: **só digite um código que o próprio
OpenGitDesktop acabou de exibir na sua tela.**

### Sair não revoga a autorização

Sair apaga o token desta máquina, mas a autorização do OAuth App continua ativa na sua conta. Revogá-la pelo app exigiria um *client secret*, que um cliente público de Device Flow não pode guardar. Por isso, depois do logout o app mostra o link para `github.com/settings/connections/applications/<client_id>`, onde você revoga o acesso de verdade.

## Tool-calling

O tool-calling nativo é tratado de forma unificada: schema OpenAI-compatível para OpenAI/OpenRouter/Ollama/LM Studio/local e Anthropic Messages API para Claude. Para providers que rejeitam `tools`, o app cai num fallback textual: as ferramentas vão descritas no prompt e a chamada é lida da resposta.

### Harness local (Claude Code, Codex, opencode, Cursor, Grok, GitHub Copilot, Antigravity)

Se um desses CLIs estiver instalado e logado, o app o encontra (PATH e pastas de instalação comuns, inclusive os shims do npm no Windows; o Grok, só na pasta do instalador oficial) e ele aparece como provedor "(instalado)", sem chave de API nem URL. Cada pedido roda o CLI uma vez no modo não-interativo (`claude -p`, `codex exec`, `opencode run`, `cursor-agent -p`, `grok -p`, `copilot`, `agy -p`), com o prompt pela entrada padrão e a resposta lida do JSON que ele imprime (`GitWeb/src-tauri/src/ai/harness.rs`).

As ferramentas próprias do harness ficam desligadas, e o que mexe no repositório continua passando pelas ferramentas do app e pelos cartões de aprovação, sempre pelo fallback textual. No Codex, alguns modelos insistem nas ferramentas internas e não usam esse protocolo; se o chat disser que a ferramenta está indisponível, troque de modelo.

## Status

Todas as fases planejadas (bootstrap, telas core, stash/conflitos, GitHub+PRs, IA, polish/empacotamento, CI) estão implementadas e passam em `npm run lint`, `npm run typecheck`, `npm test` e `npm run build`. Testado manualmente contra um repositório real.
