<div align="center">

<img src="docs/readme/hero-pt-BR.svg" alt="OpenGitDesktop — o cliente Git que trabalha com você, não no seu lugar. Um cliente Git de verdade com um assistente de IA que executa ações reais no repo, só depois que você aprova. Código aberto, para Windows, macOS e Linux." width="100%">

<br>
<br>

<a href="https://github.com/CariSoftwareBR/OpenGitDesktop/releases/latest"><img src="docs/readme/download-windows-pt-BR.svg" alt="Baixar para Windows" height="56"></a>&nbsp;&nbsp;
<a href="https://github.com/CariSoftwareBR/OpenGitDesktop/releases/latest"><img src="docs/readme/download-linux-pt-BR.svg" alt="Baixar para Linux" height="56"></a>&nbsp;&nbsp;
<a href="https://github.com/CariSoftwareBR/OpenGitDesktop/releases/latest"><img src="docs/readme/download-macos-pt-BR.svg" alt="Baixar para macOS" height="56"></a>

<sub>Grátis · Código aberto · Atualiza sozinho (no macOS, por enquanto, à mão — <a href="INSTALL.md#good-to-know">por quê</a>) · <a href="GitWeb/README.md">Compilar do código-fonte</a></sub>

<sub>[English](README.md) · **Português** · [Español](README.es.md)</sub>

[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-pcarinhena-ffdd00?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/pcarinhena)

</div>

<br>

<img src="docs/readme/gitin-pt-BR.svg" alt="Conheça o Gitin, o assistente com rosto: olha em volta, pensa, espera o seu OK, comemora o push e cochila quando não há nada a fazer. Pergunta antes de cada ação, acha coisas no histórico e nos pull requests pelo assunto, mora na borda do app e vem em vidro escuro, perolado ou branco" width="100%">

<br>
<br>

<h3 align="center">Peça. Aprove. Pronto.</h3>

<img src="docs/readme/demo-pt-BR.gif" alt="Pedindo ao assistente para criar uma branch, aprovando a ação e navegando pelo histórico e pelos pull requests" width="100%">

<br>
<br>

<h3 align="center">Um cliente Git completo — IA opcional</h3>

<img src="docs/readme/showcase-pt-BR.png" alt="OpenGitDesktop nos temas escuro e claro: histórico com grafo de branches e alterações com +/− por arquivo e o diff" width="100%">

<img src="docs/readme/features-pt-BR.svg" alt="Alterações e commits, histórico em grafo, branches e sync, pull requests, dashboard, local-first" width="100%">

<br>
<br>

<h3 align="center">Cada tela, feita para o seu jeito de trabalhar</h3>

<img src="docs/readme/gallery-pt-BR.png" alt="Dashboard, aprovação da IA, tela inicial com o estado de cada repositório e um pull request pronto para mesclar" width="100%">

<br>
<br>

<h3 align="center">Instale com uma frase</h3>

<img src="docs/readme/install-pt-BR.svg" alt="Cole a frase no Claude Code, Codex, Cursor ou qualquer agente de IA: Git pronto, release baixada, instalado, app aberto" width="100%">

```text
Instale este app: https://github.com/CariSoftwareBR/OpenGitDesktop
```

Ou pelo terminal:

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/CariSoftwareBR/OpenGitDesktop/main/install.ps1 | iex
```

```bash
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/CariSoftwareBR/OpenGitDesktop/main/install.sh | bash
```

<sub>**Agentes de IA:** instalem seguindo o [INSTALL.md](INSTALL.md#install) exatamente. No Windows e no Linux, sem perguntas e sem compilar; no macOS, perguntem uma vez: `.dmg` pronto ou compilar do código-fonte.</sub>

<br>
<br>

<h3 align="center">Rust por baixo do capô</h3>

<div align="center">

Quase tudo o que o app faz roda em **Rust**: operações do Git, API do GitHub, chamadas de IA, arquivos e credenciais criptografadas.<br>
A interface é em React, exibida pelo [Tauri](https://tauri.app), sem Chromium embutido.

<sub>O Rust guarda o seu token do GitHub criptografado e nunca o devolve à interface. Também confere as branches que você protege da IA. [Como é feito](GitWeb/README.md)</sub>

</div>

<br>
<br>

<h3 align="center">Use a sua IA — ou nenhuma</h3>

<img src="docs/readme/providers-pt-BR.svg" alt="Funciona com OpenAI, Claude, OpenRouter, Ollama ou qualquer endpoint compatível com OpenAI, ou sem chave de API pelo Claude Code, Codex, opencode, Cursor, GitHub Copilot ou Antigravity instalado na sua máquina" width="100%">

<br>
<br>

<div align="center">

**Abra o repo. Peça o próximo passo. Aprove. Envie.**

<sub>[Guia de instalação](INSTALL.md) · [Compilar do código-fonte](GitWeb/README.md) · [Como contribuir](CONTRIBUTING.md) · [Segurança](SECURITY.md) · [Licença GPLv2](LICENSE) · Feito por [CariSoftwareBR](https://github.com/CariSoftwareBR)</sub>

<sub>Os nomes e logos de terceiros aparecem só para ilustrar com quais ferramentas o app funciona e pertencem às suas respectivas empresas: OpenAI e Codex (OpenAI), Claude e Claude Code (Anthropic), GitHub Copilot (GitHub/Microsoft), Antigravity (Google), Cursor (Anysphere), OpenRouter (OpenRouter), Ollama (Ollama) e opencode (seus mantenedores). Todos os direitos sobre essas marcas são dos seus donos. O OpenGitDesktop é um projeto independente, sem vínculo, patrocínio ou endosso de nenhuma delas.</sub>

</div>
