# OpenGitDesktop

[Português](README.md) · [English](README.en.md) · **Español**

Cliente Git multiplataforma (Windows, macOS, Linux), inspirado en GitDesktop — la versión WinUI 3 (solo Windows) de este mismo proyecto. Esta es una app nueva e independiente; GitDesktop se sigue manteniendo en paralelo, fuera de este repositorio.

## Stack

| Área | Tecnología |
|---|---|
| Shell de escritorio | Tauri 2 (Rust; WebView2 en Windows, WKWebView en macOS, WebKitGTK en Linux) |
| UI | React + TypeScript + Zustand |
| Iconos | lucide-react |
| Build/dev | Vite + Tauri CLI |
| Empaquetado | Tauri bundler (NSIS, dmg, AppImage, deb) |
| Git | Git CLI, ejecutado por el lado Rust (`src-tauri/src/proc.rs`) |
| GitHub | REST API (por el cliente HTTP de Rust) + OAuth Device Flow o PAT, ambos usados también para autenticar el `git` CLI |
| IA | OpenAI, Claude, OpenRouter, Ollama, LM Studio o un endpoint local compatible con OpenAI; sin clave de API, Claude Code, Codex, opencode, Cursor, Grok, GitHub Copilot o Antigravity instalado en el equipo |
| Credenciales | AES-256-GCM con la clave guardada en el almacén del sistema (Credential Manager en Windows, Keychain en macOS, Secret Service en Linux), cifradas en `secrets.json` en la carpeta de datos de la app (`src-tauri/src/secrets.rs`) |

## Requisitos

- Node.js 22.12+ (recomendado: 26, la versión del CI y del `.nvmrc`)
- Rust estable (`rustup`) y los [requisitos de Tauri](https://v2.tauri.app/start/prerequisites/) de tu sistema (en Linux, WebKitGTK 4.1 y `libdbus-1-dev`)
- Git instalado y disponible en el `PATH`

## Desarrollo

```bash
npm install
npm run dev
```

## Build

```bash
npm run build        # empaqueta para el sistema actual (src-tauri/target/release/bundle/)
npm run build:win    # Windows (.exe vía NSIS)
npm run build:mac    # macOS (.app/.dmg)
npm run build:linux  # Linux (.AppImage/.deb)
npm run build:web    # solo la interfaz (out/renderer), sin empaquetar
```

El empaquetado multiplataforma real corre en CI (`.github/workflows/gitweb-build.yml`, matriz Windows/macOS/Linux). El paquete genera también los archivos de la actualización automática, firmados: sin la clave en `TAURI_SIGNING_PRIVATE_KEY` el build falla — para probar sin ella, `npx tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'`.

## Release

**Automático:** cada push a `main`/`master` que cambia `GitWeb/` (salvo archivos `.md`, que solo cambian la documentación) genera una release **patch** (ej.: 0.1.0 → 0.1.1) después de que pasan lint, typecheck y tests: sube la tag y publica los instaladores (Windows/macOS/Linux) en la GitHub Release. Un push cuyo último commit lleva `[skip release]` no genera release — en un merge de PR ese commit es el de merge, que lleva el título del PR, así que la marca va en el título. El workflow es `.github/workflows/gitweb-auto-release.yml`.

**Manual** (minor/major, o forzar un patch):

```bash
npm run release:minor   # o :major / :patch; "-- --dry-run" solo muestra la versión
```

El script (`scripts/tag-release.mjs`) calcula la próxima versión a partir de la última tag — la versión del `package.json` se queda atrás a propósito — y envía solo la tag; el workflow `.github/workflows/gitweb-release.yml` empaqueta y publica la Release. Exige working tree limpio y `HEAD` igual a `origin/main`.

**Local, solo Windows** (cuando el CI no puede empaquetar): `npm run release:local` — o el `publicar-release.bat` en la raíz del repositorio — empaqueta en esta máquina y publica la Release con el instalador de Windows.

## Estructura

```text
src-tauri/src/    # backend en Rust — git, API de GitHub, llamadas de IA, credenciales, diálogos, settings
src/
├─ preload/       # window.api — API tipada expuesta al renderer
├─ tauri/         # puente al backend: un solo comando `ipc`, y los mensajes en el idioma del usuario
├─ shared/        # tipos y reglas compartidos entre la interfaz y el backend
│  └─ i18n/       # idiomas y diccionarios de traducción (pt-BR, en, es)
└─ renderer/
   └─ src/
      ├─ views/       # Initial, Changes, History, Stashes, PullRequests, Collaborators, Dashboard, Messages, Settings, About, AiChat, Welcome
      ├─ components/  # SideMenu, TopBar, DiffViewer, ConflictResolver, …
      ├─ store/       # estado global (zustand): repo, pull requests, colaboradores, sesión de GitHub, mensajes, configuración, IA
      └─ lib/         # github.ts (tipos y lectura de remotes; la API corre en src-tauri/src/github/), ai/ (providers, tools, commit message, skills/)
```

## Funcionalidades

- Abrir, clonar (URL o inicio de sesión en GitHub vía OAuth Device Flow/PAT con listado de repositorios) y crear repositorios; lista de recientes.
- Cambios: stage/unstage/descarte por archivo, diff, commit, generación de la descripción del commit por IA.
- Historial: log de commits, archivos modificados, diff por commit.
- Ramas: cambiar, crear, fusionar (con un editor básico de resolución de conflictos cuando hace falta).
- Stash: crear, aplicar, pop, descartar — conectado a la navegación principal.
- Sincronización: fetch/pull/push/publicar rama que se adapta al estado ahead/behind/upstream.
- Pull Requests: inicio de sesión con OAuth Device Flow (GitHub.com) o PAT (GitHub.com o Enterprise), listar, crear, ver archivos/comentarios, fusionar, cerrar/reabrir.
- Colaboradores: ver quién tiene acceso, invitar por usuario, cancelar invitaciones, quitar personas y cambiar permisos (en repositorios de organización), desde la app.
- Gitin, el asistente de IA: vive en la esquina inferior derecha de la app (clic para abrirlo, arrastre para moverlo; el alfiler fija el chat junto a tu trabajo) y también en la pantalla inicial, sin repositorio abierto, cuando la IA está configurada. Tiene herramientas para ramas, commits, push/pull/fetch, stash, tags, worktrees, pull requests (listar, buscar, revisar, comentar, fusionar), Mensajes, clonación, tema y verificación, fetch y pull en lote en los repositorios recientes; también busca en el historial y en los PRs por tema. Toda acción que cambia algo pide aprobación antes de ejecutarse; las de lectura se ejecutan directamente. El modelo se puede cambiar en el propio chat.
- Aspecto de Gitin en Configuración › Gitin: vidrio oscuro, perlado (predeterminado) o blanco, con color de ojos y de cuerpo y vista previa en los temas oscuro y claro.
- Bienvenida en el primer uso: idioma, tema, carpeta de repositorios, GitHub, IA y aspecto de Gitin. Solo aparece en una instalación sin nada configurado.
- Reorganizar repositorios (Configuración): mueve los repositorios del equipo a carpeta › cuenta › repositorio, muestra el plan antes, el progreso de cada uno y comprueba que cada carpeta llegó completa.
- Interfaz, mensajes del proceso principal y respuestas de la IA en portugués (Brasil), inglés o español — sigue el idioma del sistema por defecto y se puede cambiar al instante en Configuración.
- Tema claro/oscuro que sigue al sistema o se elige en Configuración (Sistema/Oscuro/Claro), y soporte de alto contraste (Windows High Contrast Mode / `prefers-contrast`).

## Autenticación con GitHub

OpenGitDesktop ofrece dos métodos de inicio de sesión con GitHub, lado a lado — ninguno sustituye al otro:

- **OAuth Device Flow** (por defecto, solo `github.com`): haces clic en "Continuar con GitHub", confirmas un código de un solo uso en `github.com/login/device` y la app recibe el token. Requiere un OAuth App registrado con Device Flow habilitado, cuyo `client_id` está en `GitWeb/src-tauri/src/github/device_flow.rs` (o en la variable de entorno `GITWEB_GITHUB_OAUTH_CLIENT_ID`, para quien compile desde el código fuente y quiera usar su propio OAuth App).
- **Personal Access Token**: obligatorio para GitHub Enterprise Server (Device Flow exigiría un OAuth App propio por instancia), disponible también en `github.com`.

El token resultante — de cualquiera de los dos métodos — se guarda cifrado con la clave del almacén del sistema (`GitWeb/src-tauri/src/credentials.rs`) y se usa tanto para las llamadas REST de la API como para autenticar las operaciones del `git` CLI (clone/fetch/pull/push) sobre HTTPS, mediante un `http.extraHeader` aplicado solo por invocación (nunca grabado en `.git/config`). Eso elimina la necesidad de configurar aparte el Git Credential Manager para repositorios de GitHub. Los remotes SSH siguen usando la configuración SSH del sistema, sin cambios.

### Scopes solicitados

Device Flow pide `repo` y `workflow`. `repo` da lectura y escritura en todos los repositorios públicos y privados a los que llega la cuenta — es el scope más pequeño que GitHub ofrece para un cliente Git de uso general, ya que los OAuth Apps no tienen granularidad por repositorio. GitHub exige `workflow` para enviar commits que modifiquen archivos en `.github/workflows/`; sin él, el `git push` se rechaza en esos casos. La pantalla de inicio de sesión muestra los dos scopes antes de que autorices.

### Cómo se aísla el token

El backend corre en Rust (`GitWeb/src-tauri/src/`), fuera de la página de la interfaz: el token nunca entra en JavaScript. La página solo alcanza el backend por el comando `ipc`, que atiende canales de alto nivel (commit, push, listar PRs…), sin acceso genérico a archivos, procesos o red (`src-tauri/capabilities/default.json`). El `Content-Security-Policy` solo deja que la página hable consigo misma y con Tauri (`connect-src 'self' ipc:`). La ventana nunca muestra una página que la app no trajo: el lado Rust manda cualquier otra dirección al navegador (`src-tauri/src/lib.rs`), y los permisos de Tauri valen solo para la ventana de la app. El markdown de issues, PRs e IA pasa por `rehype-sanitize`. Las llamadas a la API de GitHub están en `GitWeb/src-tauri/src/github/`, que lee el token del almacén en cada llamada, y el almacén expuesto a la interfaz (`window.api.secrets`) solo acepta claves con el prefijo `GitWeb/AI/` — las claves de los proveedores de IA.

### Nunca escribas un código de device flow que no generaste tú

El `client_id` es público por naturaleza en Device Flow — cualquiera puede iniciar un inicio de sesión con el mismo
`client_id` (GitHub CLI tiene exactamente la misma característica). El ataque que esto permite es el *device code
phishing*: alguien inicia el flujo, te manda el código de ocho caracteres y te pide que lo confirmes en
`github.com/login/device`. La pantalla de GitHub mostrará "OpenGitDesktop" normalmente, pero quien recibe el token es el
atacante. Un cliente público no tiene cómo impedirlo. La regla es simple: **solo escribe un código que el propio
OpenGitDesktop acabe de mostrar en tu pantalla.**

### Cerrar sesión no revoca la autorización

Cerrar sesión borra el token de esta máquina, pero la autorización del OAuth App sigue activa en tu cuenta. Revocarla desde la app exigiría un *client secret*, que un cliente público de Device Flow no puede guardar. Por eso, después de cerrar sesión la app muestra el enlace a `github.com/settings/connections/applications/<client_id>`, donde revocas el acceso de verdad.

## Tool-calling

El tool-calling nativo se trata de forma unificada: schema compatible con OpenAI para OpenAI/OpenRouter/Ollama/LM Studio/local y Anthropic Messages API para Claude. Para los providers que rechazan `tools`, la app recurre a un fallback textual: las herramientas van descritas en el prompt y la llamada se lee de la respuesta.

### Harness local (Claude Code, Codex, opencode, Cursor, Grok, GitHub Copilot, Antigravity)

Si uno de estos CLIs está instalado y con sesión iniciada, la app lo encuentra (PATH y las carpetas de instalación habituales, incluidos los shims de npm en Windows; Grok, solo en la carpeta de su instalador oficial) y aparece como proveedor "(instalado)", sin clave de API ni URL. Cada pedido ejecuta el CLI una vez en modo no interactivo (`claude -p`, `codex exec`, `opencode run`, `cursor-agent -p`, `grok -p`, `copilot`, `agy -p`), con el prompt por la entrada estándar y la respuesta leída del JSON que imprime (`GitWeb/src-tauri/src/ai/harness.rs`).

Las herramientas propias del harness quedan desactivadas: lo que toca el repositorio sigue pasando por las herramientas de la app y sus tarjetas de aprobación, siempre por el fallback textual. En Codex, algunos modelos insisten en sus herramientas internas e ignoran ese protocolo; si el chat dice que la herramienta no está disponible, cambia de modelo.

## Estado

Todas las fases planificadas (bootstrap, pantallas principales, stash/conflictos, GitHub+PRs, IA, pulido/empaquetado, CI) están implementadas y pasan `npm run lint`, `npm run typecheck`, `npm test` y `npm run build`. Probado manualmente con un repositorio real.
