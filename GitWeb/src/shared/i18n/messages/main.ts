// Messages the backend (src-tauri) names and the renderer shows verbatim (errors
// thrown across IPC, update and repo-update statuses). Raw git stderr is never
// translated — only the text the app writes itself.

const ptBR = {
  /** Two sentences the backend names separately, shown as one text. */
  sentences: (first: string, second: string) => `${first}${second}`,
  git: {
    sensitiveBlocked: (paths: string) =>
      `Commit bloqueado: possíveis arquivos sensíveis (segredos, chaves ou tokens) em ${paths}. Tire-os do commit ou mude para "Avisar" em Configurações › Segurança.`,
    cloneUrlStartsWithDash: 'URL inválida: uma URL de repositório não pode começar com "-".',
    cloneUrlNotAllowed:
      'URL inválida: use https://, ssh://, git@host:dono/repo ou um caminho local. Transportes como "ext::" não são aceitos.',
    optionLabel: {
      baseBranch: 'Branch base',
      sourceBranch: 'Branch de origem',
      remoteBranch: 'Branch remota',
      branchName: 'Nome de branch',
      remoteName: 'Nome do remoto',
      newBranchName: 'Novo nome de branch'
    },
    optionLikeValue: (label: string) => `${label} inválido: não pode começar com "-".`,
    upstreamMissing: 'Este repositório não tem o remoto upstream (o original de um fork), ou ele ainda não foi buscado.',
    upstreamNoLocalBranch: (branch: string) => `Não há um branch ${branch} local para receber as novidades do original. Crie-o a partir de upstream/${branch}.`,
    upstreamDiverged: (branch: string, ahead: number, behind: number) =>
      `O seu ${branch} tem ${ahead} commit(s) que o original não tem, e o original tem ${behind} novo(s). Para não misturar sem você ver, o app não juntou os dois: faça o merge de upstream/${branch} no seu ${branch} pelo Histórico ou pelo menu de branches.`,
    gitNotFound: 'Não encontrei o Git. Verifique se ele está instalado e reabra o programa.',
    folderMissing: (path: string) =>
      `A pasta "${path}" não existe mais. Ela pode ter sido movida, renomeada ou apagada.`,
    labels: {
      commitRef: 'Referência de commit',
      stashRef: 'Referência de stash',
      ref: 'Referência',
      defaultBranch: 'Branch padrão',
      branchName: 'Nome de branch'
    },
    undoParentUnavailable:
      'Não foi possível desfazer o commit: o commit anterior não está disponível neste repositório (clone raso ou histórico truncado).',
    noRemote: 'Repositório sem remoto configurado.',
    fetchFailed: 'Falha ao buscar do remoto.',
    noDefaultBranchDetected: 'Não foi possível determinar a branch padrão do remoto.',
    baseBranchNotFound: (branch: string) => `Branch base "${branch}" não encontrada (nem local, nem em origin).`,
    protectedBranch: (branch: string) => `"${branch}" é uma branch protegida e nunca pode ser apagada pelo assistente.`,
    notALocalBranch: (branch: string) => `"${branch}" não é uma branch local deste repositório.`,
    cannotDeleteCurrent: (branch: string) => `"${branch}" é a branch atual — troque de branch antes de apagá-la.`,
    branchNotIntegrated: (branch: string, ahead: number, base: string) =>
      `"${branch}" tem ${ahead} commit(s) que não estão em ${base} — não foi apagada.`,
    deleteBranchFailed: (branch: string) => `Falha ao apagar "${branch}".`,
    branchMovedSinceCheck: (branch: string) => `"${branch}" não foi apagada: ela não está no commit esperado e pode ter commits que só existem aqui. Confira o histórico dela antes de excluir.`,
    behindDefault: (count: number, branch: string) => `${count} commit(s) atrás de origin/${branch}.`,
    noLocalDefaultToAdvance: (branch: string) =>
      ` Não existe uma branch "${branch}" local para avançar — abra o repositório e faça checkout dela, ou um pull na branch atual.`,
    localDefaultDivergedDetail: (branch: string, ahead: number, behind: number) =>
      `"${branch}" local divergiu: ${ahead} commit(s) só seu(s), ${behind} no remoto.`,
    upToDateWith: (branch: string) => `Em dia com origin/${branch}.`,
    noDefaultBranch: 'Sem branch padrão no remoto.',
    noLocalBranch: (branch: string) => `Não existe uma branch "${branch}" local.`,
    compareFailed: (branch: string) => `Não foi possível comparar com origin/${branch}.`,
    alreadyUpToDate: (branch: string) => `"${branch}" já está em dia.`,
    localDefaultDiverged: (branch: string, ahead: number) => `"${branch}" local divergiu (${ahead} commit(s) só seu(s)).`,
    uncommittedChanges: (count: number) => `${count} alteração(ões) local(is) não commitada(s).`,
    pullFfOnlyFailed: 'git pull --ff-only falhou.',
    commitsPulled: (count: number, branch: string) => `${count} commit(s) baixado(s) em "${branch}".`,
    advanceFailed: (branch: string) => `Falha ao avançar "${branch}".`,
    detachedHead: 'HEAD desanexado',
    advancedWhileOnOther: (branch: string, count: number, current: string) =>
      `"${branch}" avançou ${count} commit(s); você continua em "${current}".`,
    divergedMergeFailed: 'A branch local divergiu do remoto e o merge falhou. Resolva os conflitos e tente de novo.',
    divergedRebaseFailed: 'A branch local divergiu do remoto e o rebase falhou. Resolva os conflitos e tente de novo.',
    historyRewritten:
      'Você reescreveu commits que já estavam no remoto (desfazer ou alterar o último commit). Para publicar, é preciso forçar o push — ele substitui no remoto os commits que você reescreveu.',
    pushBranchChanged: (branch: string, current: string | null) => `O push era de "${branch}", mas ${current ? `agora você está em "${current}"` : 'nenhuma branch está selecionada agora'}. Nada foi enviado.`,
    noPushTarget: (branch: string) => `O git não sabe para qual branch do remoto enviar "${branch}". Configure o upstream dela e tente de novo.`,
    leaseRejected:
      'O remoto recebeu commits novos de outra pessoa desde a última busca, então nada foi sobrescrito. Use "Buscar origin", confira o histórico e integre antes de publicar.',
    patchNotUtf8: 'Este trecho está em um arquivo que não é UTF-8, e aplicá-lo assim corromperia os acentos. Prepare ou descarte o arquivo inteiro.',
    fileNotUtf8: (path: string) => `"${path}" não está em UTF-8: gravá-lo por aqui corromperia os acentos. Edite-o em outro programa ou, em um conflito, escolha um dos lados inteiro.`,
    operationBlocksThis: 'Há uma operação em andamento (merge, rebase, cherry-pick ou revert), e isto a perderia ou embaralharia. Conclua ou aborte a operação antes.',
    ignoredWouldOverwrite: (path: string) => `"${path}" está na sua pasta, ignorado pelo Git, e seria substituído por uma versão que vem no histórico. O conteúdo atual não está em nenhum commit: mova-o para fora do repositório e tente de novo.`,
    nothingStashed: 'O Git não guardou nada: as alterações estão só dentro de um submódulo, que o stash não alcança.',
    operationBlocksSync: 'Há uma operação em andamento (merge, rebase, cherry-pick ou revert) e o remoto tem commits novos. Conclua ou aborte a operação antes de sincronizar.',
    rebaseWouldOverwrite: (path: string) => `"${path}" existe na sua pasta sem ser rastreado, mas faz parte dos commits a reorganizar: ele seria sobrescrito e apagado. Mova-o para fora do repositório e tente de novo.`,
    noCommitsYet: 'Este repositório ainda não tem commits.',
    lastCommitChanged: 'O último commit mudou desde a aprovação. Peça de novo para ver o commit atual.',
    commitTargetChanged: 'O repositório mudou desde que o cartão foi montado (outra branch, pull, novo commit ou arquivo alterado). Nada foi commitado nem preparado: peça o commit de novo para ver o estado atual.',
    mergeInProgress: 'Há um merge em andamento. Conclua ou aborte o merge antes de desfazer um commit.',
    noOperationInProgress: 'Não há merge, rebase, cherry-pick nem revert em andamento para abortar.',
    stashMoved: (ref: string) =>
      `Nada foi feito: ${ref} já não é o stash escolhido (outro stash foi criado ou removido nesse meio-tempo). Confira a lista e tente de novo.`,
    nothingToContinue: 'Não há rebase, cherry-pick nem revert em andamento para continuar. Um merge termina com um commit.',
    skipNotEmpty: 'O commit em que a operação parou ainda tem mudanças: pular jogaria fora essas mudanças. Continue em vez de pular.',
    notConflicted: (path: string) => `"${path}" não está em conflito.`,
    lastCommitPublished:
      'O último commit já foi enviado para o remoto. Desfazê-lo exigiria force push, que é um passo manual — não faço isso pelo chat.',
    agentReadGitDir: (path: string) =>
      `"${path}" está dentro de .git/ e não pode ser lido pela IA — o diretório do git guarda credenciais e estado interno.`,
    agentReadSensitive: (path: string) =>
      `${path} parece guardar segredos (verificação de arquivos sensíveis em Configurações › Segurança): o conteúdo não é enviado à IA.`,
    agentReadIgnored: (path: string) =>
      `"${path}" está no .gitignore e não pode ser lido pela IA — arquivos ignorados costumam guardar segredos.`,
    agentReadBinary: (path: string) => `"${path}" parece ser um arquivo binário e não pode ser lido como texto.`,
    agentReadTooLarge: (path: string, megabytes: number) =>
      `"${path}" passa de ${megabytes} MB e é grande demais para a IA ler.`,
    gitignorePatternExists: 'O padrão já existe no .gitignore.',
    gitignorePatternMultiline: 'Padrão inválido para o .gitignore: ele não pode ter quebra de linha.',
    invalidValue: (value: string) => `Valor inválido: "${value}".`,
    gitignoreAdded: (patterns: string) => `Adicionado ao .gitignore: ${patterns}`,
    stopTrackingFailed: 'Falha ao parar o tracking dos arquivos.',
    caseCollisionConflicted: (path: string) =>
      `"${path}" está em conflito de merge. Resolva o conflito antes de unificar os nomes.`,
    caseCollisionGone: (path: string) =>
      `"${path}" não está mais rastreado com outro nome que só muda maiúsculas/minúsculas. Atualize a tela e veja de novo.`,
    caseCollisionNoDiskFile: (path: string) => `"${path}" não existe no disco, então não há conteúdo do disco para manter.`,
    discardTrashFailed: (path: string) =>
      `Não deu para mover "${path}" para a Lixeira (em uso por outro programa, grande demais ou em uma unidade sem Lixeira). O arquivo continua na pasta.`,
    caseCollisionTrashFailed: (path: string) =>
      `Não deu para mover "${path}" para a lixeira, e ele tem alterações que não estão em nenhuma versão. Nada foi apagado do disco.`,
    tagNameInvalid: (name: string) => `Nome de tag inválido: "${name}".`,
    tagExists: (name: string) => `A tag "${name}" já existe.`,
    tagMissing: (name: string) => `A tag "${name}" não existe neste repositório.`,
    rebaseHeadChanged: 'A branch mudou desde que o plano foi montado. Abra o plano de novo para ver os commits atuais.',
    rebaseBlocked: (reason: string) => `Não dá para reorganizar agora: ${reason}`,
    rebasePlanMismatch: 'O plano não corresponde aos commits locais desta branch. Monte o plano de novo.',
    rebaseStepFailed: (summary: string, detail: string) =>
      `A reorganização parou em "${summary}" e foi desfeita; a branch voltou ao estado anterior. Detalhe do git: ${detail}`,
    rebaseBlockReason: {
      detached: 'não há branch em uso (HEAD destacado).',
      dirty: 'há mudanças não commitadas. Faça commit ou stash antes.',
      operationInProgress: 'há um merge, rebase ou cherry-pick em andamento.',
      merges: 'há commits de merge entre os commits locais.',
      root: 'os commits locais começam no primeiro commit do repositório.',
      tooFew: 'é preciso ter pelo menos 2 commits que ainda não foram enviados.',
      tooMany: 'há commits locais demais (mais de 100).'
    } as Record<string, string>
  },
  secrets: {
    encryptionUnavailable: 'A criptografia de segredos do sistema operacional não está disponível neste computador.',
    decryptFailed: (key: string, reason: string) => `Não foi possível descriptografar o segredo "${key}": ${reason}`,
    storeCorrupt: (path: string) => `O arquivo de segredos está corrompido e não foi alterado: ${path}`
  },
  paths: {
    outsideRepo: (path: string) => `O caminho "${path}" fica fora do repositório.`,
    insideGitDir: (path: string) => `"${path}" está dentro de .git/, cujos arquivos internos o app não lê nem altera por aqui.`,
    gitTimedOut: (command: string, seconds: number) => `O comando git ${command} não respondeu em ${seconds} s e foi interrompido.`
  },
  shell: {
    fileNotFound: (path: string) => `Arquivo não encontrado: ${path}`
  },
  network: {
    cancelled: 'Requisição cancelada.',
    where: (origin: string) => ` em ${origin}`,
    localHint:
      ' A porta pode estar aberta e o processo de IA mesmo assim não responder HTTP — reinicie o servidor local e confira a URL nas configurações.',
    remoteHint: ' Verifique a internet, um proxy ou um antivírus que inspecione HTTPS.',
    connectionReset: (where: string, hint: string) => `A conexão${where} foi encerrada (conexão resetada).${hint}`,
    dnsFailed: (where: string) => `Não foi possível resolver o endereço${where}. Verifique a internet e o DNS.`,
    timedOut: (where: string) => `A conexão${where} esgotou o tempo. Tente de novo.`,
    refused: (where: string) =>
      `O servidor${where} recusou a conexão. Confira se o serviço está no ar e a URL nas configurações.`,
    certificate: (where: string) =>
      `Falha na verificação do certificado HTTPS${where}. Um proxy ou antivírus pode estar interceptando a conexão.`,
    failedWithCause: (where: string, cause: string, hint: string) => `Falha de rede${where} (${cause}).${hint}`,
    requestTimedOut: (origin: string, seconds: number) =>
      `A requisição para ${origin} excedeu o tempo limite de ${seconds}s.`,
    bodyTooLarge: (origin: string, megabytes: number) =>
      `A resposta de ${origin} passou de ${megabytes} MB e foi interrompida.`
  },
  ai: {
    protectedBranchBlocked: (branch: string) =>
      `${branch} está protegida nas regras da IA (Configurações › Ações da IA): o assistente não pode commitar, enviar, fazer merge nem reescrever commits nela. Crie outra branch e troque para ela antes.`,
    protectedBranchDeleteBlocked: (branches: string) =>
      `Protegida nas regras da IA (Configurações › Ações da IA), não pode ser apagada pelo assistente: ${branches}. Tire essas branches da lista.`,
    sensitiveOmitted: '[conteúdo sensível omitido pelo OpenGitDesktop]',
    localBaseUrlRequired: 'Configure a URL base para o provedor local nas configurações de IA.',
    invalidBaseUrl: (url: string) => `A URL base "${url}" é inválida: use um endereço http:// ou https:// nas configurações de IA.`,
    listModelsFailed: (status: number) => `Não foi possível listar modelos (HTTP ${status}).`,
    harnessNotFound: (name: string) => `${name} não foi encontrado neste computador. Instale-o ou escolha outro provedor nas configurações de IA.`,
    harnessFailed: (name: string, exitCode: number | null, detail: string) =>
      `${name} terminou com erro${exitCode === null ? '' : ` (código ${exitCode})`}${detail ? `: ${detail}` : '.'}`,
    harnessInvalidModel: 'Nome de modelo inválido: não pode começar com "-".',
    harnessUnsafeDir: (dir: string) =>
      `A pasta ${dir} pertence a outro usuário ou pode ser lida por outros. Apague-a e tente de novo.`,
    harnessNoNativeTools: 'O harness local não recebe ferramentas nativas; use o protocolo em texto.',
    harnessToolDenied: (name: string, actions: string) =>
      `${name} tentou usar uma ferramenta própria (${actions}), que fica bloqueada aqui, e não respondeu. Tente de novo ou escolha outro modelo.`
  },
  publish: {
    hasRemote: 'Este repositório já tem um remoto (origin). Use "Publicar branch" para enviá-lo.',
    initialCommitMessage: 'Commit inicial',
    noCommits: 'Faça o primeiro commit antes de publicar: um repositório sem commits não tem o que enviar.',
    noBranch: 'Não há branch em uso (HEAD destacado). Troque para uma branch antes de publicar.',
    invalidName: 'Nome de repositório inválido. Use letras, números, ".", "-" ou "_".',
    blocked: (paths: string) =>
      `Publicação bloqueada: o histórico local tem possíveis arquivos sensíveis em ${paths}. Publicar envia todos os commits, inclusive os que trazem esses arquivos.`,
    pushFailed: (url: string, reason: string) =>
      `O repositório ${url} foi criado e ligado como origin, mas o envio falhou: ${reason} Tente de novo com "Publicar branch".`
  },
  identity: {
    invalidName: 'Nome inválido: escreva um nome sem os caracteres < e >.',
    invalidEmail: (email: string) => `E-mail inválido: "${email}".`,
    invalidProfile: 'Algum perfil está incompleto: cada um precisa de nome e e-mail válidos.',
    profileNotFound: 'Esse perfil não existe mais. Abra Configurações › Identidade e confira os perfis.'
  },
  diagnostics: {
    unknownFix: 'Essa correção não existe.'
  },
  github: {
    notAuthenticated: (host: string) => `Você não está autenticado em ${host}. Entre com o GitHub e tente de novo.`,
    requestRejected: (status: number) => `GitHub recusou a solicitação (${status}).`,
    checkRunsTruncated: (shown: number, total: number) => `só os primeiros ${shown} de ${total} check runs foram lidos`,
    statusesTruncated: (shown: number, total: number) => `só os primeiros ${shown} de ${total} status do commit foram lidos`,
    listTooLong: (count: number) =>
      `A lista do GitHub passa de ${count} itens, mais do que o app consegue ler de uma vez.`,
    issueIsPullRequest: (number: number) => `#${number} é um pull request, não uma issue. Use as ferramentas de pull request.`,
    ciLogGone: 'O log desse job não está mais disponível (o GitHub apaga logs antigos).',
    workflowYamlError: (reason: string) => `O YAML não está válido: ${reason}.`,
    workflowNotMapping: 'Isto não é um workflow: o arquivo precisa começar com chaves como name:, on: e jobs:.',
    workflowNoTrigger: 'Falta dizer quando o workflow roda, na chave on: (por exemplo, push ou workflow_dispatch).',
    workflowNoJobs: 'Falta dizer o que o workflow faz, na chave jobs:.',
    invitationGone: 'Esse convite não está mais disponível: ele pode ter sido cancelado ou ter expirado. Atualize a lista.',
    collaboratorNotFound: (username: string) =>
      `O GitHub não encontrou ${username}, ou sua conta não pode gerenciar este repositório.`,
    collaboratorsForbidden: (reason: string) =>
      `A organização não liberou a lista de colaboradores para este login. Peça a um administrador da organização para aprovar o app ou, se você entrou com um token, confira o acesso dele. (${reason})`,
    tokenRequired: 'Informe um token.',
    invalidCommit: (sha: string) => `Commit inválido: "${sha}".`,
    invalidLogin: (login: string) => `Login do GitHub inválido: "${login}".`,
    invalidHost: (host: string) => `Host do GitHub inválido: "${host}". Use só o nome, como github.com ou github.empresa.com.`,
    deviceFlowGithubOnly:
      'OAuth Device Flow só é suportado em github.com. Para GitHub Enterprise, use um Personal Access Token.',
    deviceFlowStartFailed: (status: number) => `GitHub respondeu ${status} ao iniciar o login por OAuth.`,
    deviceFlowPollFailed: (status: number, detail: string) =>
      `GitHub respondeu ${status} ao consultar o token${detail ? `: ${detail}` : ''}.`,
    loginExpired: 'Login expirado. Comece de novo.',
    unknownError: 'Erro desconhecido do GitHub.',
    forkSourceNotFound: (name: string) => `O GitHub não encontrou ${name}, ou sua conta não tem acesso a ele.`,
    forkNotReady: (url: string) =>
      `O fork foi criado (${url}), mas o GitHub ainda está copiando o repositório. Espere um pouco e clone pela aba GitHub.`
  },
  updater: {
    releasesUnavailable: (repo: string) =>
      `Não foi possível consultar as releases de ${repo}. Verifique sua conexão e tente de novo.`,
    onlyInstalled: 'Atualizações automáticas só funcionam na versão instalada.'
  }
}

export type MainMessages = typeof ptBR

const en: MainMessages = {
  sentences: (first, second) => `${first}${second}`,
  git: {
    sensitiveBlocked: (paths) =>
      `Commit blocked: possible sensitive files (secrets, keys or tokens) in ${paths}. Take them out of the commit or switch to "Warn" in Settings › Security.`,
    cloneUrlStartsWithDash: 'Invalid URL: a repository URL cannot start with "-".',
    cloneUrlNotAllowed:
      'Invalid URL: use https://, ssh://, git@host:owner/repo or a local path. Transports such as "ext::" are not accepted.',
    optionLabel: {
      baseBranch: 'Base branch',
      sourceBranch: 'Source branch',
      remoteBranch: 'Remote branch',
      branchName: 'Branch name',
      remoteName: 'Remote name',
      newBranchName: 'New branch name'
    },
    optionLikeValue: (label) => `Invalid ${label.toLowerCase()}: it cannot start with "-".`,
    upstreamMissing: "This repository has no upstream remote (a fork's original), or it hasn't been fetched yet.",
    upstreamNoLocalBranch: (branch) => `There is no local ${branch} branch to receive the original's updates. Create it from upstream/${branch}.`,
    upstreamDiverged: (branch, ahead, behind) =>
      `Your ${branch} has ${ahead} commit(s) the original doesn't, and the original has ${behind} new one(s). So nothing gets mixed without you seeing it, the app didn't combine them: merge upstream/${branch} into your ${branch} from History or the branch menu.`,
    gitNotFound: "Couldn't find Git. Make sure it is installed and reopen the app.",
    folderMissing: (path) => `The folder "${path}" no longer exists. It may have been moved, renamed or deleted.`,
    labels: {
      commitRef: 'Commit reference',
      stashRef: 'Stash reference',
      ref: 'Reference',
      defaultBranch: 'Default branch',
      branchName: 'Branch name'
    },
    undoParentUnavailable:
      'Could not undo the commit: the previous commit is not available in this repository (shallow clone or truncated history).',
    noRemote: 'Repository has no remote configured.',
    fetchFailed: 'Failed to fetch from the remote.',
    noDefaultBranchDetected: "Could not determine the remote's default branch.",
    baseBranchNotFound: (branch: string) => `Base branch "${branch}" not found (neither locally nor on origin).`,
    protectedBranch: (branch: string) => `"${branch}" is a protected branch and can never be deleted by the assistant.`,
    notALocalBranch: (branch: string) => `"${branch}" is not a local branch of this repository.`,
    cannotDeleteCurrent: (branch: string) => `"${branch}" is the current branch — switch to another one before deleting it.`,
    branchNotIntegrated: (branch: string, ahead: number, base: string) =>
      `"${branch}" has ${ahead} commit(s) that are not on ${base} — it was not deleted.`,
    deleteBranchFailed: (branch: string) => `Failed to delete "${branch}".`,
    branchMovedSinceCheck: (branch: string) => `"${branch}" was not deleted: it is not at the expected commit and may have commits that exist only here. Check its history before deleting.`,
    behindDefault: (count, branch) => `${count} commit(s) behind origin/${branch}.`,
    noLocalDefaultToAdvance: (branch) =>
      ` There is no local "${branch}" branch to advance — open the repository and check it out, or pull on the current branch.`,
    localDefaultDivergedDetail: (branch, ahead, behind) =>
      `Local "${branch}" has diverged: ${ahead} commit(s) only yours, ${behind} on the remote.`,
    upToDateWith: (branch) => `Up to date with origin/${branch}.`,
    noDefaultBranch: 'No default branch on the remote.',
    noLocalBranch: (branch) => `There is no local "${branch}" branch.`,
    compareFailed: (branch) => `Could not compare with origin/${branch}.`,
    alreadyUpToDate: (branch) => `"${branch}" is already up to date.`,
    localDefaultDiverged: (branch, ahead) => `Local "${branch}" has diverged (${ahead} commit(s) only yours).`,
    uncommittedChanges: (count) => `${count} uncommitted local change(s).`,
    pullFfOnlyFailed: 'git pull --ff-only failed.',
    commitsPulled: (count, branch) => `${count} commit(s) pulled into "${branch}".`,
    advanceFailed: (branch) => `Failed to advance "${branch}".`,
    detachedHead: 'detached HEAD',
    advancedWhileOnOther: (branch, count, current) =>
      `"${branch}" advanced ${count} commit(s); you are still on "${current}".`,
    divergedMergeFailed: 'The local branch diverged from the remote and the merge failed. Resolve the conflicts and try again.',
    divergedRebaseFailed:
      'The local branch diverged from the remote and the rebase failed. Resolve the conflicts and try again.',
    historyRewritten:
      'You rewrote commits that were already on the remote (undo or amend the last commit). To publish, you need to force push — it replaces the commits you rewrote on the remote.',
    pushBranchChanged: (branch, current) => `The push was for "${branch}", but ${current ? `you are now on "${current}"` : 'no branch is checked out now'}. Nothing was sent.`,
    noPushTarget: (branch) => `Git does not know which remote branch "${branch}" goes to. Set its upstream and try again.`,
    leaseRejected:
      'The remote received new commits from someone else since the last fetch, so nothing was overwritten. Use "Fetch origin", check the history and integrate before publishing.',
    patchNotUtf8: 'This hunk is in a file that is not UTF-8, and applying it would corrupt its accented characters. Stage or discard the whole file instead.',
    fileNotUtf8: (path) => `"${path}" is not UTF-8: writing it from here would corrupt its accented characters. Edit it in another program or, in a conflict, keep one whole side.`,
    operationBlocksThis: 'An operation is in progress (merge, rebase, cherry-pick or revert), and this would lose or tangle it. Conclude or abort it first.',
    ignoredWouldOverwrite: (path) => `"${path}" is in your folder, ignored by Git, and would be replaced by a version that comes in the history. What it holds now is in no commit: move it out of the repository and try again.`,
    nothingStashed: 'Git saved nothing: the changes are only inside a submodule, which a stash does not reach.',
    operationBlocksSync: 'An operation is in progress (merge, rebase, cherry-pick or revert) and the remote has new commits. Conclude or abort it before syncing.',
    rebaseWouldOverwrite: (path) => `"${path}" is in your folder untracked, but it is part of the commits to reorganize: it would be overwritten and deleted. Move it out of the repository and try again.`,
    noCommitsYet: 'This repository has no commits yet.',
    lastCommitChanged: 'The last commit changed since it was approved. Ask again to see the current commit.',
    commitTargetChanged: 'The repository changed since the card was built (another branch, a pull, a new commit or an edited file). Nothing was committed or staged: ask for the commit again to see the current state.',
    mergeInProgress: 'A merge is in progress. Finish or abort the merge before undoing a commit.',
    noOperationInProgress: 'No merge, rebase, cherry-pick or revert is in progress to abort.',
    stashMoved: (ref) =>
      `Nothing was done: ${ref} is no longer the chosen stash (another stash was created or removed meanwhile). Check the list and try again.`,
    nothingToContinue: 'No rebase, cherry-pick or revert is in progress to continue. A merge ends with a commit.',
    skipNotEmpty: 'The commit the operation stopped on still has changes: skipping would throw them away. Continue instead of skipping.',
    notConflicted: (path) => `"${path}" is not in conflict.`,
    lastCommitPublished:
      'The last commit was already pushed to the remote. Undoing it would require a force push, which is a manual step — I do not do that from the chat.',
    agentReadGitDir: (path) =>
      `"${path}" is inside .git/ and cannot be read by the AI — the git directory holds credentials and internal state.`,
    agentReadSensitive: (path) =>
      `${path} looks like it holds secrets (sensitive-file check in Settings › Security): its content is not sent to the AI.`,
    agentReadIgnored: (path) =>
      `"${path}" is in .gitignore and cannot be read by the AI — ignored files often hold secrets.`,
    agentReadBinary: (path) => `"${path}" looks like a binary file and cannot be read as text.`,
    agentReadTooLarge: (path, megabytes) => `"${path}" is over ${megabytes} MB, too large for the AI to read.`,
    gitignorePatternExists: 'The pattern already exists in .gitignore.',
    gitignorePatternMultiline: 'Invalid .gitignore pattern: it cannot contain a line break.',
    invalidValue: (value) => `Invalid value: "${value}".`,
    gitignoreAdded: (patterns) => `Added to .gitignore: ${patterns}`,
    stopTrackingFailed: 'Failed to stop tracking the files.',
    caseCollisionConflicted: (path: string) =>
      `"${path}" has a merge conflict. Resolve it before keeping a single name.`,
    caseCollisionGone: (path: string) =>
      `"${path}" is no longer tracked under another name that differs only in letter case. Refresh and look again.`,
    caseCollisionNoDiskFile: (path: string) => `"${path}" is not on disk, so there is no disk content to keep.`,
    discardTrashFailed: (path) =>
      `"${path}" could not be moved to the Trash (in use by another program, too large, or on a drive without one). The file is still in the folder.`,
    caseCollisionTrashFailed: (path: string) =>
      `Could not move "${path}" to the trash, and it has changes that are in no version. Nothing was deleted from disk.`,
    tagNameInvalid: (name) => `Invalid tag name: "${name}".`,
    tagExists: (name) => `The tag "${name}" already exists.`,
    tagMissing: (name) => `The tag "${name}" does not exist in this repository.`,
    rebaseHeadChanged: 'The branch changed since the plan was built. Open the plan again to see the current commits.',
    rebaseBlocked: (reason) => `Cannot reorganize right now: ${reason}`,
    rebasePlanMismatch: 'The plan does not match this branch’s local commits. Build the plan again.',
    rebaseStepFailed: (summary, detail) =>
      `The reorganization stopped at "${summary}" and was rolled back; the branch is as it was. Git said: ${detail}`,
    rebaseBlockReason: {
      detached: 'no branch is checked out (detached HEAD).',
      dirty: 'there are uncommitted changes. Commit or stash them first.',
      operationInProgress: 'a merge, rebase or cherry-pick is in progress.',
      merges: 'there are merge commits among the local commits.',
      root: 'the local commits start at the repository’s first commit.',
      tooFew: 'at least 2 commits that were not pushed yet are needed.',
      tooMany: 'there are too many local commits (more than 100).'
    }
  },
  secrets: {
    encryptionUnavailable: 'OS-level secret encryption is not available on this machine.',
    decryptFailed: (key, reason) => `Failed to decrypt secret "${key}": ${reason}`,
    storeCorrupt: (path) => `The secrets file is corrupted and was left unchanged: ${path}`
  },
  paths: {
    outsideRepo: (path) => `Path "${path}" escapes the repository root.`,
    insideGitDir: (path) => `"${path}" is inside .git/, whose internal files the app does not read or change here.`,
    gitTimedOut: (command, seconds) => `git ${command} timed out after ${seconds}s.`
  },
  shell: {
    fileNotFound: (path) => `File not found: ${path}`
  },
  network: {
    cancelled: 'Request cancelled.',
    where: (origin) => ` at ${origin}`,
    localHint:
      ' The port may be open and the AI process still not answer HTTP — restart the local server and check the URL in the settings.',
    remoteHint: ' Check your internet connection, a proxy, or an antivirus that inspects HTTPS.',
    connectionReset: (where, hint) => `The connection${where} was closed (connection reset).${hint}`,
    dnsFailed: (where) => `Could not resolve the address${where}. Check your internet connection and DNS.`,
    timedOut: (where) => `The connection${where} timed out. Try again.`,
    refused: (where) =>
      `The server${where} refused the connection. Check that the service is running and the URL in the settings.`,
    certificate: (where) =>
      `HTTPS certificate verification failed${where}. A proxy or antivirus may be intercepting the connection.`,
    failedWithCause: (where, cause, hint) => `Network failure${where} (${cause}).${hint}`,
    requestTimedOut: (origin, seconds) => `The request to ${origin} exceeded the ${seconds}s time limit.`,
    bodyTooLarge: (origin, megabytes) => `The response from ${origin} went past ${megabytes} MB and was stopped.`
  },
  ai: {
    protectedBranchBlocked: (branch) =>
      `${branch} is protected in the AI rules (Settings › AI actions): the assistant cannot commit, push, merge into or rewrite commits on it. Create another branch and switch to it first.`,
    protectedBranchDeleteBlocked: (branches) =>
      `Protected in the AI rules (Settings › AI actions), the assistant cannot delete: ${branches}. Leave these branches out of the list.`,
    sensitiveOmitted: '[sensitive content omitted by OpenGitDesktop]',
    localBaseUrlRequired: 'Set the base URL for the local provider in the AI settings.',
    invalidBaseUrl: (url) => `The base URL "${url}" is invalid: use an http:// or https:// address in the AI settings.`,
    listModelsFailed: (status) => `Could not list models (HTTP ${status}).`,
    harnessNotFound: (name) => `${name} was not found on this computer. Install it or pick another provider in the AI settings.`,
    harnessFailed: (name, exitCode, detail) =>
      `${name} exited with an error${exitCode === null ? '' : ` (code ${exitCode})`}${detail ? `: ${detail}` : '.'}`,
    harnessInvalidModel: 'Invalid model name: it cannot start with "-".',
    harnessUnsafeDir: (dir) => `The folder ${dir} belongs to another user or can be read by others. Delete it and try again.`,
    harnessNoNativeTools: 'The local harness takes no native tools; use the text protocol.',
    harnessToolDenied: (name, actions) =>
      `${name} tried to use a tool of its own (${actions}), which is blocked here, and gave no answer. Try again or pick another model.`
  },
  publish: {
    hasRemote: 'This repository already has a remote (origin). Use "Publish branch" to push it.',
    initialCommitMessage: 'Initial commit',
    noCommits: 'Make the first commit before publishing: a repository with no commits has nothing to push.',
    noBranch: 'No branch is checked out (detached HEAD). Switch to a branch before publishing.',
    invalidName: 'Invalid repository name. Use letters, digits, ".", "-" or "_".',
    blocked: (paths) =>
      `Publishing blocked: the local history has possible sensitive files in ${paths}. Publishing pushes every commit, including the ones that carry them.`,
    pushFailed: (url, reason) =>
      `The repository ${url} was created and set as origin, but the push failed: ${reason} Try again with "Publish branch".`
  },
  identity: {
    invalidName: 'Invalid name: write a name without the < and > characters.',
    invalidEmail: (email) => `Invalid e-mail: "${email}".`,
    invalidProfile: 'A profile is incomplete: each one needs a valid name and e-mail.',
    profileNotFound: 'That profile no longer exists. Open Settings › Identity and check the profiles.'
  },
  diagnostics: {
    unknownFix: 'That fix does not exist.'
  },
  github: {
    notAuthenticated: (host) => `You are not signed in to ${host}. Sign in with GitHub and try again.`,
    requestRejected: (status) => `GitHub rejected the request (${status}).`,
    checkRunsTruncated: (shown, total) => `only the first ${shown} of ${total} check runs were read`,
    statusesTruncated: (shown, total) => `only the first ${shown} of ${total} commit statuses were read`,
    listTooLong: (count) =>
      `The GitHub list has more than ${count} items, more than the app can read at once.`,
    issueIsPullRequest: (number) => `#${number} is a pull request, not an issue. Use the pull request tools.`,
    ciLogGone: 'The log of this job is no longer available (GitHub deletes old logs).',
    workflowYamlError: (reason) => `The YAML is not valid: ${reason}.`,
    workflowNotMapping: 'This is not a workflow: the file must start with keys such as name:, on: and jobs:.',
    workflowNoTrigger: 'It does not say when the workflow runs, in the on: key (for example, push or workflow_dispatch).',
    workflowNoJobs: 'It does not say what the workflow does, in the jobs: key.',
    invitationGone: 'This invitation is no longer available: it may have been cancelled or expired. Refresh the list.',
    collaboratorNotFound: (username) => `GitHub could not find ${username}, or your account cannot manage this repository.`,
    collaboratorsForbidden: (reason) =>
      `The organization did not allow this sign-in to read the collaborator list. Ask an organization admin to approve the app or, if you signed in with a token, check its access. (${reason})`,
    tokenRequired: 'Enter a token.',
    invalidCommit: (sha: string) => `Invalid commit: "${sha}".`,
    invalidLogin: (login: string) => `Invalid GitHub login: "${login}".`,
    invalidHost: (host: string) => `Invalid GitHub host: "${host}". Use just the name, such as github.com or github.company.com.`,
    deviceFlowGithubOnly:
      'OAuth Device Flow is only supported on github.com. For GitHub Enterprise, use a Personal Access Token.',
    deviceFlowStartFailed: (status) => `GitHub responded ${status} when starting the OAuth sign-in.`,
    deviceFlowPollFailed: (status, detail) =>
      `GitHub responded ${status} when checking the token${detail ? `: ${detail}` : ''}.`,
    loginExpired: 'Sign-in expired. Start again.',
    unknownError: 'Unknown GitHub error.',
    forkSourceNotFound: (name) => `GitHub couldn't find ${name}, or your account can't see it.`,
    forkNotReady: (url) =>
      `The fork was created (${url}), but GitHub is still copying the repository. Wait a moment and clone it from the GitHub tab.`
  },
  updater: {
    releasesUnavailable: (repo) =>
      `Could not read the releases of ${repo}. Check your connection and try again.`,
    onlyInstalled: 'Automatic updates only work in the installed version.'
  }
}

const es: MainMessages = {
  sentences: (first, second) => `${first}${second}`,
  git: {
    sensitiveBlocked: (paths) =>
      `Commit bloqueado: posibles archivos sensibles (secretos, claves o tokens) en ${paths}. Sácalos del commit o cambia a "Avisar" en Configuración › Seguridad.`,
    cloneUrlStartsWithDash: 'URL no válida: una URL de repositorio no puede empezar con "-".',
    cloneUrlNotAllowed:
      'URL no válida: usa https://, ssh://, git@host:dueño/repo o una ruta local. No se aceptan transportes como "ext::".',
    optionLabel: {
      baseBranch: 'Rama base',
      sourceBranch: 'Rama de origen',
      remoteBranch: 'Rama remota',
      branchName: 'Nombre de rama',
      remoteName: 'Nombre del remoto',
      newBranchName: 'Nuevo nombre de rama'
    },
    optionLikeValue: (label) => `${label} no válido: no puede empezar con "-".`,
    upstreamMissing: 'Este repositorio no tiene el remoto upstream (el original de un fork), o todavía no se descargó.',
    upstreamNoLocalBranch: (branch) => `No hay una rama ${branch} local para recibir las novedades del original. Créala a partir de upstream/${branch}.`,
    upstreamDiverged: (branch, ahead, behind) =>
      `Tu ${branch} tiene ${ahead} commit(s) que el original no tiene, y el original tiene ${behind} nuevo(s). Para no mezclar sin que lo veas, la app no los combinó: haz merge de upstream/${branch} en tu ${branch} desde el Historial o el menú de ramas.`,
    gitNotFound: 'No encontré Git. Comprueba que esté instalado y vuelve a abrir el programa.',
    folderMissing: (path) => `La carpeta "${path}" ya no existe. Puede que se haya movido, renombrado o eliminado.`,
    labels: {
      commitRef: 'Referencia de commit',
      stashRef: 'Referencia de stash',
      ref: 'Referencia',
      defaultBranch: 'Rama predeterminada',
      branchName: 'Nombre de rama'
    },
    undoParentUnavailable:
      'No se pudo deshacer el commit: el commit anterior no está disponible en este repositorio (clon superficial o historial truncado).',
    noRemote: 'El repositorio no tiene un remoto configurado.',
    fetchFailed: 'Error al obtener del remoto.',
    noDefaultBranchDetected: 'No se pudo determinar la rama predeterminada del remoto.',
    baseBranchNotFound: (branch: string) => `Rama base "${branch}" no encontrada (ni local ni en origin).`,
    protectedBranch: (branch: string) => `"${branch}" es una rama protegida y el asistente nunca puede borrarla.`,
    notALocalBranch: (branch: string) => `"${branch}" no es una rama local de este repositorio.`,
    cannotDeleteCurrent: (branch: string) => `"${branch}" es la rama actual — cambia a otra rama antes de borrarla.`,
    branchNotIntegrated: (branch: string, ahead: number, base: string) =>
      `"${branch}" tiene ${ahead} commit(s) que no están en ${base} — no se borró.`,
    deleteBranchFailed: (branch: string) => `No se pudo borrar "${branch}".`,
    branchMovedSinceCheck: (branch: string) => `"${branch}" no se borró: no está en el commit esperado y puede tener commits que solo existen aquí. Revisa su historial antes de borrarla.`,
    behindDefault: (count, branch) => `${count} commit(s) por detrás de origin/${branch}.`,
    noLocalDefaultToAdvance: (branch) =>
      ` No existe una rama "${branch}" local para avanzar — abre el repositorio y haz checkout de ella, o un pull en la rama actual.`,
    localDefaultDivergedDetail: (branch, ahead, behind) =>
      `"${branch}" local divergió: ${ahead} commit(s) solo tuyo(s), ${behind} en el remoto.`,
    upToDateWith: (branch) => `Al día con origin/${branch}.`,
    noDefaultBranch: 'No hay rama predeterminada en el remoto.',
    noLocalBranch: (branch) => `No existe una rama "${branch}" local.`,
    compareFailed: (branch) => `No se pudo comparar con origin/${branch}.`,
    alreadyUpToDate: (branch) => `"${branch}" ya está al día.`,
    localDefaultDiverged: (branch, ahead) => `"${branch}" local divergió (${ahead} commit(s) solo tuyo(s)).`,
    uncommittedChanges: (count) => `${count} cambio(s) local(es) sin commit.`,
    pullFfOnlyFailed: 'git pull --ff-only falló.',
    commitsPulled: (count, branch) => `${count} commit(s) descargado(s) en "${branch}".`,
    advanceFailed: (branch) => `Error al avanzar "${branch}".`,
    detachedHead: 'HEAD desacoplado',
    advancedWhileOnOther: (branch, count, current) =>
      `"${branch}" avanzó ${count} commit(s); sigues en "${current}".`,
    divergedMergeFailed:
      'La rama local divergió del remoto y el merge falló. Resuelve los conflictos e inténtalo de nuevo.',
    divergedRebaseFailed:
      'La rama local divergió del remoto y el rebase falló. Resuelve los conflictos e inténtalo de nuevo.',
    historyRewritten:
      'Reescribiste commits que ya estaban en el remoto (deshacer o modificar el último commit). Para publicar, hay que forzar el push — reemplaza en el remoto los commits que reescribiste.',
    pushBranchChanged: (branch, current) => `El push era de "${branch}", pero ${current ? `ahora estás en "${current}"` : 'ahora no hay ninguna rama seleccionada'}. No se envió nada.`,
    noPushTarget: (branch) => `Git no sabe a qué rama del remoto enviar "${branch}". Configura su upstream e inténtalo de nuevo.`,
    leaseRejected:
      'El remoto recibió commits nuevos de otra persona desde la última búsqueda, así que no se sobrescribió nada. Usa "Obtener origin", revisa el historial e integra antes de publicar.',
    patchNotUtf8: 'Este fragmento está en un archivo que no es UTF-8, y aplicarlo así dañaría los acentos. Prepara o descarta el archivo entero.',
    fileNotUtf8: (path) => `"${path}" no está en UTF-8: guardarlo desde aquí dañaría los acentos. Edítalo en otro programa o, en un conflicto, elige uno de los lados entero.`,
    operationBlocksThis: 'Hay una operación en curso (merge, rebase, cherry-pick o revert), y esto la perdería o la enredaría. Termínala o abórtala antes.',
    ignoredWouldOverwrite: (path) => `"${path}" está en tu carpeta, ignorado por Git, y sería reemplazado por una versión que viene en el historial. Su contenido actual no está en ningún commit: muévelo fuera del repositorio e inténtalo de nuevo.`,
    nothingStashed: 'Git no guardó nada: los cambios están solo dentro de un submódulo, que el stash no alcanza.',
    operationBlocksSync: 'Hay una operación en curso (merge, rebase, cherry-pick o revert) y el remoto tiene commits nuevos. Termínala o abórtala antes de sincronizar.',
    rebaseWouldOverwrite: (path) => `"${path}" existe en tu carpeta sin rastrear, pero forma parte de los commits a reorganizar: se sobrescribiría y se borraría. Muévelo fuera del repositorio e inténtalo de nuevo.`,
    noCommitsYet: 'Este repositorio todavía no tiene commits.',
    lastCommitChanged: 'El último commit cambió desde la aprobación. Pídelo de nuevo para ver el commit actual.',
    commitTargetChanged: 'El repositorio cambió desde que se armó la tarjeta (otra rama, un pull, un commit nuevo o un archivo modificado). No se hizo commit ni se preparó nada: pide el commit de nuevo para ver el estado actual.',
    mergeInProgress: 'Hay un merge en curso. Termina o aborta el merge antes de deshacer un commit.',
    noOperationInProgress: 'No hay merge, rebase, cherry-pick ni revert en curso para abortar.',
    stashMoved: (ref) =>
      `No se hizo nada: ${ref} ya no es el stash elegido (se creó o eliminó otro stash mientras tanto). Revisa la lista e inténtalo de nuevo.`,
    nothingToContinue: 'No hay rebase, cherry-pick ni revert en curso para continuar. Un merge termina con un commit.',
    skipNotEmpty: 'El commit en el que se detuvo la operación todavía tiene cambios: saltarlo los descartaría. Continúa en lugar de saltarlo.',
    notConflicted: (path) => `"${path}" no está en conflicto.`,
    lastCommitPublished:
      'El último commit ya se envió al remoto. Deshacerlo exigiría un force push, que es un paso manual — no lo hago desde el chat.',
    agentReadGitDir: (path) =>
      `"${path}" está dentro de .git/ y la IA no puede leerlo — el directorio de git guarda credenciales y estado interno.`,
    agentReadSensitive: (path) =>
      `${path} parece guardar secretos (verificación de archivos sensibles en Configuración › Seguridad): su contenido no se envía a la IA.`,
    agentReadIgnored: (path) =>
      `"${path}" está en .gitignore y la IA no puede leerlo — los archivos ignorados suelen guardar secretos.`,
    agentReadBinary: (path) => `"${path}" parece ser un archivo binario y no se puede leer como texto.`,
    agentReadTooLarge: (path, megabytes) => `"${path}" supera los ${megabytes} MB y es demasiado grande para que la IA lo lea.`,
    gitignorePatternExists: 'El patrón ya existe en .gitignore.',
    gitignorePatternMultiline: 'Patrón no válido para .gitignore: no puede tener saltos de línea.',
    invalidValue: (value) => `Valor no válido: "${value}".`,
    gitignoreAdded: (patterns) => `Añadido a .gitignore: ${patterns}`,
    stopTrackingFailed: 'Error al dejar de rastrear los archivos.',
    caseCollisionConflicted: (path: string) =>
      `"${path}" tiene un conflicto de merge. Resuélvelo antes de dejar un solo nombre.`,
    caseCollisionGone: (path: string) =>
      `"${path}" ya no está rastreado con otro nombre que solo cambia mayúsculas/minúsculas. Actualiza y vuelve a mirar.`,
    caseCollisionNoDiskFile: (path: string) => `"${path}" no existe en el disco, así que no hay contenido del disco que conservar.`,
    discardTrashFailed: (path) =>
      `No se pudo mover "${path}" a la Papelera (en uso por otro programa, demasiado grande o en una unidad sin Papelera). El archivo sigue en la carpeta.`,
    caseCollisionTrashFailed: (path: string) =>
      `No se pudo mover "${path}" a la papelera, y tiene cambios que no están en ninguna versión. No se borró nada del disco.`,
    tagNameInvalid: (name) => `Nombre de tag no válido: "${name}".`,
    tagExists: (name) => `El tag "${name}" ya existe.`,
    tagMissing: (name) => `El tag "${name}" no existe en este repositorio.`,
    rebaseHeadChanged: 'La rama cambió desde que se armó el plan. Abre el plan de nuevo para ver los commits actuales.',
    rebaseBlocked: (reason) => `No se puede reorganizar ahora: ${reason}`,
    rebasePlanMismatch: 'El plan no corresponde a los commits locales de esta rama. Arma el plan de nuevo.',
    rebaseStepFailed: (summary, detail) =>
      `La reorganización se detuvo en "${summary}" y se deshizo; la rama volvió al estado anterior. Detalle de git: ${detail}`,
    rebaseBlockReason: {
      detached: 'no hay una rama en uso (HEAD separado).',
      dirty: 'hay cambios sin commit. Haz commit o stash antes.',
      operationInProgress: 'hay un merge, rebase o cherry-pick en curso.',
      merges: 'hay commits de merge entre los commits locales.',
      root: 'los commits locales empiezan en el primer commit del repositorio.',
      tooFew: 'hacen falta al menos 2 commits que todavía no se enviaron.',
      tooMany: 'hay demasiados commits locales (más de 100).'
    }
  },
  secrets: {
    encryptionUnavailable: 'El cifrado de secretos del sistema operativo no está disponible en este equipo.',
    decryptFailed: (key, reason) => `No se pudo descifrar el secreto "${key}": ${reason}`,
    storeCorrupt: (path) => `El archivo de secretos está dañado y no se modificó: ${path}`
  },
  paths: {
    outsideRepo: (path) => `La ruta "${path}" queda fuera del repositorio.`,
    insideGitDir: (path) => `"${path}" está dentro de .git/, cuyos archivos internos la app no lee ni modifica por aquí.`,
    gitTimedOut: (command, seconds) => `El comando git ${command} no respondió en ${seconds} s y se interrumpió.`
  },
  shell: {
    fileNotFound: (path) => `Archivo no encontrado: ${path}`
  },
  network: {
    cancelled: 'Solicitud cancelada.',
    where: (origin) => ` en ${origin}`,
    localHint:
      ' El puerto puede estar abierto y aun así el proceso de IA no responder HTTP — reinicia el servidor local y revisa la URL en la configuración.',
    remoteHint: ' Revisa la conexión a internet, un proxy o un antivirus que inspeccione HTTPS.',
    connectionReset: (where, hint) => `La conexión${where} se cerró (conexión restablecida).${hint}`,
    dnsFailed: (where) => `No se pudo resolver la dirección${where}. Revisa la conexión a internet y el DNS.`,
    timedOut: (where) => `La conexión${where} agotó el tiempo de espera. Inténtalo de nuevo.`,
    refused: (where) =>
      `El servidor${where} rechazó la conexión. Comprueba que el servicio esté activo y la URL en la configuración.`,
    certificate: (where) =>
      `Falló la verificación del certificado HTTPS${where}. Un proxy o antivirus puede estar interceptando la conexión.`,
    failedWithCause: (where, cause, hint) => `Fallo de red${where} (${cause}).${hint}`,
    requestTimedOut: (origin, seconds) => `La solicitud a ${origin} superó el tiempo límite de ${seconds}s.`,
    bodyTooLarge: (origin, megabytes) => `La respuesta de ${origin} superó ${megabytes} MB y se interrumpió.`
  },
  ai: {
    protectedBranchBlocked: (branch) =>
      `${branch} está protegida en las reglas de la IA (Configuración › Acciones de la IA): el asistente no puede hacer commit, push, merge ni reescribir commits en ella. Crea otra rama y cambia a ella antes.`,
    protectedBranchDeleteBlocked: (branches) =>
      `Protegida en las reglas de la IA (Configuración › Acciones de la IA), el asistente no puede borrarla: ${branches}. Deja esas ramas fuera de la lista.`,
    sensitiveOmitted: '[contenido sensible omitido por OpenGitDesktop]',
    localBaseUrlRequired: 'Configura la URL base del proveedor local en la configuración de IA.',
    invalidBaseUrl: (url) => `La URL base "${url}" no es válida: usa una dirección http:// o https:// en la configuración de IA.`,
    listModelsFailed: (status) => `No se pudieron listar los modelos (HTTP ${status}).`,
    harnessNotFound: (name) => `${name} no se encontró en este equipo. Instálalo o elige otro proveedor en la configuración de IA.`,
    harnessFailed: (name, exitCode, detail) =>
      `${name} terminó con un error${exitCode === null ? '' : ` (código ${exitCode})`}${detail ? `: ${detail}` : '.'}`,
    harnessInvalidModel: 'Nombre de modelo no válido: no puede empezar con "-".',
    harnessUnsafeDir: (dir) => `La carpeta ${dir} pertenece a otro usuario o la pueden leer otros. Bórrala e inténtalo de nuevo.`,
    harnessNoNativeTools: 'El harness local no recibe herramientas nativas; usa el protocolo de texto.',
    harnessToolDenied: (name, actions) =>
      `${name} intentó usar una herramienta propia (${actions}), que está bloqueada aquí, y no respondió. Inténtalo de nuevo o elige otro modelo.`
  },
  publish: {
    hasRemote: 'Este repositorio ya tiene un remoto (origin). Usa "Publicar rama" para enviarlo.',
    initialCommitMessage: 'Commit inicial',
    noCommits: 'Haz el primer commit antes de publicar: un repositorio sin commits no tiene nada que enviar.',
    noBranch: 'No hay rama en uso (HEAD separado). Cambia a una rama antes de publicar.',
    invalidName: 'Nombre de repositorio no válido. Usa letras, números, ".", "-" o "_".',
    blocked: (paths) =>
      `Publicación bloqueada: el historial local tiene posibles archivos sensibles en ${paths}. Publicar envía todos los commits, incluidos los que traen esos archivos.`,
    pushFailed: (url, reason) =>
      `El repositorio ${url} se creó y quedó como origin, pero el envío falló: ${reason} Inténtalo de nuevo con "Publicar rama".`
  },
  identity: {
    invalidName: 'Nombre no válido: escribe un nombre sin los caracteres < y >.',
    invalidEmail: (email) => `Correo no válido: "${email}".`,
    invalidProfile: 'Algún perfil está incompleto: cada uno necesita un nombre y un correo válidos.',
    profileNotFound: 'Ese perfil ya no existe. Abre Configuración › Identidad y revisa los perfiles.'
  },
  diagnostics: {
    unknownFix: 'Esa corrección no existe.'
  },
  github: {
    notAuthenticated: (host) => `No has iniciado sesión en ${host}. Inicia sesión con GitHub e inténtalo de nuevo.`,
    requestRejected: (status) => `GitHub rechazó la solicitud (${status}).`,
    checkRunsTruncated: (shown, total) => `solo se leyeron los primeros ${shown} de ${total} check runs`,
    statusesTruncated: (shown, total) => `solo se leyeron los primeros ${shown} de ${total} estados del commit`,
    listTooLong: (count) =>
      `La lista de GitHub tiene más de ${count} elementos, más de los que la app puede leer de una vez.`,
    issueIsPullRequest: (number) => `#${number} es un pull request, no una issue. Usa las herramientas de pull request.`,
    ciLogGone: 'El log de ese job ya no está disponible (GitHub borra los logs antiguos).',
    workflowYamlError: (reason) => `El YAML no es válido: ${reason}.`,
    workflowNotMapping: 'Esto no es un workflow: el archivo debe empezar con claves como name:, on: y jobs:.',
    workflowNoTrigger: 'Falta indicar cuándo se ejecuta el workflow, en la clave on: (por ejemplo, push o workflow_dispatch).',
    workflowNoJobs: 'Falta indicar qué hace el workflow, en la clave jobs:.',
    invitationGone: 'Esta invitación ya no está disponible: puede haberse cancelado o caducado. Actualiza la lista.',
    collaboratorNotFound: (username) => `GitHub no encontró a ${username}, o tu cuenta no puede gestionar este repositorio.`,
    collaboratorsForbidden: (reason) =>
      `La organización no permitió a este inicio de sesión leer la lista de colaboradores. Pide a un administrador de la organización que apruebe la app o, si entraste con un token, revisa su acceso. (${reason})`,
    tokenRequired: 'Introduce un token.',
    invalidCommit: (sha: string) => `Commit no válido: "${sha}".`,
    invalidLogin: (login: string) => `Login de GitHub no válido: "${login}".`,
    invalidHost: (host: string) => `Host de GitHub no válido: "${host}". Usa solo el nombre, como github.com o github.empresa.com.`,
    deviceFlowGithubOnly:
      'OAuth Device Flow solo es compatible con github.com. Para GitHub Enterprise, usa un Personal Access Token.',
    deviceFlowStartFailed: (status) => `GitHub respondió ${status} al iniciar el inicio de sesión por OAuth.`,
    deviceFlowPollFailed: (status, detail) =>
      `GitHub respondió ${status} al consultar el token${detail ? `: ${detail}` : ''}.`,
    loginExpired: 'El inicio de sesión expiró. Empieza de nuevo.',
    unknownError: 'Error desconocido de GitHub.',
    forkSourceNotFound: (name) => `GitHub no encontró ${name}, o tu cuenta no tiene acceso.`,
    forkNotReady: (url) =>
      `El fork se creó (${url}), pero GitHub todavía está copiando el repositorio. Espera un poco y clónalo desde la pestaña GitHub.`
  },
  updater: {
    releasesUnavailable: (repo) =>
      `No se pudieron consultar las releases de ${repo}. Revisa tu conexión e inténtalo de nuevo.`,
    onlyInstalled: 'Las actualizaciones automáticas solo funcionan en la versión instalada.'
  }
}

export default { 'pt-BR': ptBR, en, es }
