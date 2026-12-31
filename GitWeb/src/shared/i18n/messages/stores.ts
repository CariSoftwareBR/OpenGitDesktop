// Messages raised by renderer stores and helper libraries (errors, notices, diff placeholders).
const ptBR = {
  notARepo: (path: string) => `"${path}" não é um repositório git.`,
  untrackedFolder: '(pasta não rastreada — use o menu de contexto para ignorá-la ou adicione seus arquivos)',
  fileTruncated: '… (arquivo truncado)',
  diffTooLarge: '(diferença grande demais para mostrar aqui)',
  emptyNewFile: '(arquivo novo vazio)',
  pushFailedAfterCommit: (error: string) => `Commit criado, mas o push falhou: ${error}`,
  protectedBranchBlocked: (branch: string, requiresPullRequest: boolean, checks: string) => {
    const reasons =
      requiresPullRequest && checks
        ? `exigem pull request e os checks ${checks}`
        : requiresPullRequest
          ? 'exigem pull request'
          : `exigem que os checks ${checks} passem antes`
    return `"${branch}" não aceita commit direto: as regras do repositório no GitHub ${reasons}, então o push seria recusado. Crie uma branch para estas alterações (elas vão junto), faça o commit nela e abra um pull request.`
  },
  fileChangedSinceDiff: 'O arquivo mudou desde que o diff foi exibido. Confira o diff atualizado e tente de novo.',
  cannotReadHunks: 'Não foi possível ler os hunks deste diff.',
  invalidHunk: 'Hunk inválido.',
  pullFailed: 'git pull falhou.',
  mergeFailed: (branch: string) => `git merge ${branch} falhou.`,
  mergeConflicts: 'Merge com conflitos. Resolva os arquivos marcados em Alterações antes de continuar.',
  revertConflicts: 'A reversão gerou conflitos. Resolva os arquivos em Alterações e conclua com o commit.',
  revertFailed: 'git revert falhou.',
  noBranchToPublish: 'Nenhuma branch atual para publicar.',
  commitsLeftBehind: (hash: string) =>
    `A branch foi trocada, mas os commits feitos fora de qualquer branch ficaram para trás. Para recuperá-los, crie uma branch a partir de ${hash}.`,
  pullConflicts: 'Pull com conflitos. Resolva os arquivos marcados em Alterações antes de continuar.',
  prNoLongerOpen: (n: number, state: string) => `A pull request #${n} não está mais aberta (estado atual: ${state}).`,
  prHeadMoved: (n: number) =>
    `A pull request #${n} recebeu commits novos desde que foi aberta aqui. Os arquivos foram recarregados: revise-os e tente de novo.`,
  prBaseMoved: (n: number, base: string) => `A pull request #${n} agora aponta para ${base}. Nada foi mesclado: confira e tente de novo.`,
  prStateClosed: 'fechada',
  prMerged: (n: number, title: string) => `Pull request #${n} "${title}" mesclada com sucesso.`,
  prClosed: (n: number, title: string) => `Pull request #${n} "${title}" fechada.`,
  prReopened: (n: number, title: string) => `Pull request #${n} "${title}" reaberta.`,

  aiPing: 'Responda apenas "ok".',
  actionCancelled: 'Ação cancelada pelo usuário.',
  actionRepoChanged: (repoPath: string) =>
    `Não executado: esta ação foi preparada para o repositório ${repoPath}, e outro está aberto agora. Abra-o de novo e peça a ação outra vez.`,
  tooManyToolRounds: (n: number) =>
    `A IA encadeou ${n} rodadas de ferramentas sem concluir. Envie uma nova mensagem para continuar.`,
  noResult: '(sem resultado)',
  aiAnswerCut: 'A resposta da IA foi cortada no limite de tamanho e não foi usada pela metade. Tente de novo com um pedido menor.',
  malformedToolCall: 'A IA tentou usar uma ferramenta, mas a chamada veio malformada e não foi executada. Peça de novo.',

  branchStartsWithDash: 'O nome não pode começar com "-".',
  branchIsAt: 'O nome não pode ser só "@".',
  branchControlChars: 'O nome não pode conter ~ ^ : ? * [ \\ nem caracteres de controle.',
  branchDoubleDot: 'O nome não pode conter "..".',
  branchAtBrace: 'O nome não pode conter "@{".',
  branchDoubleSlash: 'O nome não pode conter "//".',
  branchSlashEdge: 'O nome não pode começar nem terminar com "/".',
  branchEndsWithDot: 'O nome não pode terminar com ".".',
  branchPartDot: 'Nenhuma parte do nome pode começar com ".".',
  branchPartLock: 'Nenhuma parte do nome pode terminar com ".lock".',
  branchExists: (name: string) => `Já existe uma branch "${name}".`,

  conflictBlockUnresolved: (id: number) => `Bloco de conflito #${id} não foi resolvido pela IA.`,
  aiNoResolution: 'A IA não retornou uma resolução de conflito válida.',
  aiMissingBlocks: 'A IA não resolveu todos os blocos de conflito.',
  aiCustomEmpty: (id: number) => `A IA indicou uma resolução "custom" sem conteúdo para o bloco #${id}.`,
  aiStillHasMarkers: (id: number) => `A resolução da IA para o bloco #${id} ainda contém marcadores de conflito.`,
  aiMaskedContent: (id: number) =>
    `A resolução da IA para o bloco #${id} contém conteúdo sensível que foi omitido do envio: aplicada, trocaria o valor real pelo aviso de omissão. Resolva este bloco manualmente.`,
  conflictSummary: (path: string) => `Resolução de conflito em ${path}`,

  checking: 'Verificando…',
  leftChangesStash: (branch: string) => `Alterações deixadas em ${branch}`,
  switchBlocked: (target: string, files: string) =>
    `Não foi possível trocar para "${target}": alterações locais seriam sobrescritas (${files}). Faça commit ou stash antes.`,
  branchInWorktree: (branch: string, path: string) =>
    `A branch "${branch}" já está aberta em outro worktree, na pasta ${path}. O Git não deixa a mesma branch aberta em duas pastas ao mesmo tempo: abra essa pasta para trabalhar nela.`,
  branchInMissingWorktree: (branch: string, path: string) =>
    `A branch "${branch}" ainda está presa a um worktree cuja pasta foi apagada (${path}). Rode git worktree prune para liberá-la.`,
  branchInLockedWorktree: (branch: string, path: string) =>
    `A branch "${branch}" está num worktree travado (locked) cuja pasta não está acessível (${path}), e o git worktree prune não mexe em worktrees travados. Reconecte a unidade dessa pasta, ou rode git worktree unlock "${path}" se ela não vai mais voltar.`
}

type M = typeof ptBR

const en: M = {
  notARepo: (path) => `"${path}" is not a git repository.`,
  untrackedFolder: '(untracked folder — use the context menu to ignore it or add its files)',
  fileTruncated: '… (file truncated)',
  diffTooLarge: '(diff too large to show here)',
  emptyNewFile: '(empty new file)',
  pushFailedAfterCommit: (error) => `Commit created, but the push failed: ${error}`,
  protectedBranchBlocked: (branch, requiresPullRequest, checks) => {
    const reasons =
      requiresPullRequest && checks
        ? `require a pull request and the checks ${checks}`
        : requiresPullRequest
          ? 'require a pull request'
          : `require the checks ${checks} to pass first`
    return `"${branch}" does not take direct commits: the repository rules on GitHub ${reasons}, so the push would be rejected. Create a branch for these changes (they come along), commit there and open a pull request.`
  },
  fileChangedSinceDiff: 'The file changed since the diff was shown. Check the updated diff and try again.',
  cannotReadHunks: 'Could not read the hunks of this diff.',
  invalidHunk: 'Invalid hunk.',
  pullFailed: 'git pull failed.',
  mergeFailed: (branch) => `git merge ${branch} failed.`,
  mergeConflicts: 'Merge has conflicts. Resolve the marked files in Changes before continuing.',
  revertConflicts: 'The revert produced conflicts. Resolve the files in Changes and finish with a commit.',
  revertFailed: 'git revert failed.',
  noBranchToPublish: 'No current branch to publish.',
  commitsLeftBehind: (hash) =>
    `The branch was switched, but the commits made outside any branch were left behind. To get them back, create a branch from ${hash}.`,
  pullConflicts: 'Pull has conflicts. Resolve the marked files in Changes before continuing.',
  prNoLongerOpen: (n, state) => `Pull request #${n} is no longer open (current state: ${state}).`,
  prHeadMoved: (n) =>
    `Pull request #${n} got new commits since it was opened here. The files were reloaded: review them and try again.`,
  prBaseMoved: (n, base) => `Pull request #${n} now targets ${base}. Nothing was merged: check it and try again.`,
  prStateClosed: 'closed',
  prMerged: (n, title) => `Pull request #${n} "${title}" merged successfully.`,
  prClosed: (n, title) => `Pull request #${n} "${title}" closed.`,
  prReopened: (n, title) => `Pull request #${n} "${title}" reopened.`,

  aiPing: 'Reply with just "ok".',
  actionCancelled: 'Action cancelled by the user.',
  actionRepoChanged: (repoPath) =>
    `Not run: this action was prepared for the repository ${repoPath}, and another one is open now. Open it again and ask for the action again.`,
  tooManyToolRounds: (n) => `The AI chained ${n} tool rounds without finishing. Send a new message to continue.`,
  noResult: '(no result)',
  aiAnswerCut: 'The AI answer was cut at the length limit, so it was not used half done. Try again with a smaller request.',
  malformedToolCall: 'The AI tried to use a tool, but the call was malformed and did not run. Ask again.',

  branchStartsWithDash: 'The name cannot start with "-".',
  branchIsAt: 'The name cannot be just "@".',
  branchControlChars: 'The name cannot contain ~ ^ : ? * [ \\ or control characters.',
  branchDoubleDot: 'The name cannot contain "..".',
  branchAtBrace: 'The name cannot contain "@{".',
  branchDoubleSlash: 'The name cannot contain "//".',
  branchSlashEdge: 'The name cannot start or end with "/".',
  branchEndsWithDot: 'The name cannot end with ".".',
  branchPartDot: 'No part of the name can start with ".".',
  branchPartLock: 'No part of the name can end with ".lock".',
  branchExists: (name) => `A branch "${name}" already exists.`,

  conflictBlockUnresolved: (id) => `Conflict block #${id} was not resolved by the AI.`,
  aiNoResolution: 'The AI did not return a valid conflict resolution.',
  aiMissingBlocks: 'The AI did not resolve every conflict block.',
  aiCustomEmpty: (id) => `The AI chose a "custom" resolution with no content for block #${id}.`,
  aiStillHasMarkers: (id) => `The AI resolution for block #${id} still contains conflict markers.`,
  aiMaskedContent: (id) =>
    `The AI resolution for block #${id} contains sensitive content that was left out of the request: applied, it would replace the real value with the omission notice. Resolve this block by hand.`,
  conflictSummary: (path) => `Conflict resolution in ${path}`,

  checking: 'Checking…',
  leftChangesStash: (branch) => `Changes left on ${branch}`,
  switchBlocked: (target, files) =>
    `Could not switch to "${target}": local changes would be overwritten (${files}). Commit or stash them first.`,
  branchInWorktree: (branch, path) =>
    `The branch "${branch}" is already checked out in another worktree, in ${path}. Git does not let the same branch be checked out in two folders at once: open that folder to work on it.`,
  branchInMissingWorktree: (branch, path) =>
    `The branch "${branch}" is still held by a worktree whose folder was deleted (${path}). Run git worktree prune to free it.`,
  branchInLockedWorktree: (branch, path) =>
    `The branch "${branch}" is in a locked worktree whose folder cannot be reached (${path}), and git worktree prune leaves locked worktrees alone. Reconnect that folder's drive, or run git worktree unlock "${path}" if it is not coming back.`
}

const es: M = {
  notARepo: (path) => `"${path}" no es un repositorio git.`,
  untrackedFolder: '(carpeta sin seguimiento — usa el menú contextual para ignorarla o añade sus archivos)',
  fileTruncated: '… (archivo truncado)',
  diffTooLarge: '(diferencia demasiado grande para mostrarla aquí)',
  emptyNewFile: '(archivo nuevo vacío)',
  pushFailedAfterCommit: (error) => `Commit creado, pero el push falló: ${error}`,
  protectedBranchBlocked: (branch, requiresPullRequest, checks) => {
    const reasons =
      requiresPullRequest && checks
        ? `exigen pull request y los checks ${checks}`
        : requiresPullRequest
          ? 'exigen pull request'
          : `exigen que los checks ${checks} pasen antes`
    return `"${branch}" no acepta commits directos: las reglas del repositorio en GitHub ${reasons}, así que el push sería rechazado. Crea una rama para estos cambios (se van con ella), haz el commit en ella y abre un pull request.`
  },
  fileChangedSinceDiff: 'El archivo cambió desde que se mostró el diff. Revisa el diff actualizado e inténtalo de nuevo.',
  cannotReadHunks: 'No se pudieron leer los hunks de este diff.',
  invalidHunk: 'Hunk no válido.',
  pullFailed: 'git pull falló.',
  mergeFailed: (branch) => `git merge ${branch} falló.`,
  mergeConflicts: 'Merge con conflictos. Resuelve los archivos marcados en Cambios antes de continuar.',
  revertConflicts: 'La reversión generó conflictos. Resuelve los archivos en Cambios y termina con el commit.',
  revertFailed: 'git revert falló.',
  noBranchToPublish: 'No hay una rama actual para publicar.',
  commitsLeftBehind: (hash) =>
    `Se cambió de branch, pero los commits hechos fuera de cualquier branch quedaron atrás. Para recuperarlos, crea una branch desde ${hash}.`,
  pullConflicts: 'Pull con conflictos. Resuelve los archivos marcados en Cambios antes de continuar.',
  prNoLongerOpen: (n, state) => `La pull request #${n} ya no está abierta (estado actual: ${state}).`,
  prHeadMoved: (n) =>
    `La pull request #${n} recibió commits nuevos desde que se abrió aquí. Los archivos se recargaron: revísalos e inténtalo de nuevo.`,
  prBaseMoved: (n, base) => `La pull request #${n} ahora apunta a ${base}. No se fusionó nada: revísala e inténtalo de nuevo.`,
  prStateClosed: 'cerrada',
  prMerged: (n, title) => `Pull request #${n} "${title}" fusionada correctamente.`,
  prClosed: (n, title) => `Pull request #${n} "${title}" cerrada.`,
  prReopened: (n, title) => `Pull request #${n} "${title}" reabierta.`,

  aiPing: 'Responde solo "ok".',
  actionCancelled: 'Acción cancelada por el usuario.',
  actionRepoChanged: (repoPath) =>
    `No se ejecutó: esta acción se preparó para el repositorio ${repoPath}, y ahora hay otro abierto. Ábrelo de nuevo y vuelve a pedir la acción.`,
  tooManyToolRounds: (n) =>
    `La IA encadenó ${n} rondas de herramientas sin terminar. Envía un mensaje nuevo para continuar.`,
  noResult: '(sin resultado)',
  aiAnswerCut: 'La respuesta de la IA se cortó en el límite de tamaño y no se usó a medias. Inténtalo de nuevo con un pedido más pequeño.',
  malformedToolCall: 'La IA intentó usar una herramienta, pero la llamada llegó mal formada y no se ejecutó. Pídelo de nuevo.',

  branchStartsWithDash: 'El nombre no puede empezar con "-".',
  branchIsAt: 'El nombre no puede ser solo "@".',
  branchControlChars: 'El nombre no puede contener ~ ^ : ? * [ \\ ni caracteres de control.',
  branchDoubleDot: 'El nombre no puede contener "..".',
  branchAtBrace: 'El nombre no puede contener "@{".',
  branchDoubleSlash: 'El nombre no puede contener "//".',
  branchSlashEdge: 'El nombre no puede empezar ni terminar con "/".',
  branchEndsWithDot: 'El nombre no puede terminar con ".".',
  branchPartDot: 'Ninguna parte del nombre puede empezar con ".".',
  branchPartLock: 'Ninguna parte del nombre puede terminar con ".lock".',
  branchExists: (name) => `Ya existe una rama "${name}".`,

  conflictBlockUnresolved: (id) => `La IA no resolvió el bloque de conflicto #${id}.`,
  aiNoResolution: 'La IA no devolvió una resolución de conflicto válida.',
  aiMissingBlocks: 'La IA no resolvió todos los bloques de conflicto.',
  aiCustomEmpty: (id) => `La IA indicó una resolución "custom" sin contenido para el bloque #${id}.`,
  aiStillHasMarkers: (id) => `La resolución de la IA para el bloque #${id} todavía contiene marcadores de conflicto.`,
  aiMaskedContent: (id) =>
    `La resolución de la IA para el bloque #${id} contiene contenido sensible que se omitió del envío: aplicada, cambiaría el valor real por el aviso de omisión. Resuelve este bloque a mano.`,
  conflictSummary: (path) => `Resolución de conflicto en ${path}`,

  checking: 'Comprobando…',
  leftChangesStash: (branch) => `Cambios dejados en ${branch}`,
  switchBlocked: (target, files) =>
    `No se pudo cambiar a "${target}": se sobrescribirían cambios locales (${files}). Haz commit o stash antes.`,
  branchInWorktree: (branch, path) =>
    `La rama "${branch}" ya está abierta en otro worktree, en ${path}. Git no permite tener la misma rama abierta en dos carpetas a la vez: abre esa carpeta para trabajar en ella.`,
  branchInMissingWorktree: (branch, path) =>
    `La rama "${branch}" sigue retenida por un worktree cuya carpeta se eliminó (${path}). Ejecuta git worktree prune para liberarla.`,
  branchInLockedWorktree: (branch, path) =>
    `La rama "${branch}" está en un worktree bloqueado (locked) cuya carpeta no es accesible (${path}), y git worktree prune no toca los worktrees bloqueados. Vuelve a conectar la unidad de esa carpeta, o ejecuta git worktree unlock "${path}" si no va a volver.`
}

export default { 'pt-BR': ptBR, en, es }
