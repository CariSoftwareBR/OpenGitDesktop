export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  toolCallId?: string
  toolName?: string
  /** Present on assistant turns that requested native tool calls (for multi-turn replay). */
  toolCalls?: ToolCallRequest[]
}

export interface ToolCallRequest {
  id: string
  name: string
  arguments: Record<string, string>
}

export interface ChatResponse {
  content: string
  toolCalls: ToolCallRequest[]
}

// Never-rejecting outcome for the tool-aware chat IPC channel — the renderer
// needs the HTTP status code to decide whether to retry with the textual
// tool-calling fallback, and thrown-error properties don't reliably survive
// the IPC boundary.
/** Per-request switches for the main-process AI proxy. */
export interface AiRequestOptions {
  /**
   * Send repository content unmasked. Only for flows whose answer is written
   * back into the file (conflict resolution, proposed fix), where a masked
   * line would be written into the code.
   */
  keepContent?: boolean
}

export interface ChatRequestOutcome {
  ok: boolean
  statusCode?: number
  response?: ChatResponse
  errorMessage?: string
}

export interface ToolParameterSchema {
  type: 'object'
  properties: Record<string, { type: string; description: string; enum?: string[] }>
  required: string[]
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: ToolParameterSchema
}

// Ported 1:1 from the WinUI app's AiToolService.BuildDefinitions() (C#) so no
// capability is lost in the move to GitWeb. Parameter names match the
// original exactly, with two deliberate additions noted inline.
export const TOOL_CATALOG: ToolDefinition[] = [
  {
    name: 'create_branch',
    description: 'Cria uma nova branch local a partir de outra branch.',
    parameters: {
      type: 'object',
      properties: {
        branch_name: { type: 'string', description: 'Nome da nova branch (ex: feature/login).' },
        from_branch: { type: 'string', description: 'Branch base (opcional). Usa HEAD atual se omitido.' },
        // Addition vs. the original tool: lets the model choose whether to
        // also switch to the new branch, instead of always leaving it as a
        // separate step for the user.
        checkout: { type: 'string', description: '"true" para já trocar para a nova branch (padrão: true).', enum: ['true', 'false'] }
      },
      required: ['branch_name']
    }
  },
  {
    name: 'create_pull_request',
    description: 'Cria um Pull Request no GitHub a partir da branch atual.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Título do PR.' },
        body: { type: 'string', description: 'Corpo/descrição do PR em Markdown.' },
        base_branch: { type: 'string', description: 'Branch de destino (ex: main).' },
        draft: { type: 'string', description: 'Se o PR deve ser criado como rascunho. Padrão: false.', enum: ['true', 'false'] }
      },
      required: ['title', 'body', 'base_branch']
    }
  },
  {
    name: 'list_pull_requests',
    description:
      'Lista pull requests do repositório remoto, com o autor de cada um (filtro opcional por estado, branch e autor). Para achar PRs por assunto, use search_pull_requests.',
    parameters: {
      type: 'object',
      properties: {
        state: { type: 'string', description: 'Estado do PR: open, closed ou all. Padrão: open.', enum: ['open', 'closed', 'all'] },
        head_branch: { type: 'string', description: 'Filtra PRs pela branch de origem (head), ex: feature/login.' },
        author: { type: 'string', description: 'Só os PRs deste login do GitHub, ex: octocat.' }
      },
      required: []
    }
  },
  {
    name: 'search_pull_requests',
    description:
      'Procura os pull requests ligados a um assunto. Mande só os termos: a ferramenta busca no título e na descrição dos PRs (no GitHub) e também descobre de quais PRs vieram os commits que mudaram pastas ou arquivos com esses nomes — assim acha PRs que mexeram no assunto mesmo sem citá-lo no título. Mande vários termos, incluindo como o código chama o assunto (nomes em inglês, de pastas e arquivos). Ex.: para "assistente de IA" → "ai, assistant, gitin, chat". Use para "quais PRs mexem em X?"; depois, read_pull_request lê o escolhido.',
    parameters: {
      type: 'object',
      properties: {
        terms: { type: 'string', description: 'Termos separados por vírgula, ex.: "ai, assistant, gitin".' }
      },
      required: ['terms']
    }
  },
  {
    name: 'read_pull_request',
    description: 'Lê os detalhes de um pull request (resumo, arquivos alterados, diffs opcionais e comentários). Use include_diffs para revisar o código de verdade.',
    parameters: {
      type: 'object',
      properties: {
        pull_request_number: { type: 'number', description: 'Número do PR (ex: 123).' },
        include_files: { type: 'string', description: 'Se deve incluir a lista de arquivos alterados. Padrão: true.', enum: ['true', 'false'] },
        include_diffs: {
          type: 'string',
          description: 'Se deve incluir o diff (patch) de cada arquivo alterado, necessário para avaliar a qualidade do código. Padrão: false.',
          enum: ['true', 'false']
        },
        include_comments: { type: 'string', description: 'Se deve incluir comentários do PR. Padrão: true.', enum: ['true', 'false'] }
      },
      required: ['pull_request_number']
    }
  },
  {
    name: 'check_pull_request_status',
    description:
      'Consulta no GitHub, ao vivo, se um pull request já pode ser mergeado: estado de merge (mergeable_state), checks/CI do último commit (em andamento, ok, falhou), reviews e quais checks e aprovações as regras da branch exigem. Use quando o merge vier bloqueado pelas regras de proteção, quando o usuário perguntar se os checks já passaram ou se o PR "já liberou", e antes de tentar o merge de novo.',
    parameters: {
      type: 'object',
      properties: {
        pull_request_number: { type: 'number', description: 'Número do PR (ex: 123).' }
      },
      required: ['pull_request_number']
    }
  },
  {
    name: 'read_ci_failure',
    description:
      'Diz por que o CI falhou: lê no GitHub os checks que falharam no último commit de um pull request ou de uma branch e traz, para cada um, o resumo, os erros apontados em arquivos (arquivo:linha) e, no GitHub Actions, os passos que falharam e o trecho do log em volta do erro. Use quando o usuário perguntar por que o CI, o build ou os testes quebraram, ou depois de check_pull_request_status mostrar um check falhando. Com o erro em mãos, leia os arquivos citados com read_file e proponha a correção.',
    parameters: {
      type: 'object',
      properties: {
        pull_request_number: { type: 'number', description: 'Número do PR. Use este ou ref.' },
        ref: { type: 'string', description: 'Branch, tag ou commit no GitHub. Sem nenhum dos dois: a branch atual, como está no remoto.' }
      },
      required: []
    }
  },
  {
    name: 'search_history',
    description:
      'Procura no histórico da branch atual os commits ligados a um assunto, do mais novo ao mais antigo. Mande só os termos: a ferramenta faz a busca — nas mensagens dos commits e nos commits que mudaram pastas ou arquivos cujo nome bate com os termos (ela mesma acha esses caminhos no repositório). Mande vários termos, incluindo como o código provavelmente chama o assunto: nomes em inglês, de pastas, arquivos e componentes. Ex.: para "assistente de IA" → "ai, assistant, gitin, chat". Use para "qual foi o último commit que mexeu em X?" ou "quando mudaram Y?"; depois, read_commit lê o commit escolhido.',
    parameters: {
      type: 'object',
      properties: {
        terms: { type: 'string', description: 'Termos separados por vírgula, ex.: "ai, assistant, gitin".' },
        limit: { type: 'number', description: 'Quantos commits devolver. Padrão: 15, máximo 50.' }
      },
      required: ['terms']
    }
  },
  {
    name: 'read_commit',
    description:
      'Lê os detalhes de um commit do repositório aberto: autor, data, mensagem completa, arquivos alterados e, opcionalmente, o diff. Use esta tool (e não read_pull_request) quando o usuário falar em commit. Se o usuário citar um arquivo específico, chame com include_diff="true" e path=<arquivo> — o diff do commit inteiro é truncado e pode cortar justamente o arquivo pedido. Padrão: o último commit (HEAD).',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Commit a ler: hash, HEAD, HEAD~1, tag ou branch. Padrão: HEAD.' },
        path: {
          type: 'string',
          description:
            'Limita o diff (e a lista de arquivos) a um único arquivo do commit. Aceita o caminho relativo à raiz do repositório ou apenas o nome do arquivo. Use sempre que o usuário citar um arquivo específico.'
        },
        include_files: { type: 'string', description: 'Se deve incluir a lista de arquivos alterados. Padrão: true.', enum: ['true', 'false'] },
        include_diff: {
          type: 'string',
          description: 'Se deve incluir o diff do commit (ou apenas do arquivo em "path"), necessário para avaliar o código de verdade. Padrão: false.',
          enum: ['true', 'false']
        }
      },
      required: []
    }
  },
  {
    name: 'list_commits',
    description: 'Lista os commits mais recentes da branch atual (hash, autor, data e mensagem). Use para localizar o commit certo antes de chamar read_commit.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Quantidade de commits a listar. Padrão: 20.' }
      },
      required: []
    }
  },
  {
    name: 'merge_pull_request',
    description: 'Faz merge de um pull request diretamente no GitHub.',
    parameters: {
      type: 'object',
      properties: {
        pull_request_number: { type: 'number', description: 'Número do PR (ex: 123).' },
        merge_method: { type: 'string', description: 'Método de merge: merge, squash ou rebase. Padrão: merge.', enum: ['merge', 'squash', 'rebase'] },
        commit_title: { type: 'string', description: 'Título opcional do commit de merge.' },
        commit_message: { type: 'string', description: 'Mensagem opcional do commit de merge.' }
      },
      required: ['pull_request_number']
    }
  },
  {
    name: 'review_pull_request',
    description:
      'Envia uma review em um pull request: aprovar, pedir mudanças ou apenas comentar. O GitHub não permite aprovar nem pedir mudanças no próprio PR — nesse caso use COMMENT.',
    parameters: {
      type: 'object',
      properties: {
        pull_request_number: { type: 'number', description: 'Número do pull request.' },
        event: {
          type: 'string',
          description: 'Tipo de review: APPROVE (aprovar), REQUEST_CHANGES (pedir mudanças) ou COMMENT (só comentar).',
          enum: ['APPROVE', 'REQUEST_CHANGES', 'COMMENT']
        },
        body: { type: 'string', description: 'Texto da review. Obrigatório para REQUEST_CHANGES e COMMENT.' }
      },
      required: ['pull_request_number', 'event']
    }
  },
  {
    name: 'comment_pull_request',
    description: 'Adiciona um comentário geral na conversa de um pull request (não é uma review).',
    parameters: {
      type: 'object',
      properties: {
        pull_request_number: { type: 'number', description: 'Número do pull request.' },
        body: { type: 'string', description: 'Texto do comentário.' }
      },
      required: ['pull_request_number', 'body']
    }
  },
  {
    name: 'set_pull_request_state',
    description: 'Fecha um pull request sem mergear, ou reabre um que foi fechado.',
    parameters: {
      type: 'object',
      properties: {
        pull_request_number: { type: 'number', description: 'Número do pull request.' },
        state: { type: 'string', description: 'Novo estado do PR.', enum: ['open', 'closed'] }
      },
      required: ['pull_request_number', 'state']
    }
  },
  {
    name: 'merge_branch',
    description: 'Faz merge de outra branch para dentro da branch atual.',
    parameters: {
      type: 'object',
      properties: {
        source_branch: { type: 'string', description: 'Branch a ser mergeada na atual.' }
      },
      required: ['source_branch']
    }
  },
  {
    name: 'merge_abort',
    description:
      'Aborta o merge, rebase, cherry-pick ou revert em andamento (git <operação> --abort) e volta o repositório ao estado de antes dele. Funciona também depois de todos os conflitos resolvidos, enquanto a operação não terminou. Conflitos de um stash aplicado não têm o que abortar.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'continue_operation',
    description:
      'Continua o rebase, cherry-pick ou revert que parou em conflitos, depois que todos foram resolvidos (git <operação> --continue, com as mensagens originais dos commits). Num rebase, use no lugar de commit. Pode parar de novo em novos conflitos. Um merge não usa esta tool: termina com commit.',
    parameters: {
      type: 'object',
      properties: {
        skip: {
          type: 'string',
          description:
            'Opcional, "true" só quando o resultado anterior disse que o commit ficou vazio depois da resolução: descarta esse commit vazio (git <operação> --skip) e segue. O app recusa se ainda houver mudanças nele.',
          enum: ['true', 'false']
        }
      },
      required: []
    }
  },
  {
    name: 'commit',
    description:
      "Faz commit das mudanças staged usando uma mensagem gerada por IA (mesmo prompt do botão 'Gerar com Agente'). Se nada estiver staged, todas as mudanças pendentes são staged automaticamente antes do commit.",
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'undo_last_commit',
    description:
      'Desfaz o último commit local (git reset --soft HEAD~1): o commit sai do histórico e as mudanças dele voltam para o stage, sem perder nada. Só funciona se o commit ainda NÃO foi enviado ao remoto. Use, por exemplo, quando um push foi recusado porque o commit trouxe um arquivo que não deveria (arquivo grande, segredo) — depois, chame ignore_files e commit de novo.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'ignore_files',
    description:
      'Adiciona arquivos ou pastas ao .gitignore e, se já estiverem rastreados ou no stage, tira eles do Git (git rm --cached). Os arquivos continuam no disco. Use para arquivos que não devem ser versionados: backups, dumps de banco, binários grandes, segredos.',
    parameters: {
      type: 'object',
      properties: {
        paths: {
          type: 'string',
          description: 'Caminhos relativos à raiz do repositório, separados por vírgula ou quebra de linha (ex: "backup.sql" ou "dumps/,logs/app.log").'
        }
      },
      required: ['paths']
    }
  },
  {
    name: 'fix_case_collision',
    description:
      'Resolve caminhos rastreados que só mudam nas maiúsculas/minúsculas (ex.: agents.md e AGENTS.md). No Windows e no macOS eles são o mesmo arquivo no disco, então o Git sempre mostra um deles como alterado, e git restore/descartar só passa a alteração para o outro — nesse caso NUNCA sugira restore nem descartar. Esta tool deixa um único caminho no Git, com o conteúdo escolhido, e põe o resultado no stage; as outras versões continuam no último commit. O contexto do repositório lista esses casos com as linhas de cada versão. Prefira o conteúdo que contém o das outras versões; se não estiver claro, pergunte. Depois, ofereça commit.',
    parameters: {
      type: 'object',
      properties: {
        keep_path: {
          type: 'string',
          description: 'O caminho que fica, exatamente como listado (as maiúsculas importam), ex.: "front/AGENTS.md".'
        },
        content_from: {
          type: 'string',
          description:
            'De onde vem o conteúdo: o caminho de uma das versões listadas, ou "disk" para manter o arquivo do disco como está. Opcional: sem ele, usa as alterações do disco se houver, senão a versão mais longa.'
        }
      },
      required: ['keep_path']
    }
  },
  {
    name: 'resolve_conflict',
    description:
      'Propõe uma resolução de conflito de merge para um arquivo (a IA decide cada bloco marcado com <<<<<<<) para aprovação do usuário antes de aplicar. Se "path" for omitido e houver só um arquivo em conflito, resolve esse; se houver mais de um, retorna a lista para escolha.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Caminho do arquivo em conflito a resolver (relativo à raiz do repositório). Opcional se houver apenas um arquivo em conflito.' },
        instructions: {
          type: 'string',
          description:
            'Opcional. O que o usuário pediu para este arquivo, nas palavras dele (ex.: "mantenha a porta do lado deles"). A IA que propõe a resolução segue isso.'
        },
        keep: {
          type: 'string',
          description:
            'Opcional. Mantém um lado inteiro do arquivo em vez de decidir bloco a bloco: "ours" é a versão atual (HEAD), "theirs" a que está entrando. Num rebase, "theirs" é o seu próprio commit sendo reaplicado. Use para arquivo binário, para conflito em que um lado apagou o arquivo (o lado que apagou aceita a exclusão), ou quando o usuário pedir um lado inteiro.',
          enum: ['ours', 'theirs']
        }
      },
      required: []
    }
  },
  {
    name: 'check_incoming_commits',
    description: 'Verifica se há commits novos no remoto SEM fazer pull (usa fetch --dry-run).',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'get_git_identity',
    description:
      'Lê a identidade Git configurada (user.name e user.email) nos níveis local (deste repositório) e global (deste computador). Use quando um commit falhar por identidade desconhecida ("Author identity unknown", "Please tell me who you are") ou quando o usuário perguntar qual nome/email está configurado.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'set_git_identity',
    description:
      'Configura user.name e/ou user.email no Git. Use "local" para aplicar somente a este repositório ou "global" para aplicar a todos os repositórios deste usuário na máquina. Se não estiver claro no pedido do usuário qual escopo ele quer, pergunte antes de chamar esta tool.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Nome a configurar (user.name). Opcional se só o email estiver sendo alterado.' },
        email: { type: 'string', description: 'Email a configurar (user.email). Opcional se só o nome estiver sendo alterado.' },
        scope: { type: 'string', description: 'Onde aplicar: "local" (só este repositório) ou "global" (toda a máquina).', enum: ['local', 'global'] }
      },
      required: ['scope']
    }
  },
  {
    name: 'get_theme',
    description:
      'Diz qual tema do app está escolhido ("dark", "light" ou "system") e qual está aparecendo na tela agora (no "system", o do sistema operacional). Use antes de trocar o tema ou quando o usuário perguntar qual tema está em uso.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'set_theme',
    description:
      'Troca o tema do app: "dark" (escuro), "light" (claro) ou "system" (segue o sistema operacional). Use quando o usuário pedir para mudar o tema ou deixar o app claro ou escuro. Roda na hora, sem cartão de aprovação: é só uma preferência visual, que o usuário desfaz quando quiser.',
    parameters: {
      type: 'object',
      properties: {
        theme: { type: 'string', description: 'O tema: "dark", "light" ou "system".', enum: ['dark', 'light', 'system'] }
      },
      required: ['theme']
    }
  },
  {
    name: 'read_messages',
    description:
      'Lê as mesmas mensagens da tela Mensagens, direto do GitHub: convites para repositórios, notificações não lidas (pull requests, issues, menções, CI) e estrelas novas nos repositórios do usuário. Cada convite e notificação vem com o id que mark_messages_read e answer_invitation usam. Use quando o usuário perguntar se tem mensagem, convite ou notificação nova. Precisa de conta do GitHub conectada.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'mark_messages_read',
    description:
      'Marca notificações do GitHub como lidas, como o botão da tela Mensagens. Sem ids, marca todas as notificações e as estrelas novas. Pega as ids com read_messages antes. Passa pelo cartão de aprovação.',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'string', description: 'Ids das notificações, uma por linha. Omita para marcar todas.' }
      },
      required: []
    }
  },
  {
    name: 'answer_invitation',
    description:
      'Aceita ou recusa um convite para um repositório, como os botões da tela Mensagens. Aceitar dá ao usuário acesso ao repositório; recusar apaga o convite no GitHub. Pega a id com read_messages antes e só use quando o usuário pedir. Passa pelo cartão de aprovação.',
    parameters: {
      type: 'object',
      properties: {
        invitation_id: { type: 'string', description: 'Id do convite, como read_messages mostra.' },
        answer: { type: 'string', description: '"accept" para aceitar ou "decline" para recusar.', enum: ['accept', 'decline'] }
      },
      required: ['invitation_id', 'answer']
    }
  },
  {
    name: 'search_github_repositories',
    description:
      'Procura repositórios públicos em todo o GitHub, não só os do usuário: nome, dono, descrição, estrelas, forks, linguagem e data da última atualização. Use para "quais os maiores/mais usados repositórios de X?" ou para achar um projeto antes de clonar. Precisa de conta do GitHub conectada.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'A busca, na sintaxe do GitHub: palavras e qualificadores como language:, topic:, stars:>100, user:, org:. Cada palavra precisa aparecer no nome, na descrição ou nos tópicos do repositório, então use o mínimo de palavras: só o assunto, e a tecnologia pelo qualificador language: em vez de escrevê-la (para .NET, "nfe language:C#", não "nfe dotnet", que perde quem não escreve "dotnet"). Se vierem poucos resultados ou faltar um projeto conhecido, tire palavras e busque de novo.'
        },
        sort: {
          type: 'string',
          description: 'Ordem: "stars" (os maiores), "forks", "updated" (atualizados mais recentemente) ou "best-match" (relevância, padrão).',
          enum: ['best-match', 'stars', 'forks', 'updated']
        },
        limit: { type: 'string', description: 'Quantos trazer, de 1 a 30. Padrão: 10.' }
      },
      required: ['query']
    }
  },
  {
    name: 'find_github_user',
    description:
      'Procura contas de pessoas no GitHub pelo login ou pelo nome do perfil e devolve login e nome de cada uma. Com um repositório do GitHub aberto, diz também o acesso de cada uma a ele: dona, colaboradora (com o papel), convite pendente ou sem acesso; e marca a conta do próprio usuário. Só ofereça convidar quem está sem acesso. Para quem já tem acesso, diga isso e o papel; se fizer sentido para o pedido, sugira mudar o papel na tela Colaboradores. Use para confirmar o login certo de alguém antes de add_collaborator, ou quando o usuário pedir para achar uma pessoa no GitHub. Precisa de conta do GitHub conectada.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'O login (ex.: octocat, @octocat ou o endereço do perfil) ou o nome da pessoa.' }
      },
      required: ['query']
    }
  },
  {
    name: 'add_collaborator',
    description:
      'Convida uma pessoa para o repositório aberto no GitHub, como a tela Colaboradores. O GitHub manda um convite que ela precisa aceitar. Só administradores do repositório podem convidar. Se não tiver certeza do login, chame find_github_user antes. Passa pelo cartão de aprovação.',
    parameters: {
      type: 'object',
      properties: {
        username: { type: 'string', description: 'O login da pessoa no GitHub (aceita @login ou o endereço do perfil).' },
        role: {
          type: 'string',
          description:
            'Permissão, só em repositórios de organização: "read", "triage", "write" (padrão do GitHub), "maintain" ou "admin". Em repositório pessoal não há papéis: omita.',
          enum: ['read', 'triage', 'write', 'maintain', 'admin']
        }
      },
      required: ['username']
    }
  },
  {
    name: 'list_issues',
    description:
      'Lista as issues do repositório aberto no GitHub (sem pull requests), da mais nova para a mais antiga, com estado, labels, responsáveis e comentários. Filtros opcionais por estado, palavras, labels, responsável e autor. Use para "quais issues estão abertas?" ou "tem issue sobre X?".',
    parameters: {
      type: 'object',
      properties: {
        state: { type: 'string', description: '"open" (padrão), "closed" ou "all".', enum: ['open', 'closed', 'all'] },
        terms: {
          type: 'string',
          description: 'Palavras para achar no título ou na descrição, separadas por vírgula; basta uma aparecer. Ex.: "login, autenticação, auth".'
        },
        labels: { type: 'string', description: 'Labels separadas por vírgula; a issue precisa ter todas.' },
        assignee: { type: 'string', description: 'Login do responsável.' },
        author: { type: 'string', description: 'Login de quem abriu.' }
      },
      required: []
    }
  },
  {
    name: 'read_issue',
    description: 'Lê uma issue do repositório aberto: título, estado, autor, labels, responsáveis, descrição e comentários. Para pull requests, use read_pull_request.',
    parameters: {
      type: 'object',
      properties: { issue_number: { type: 'number', description: 'Número da issue.' } },
      required: ['issue_number']
    }
  },
  {
    name: 'create_issue',
    description:
      'Abre uma issue no repositório aberto no GitHub. Escreva título e descrição claros, no idioma do usuário; com um bug, inclua como reproduzir e o que era esperado. Passa pelo cartão de aprovação.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Título curto.' },
        body: { type: 'string', description: 'Descrição em Markdown.' },
        labels: { type: 'string', description: 'Labels que já existem no repositório, separadas por vírgula. Opcional.' }
      },
      required: ['title']
    }
  },
  {
    name: 'comment_issue',
    description: 'Comenta numa issue do repositório aberto. O comentário é público para quem vê o repositório. Para pull requests, use comment_pull_request. Passa pelo cartão de aprovação.',
    parameters: {
      type: 'object',
      properties: {
        issue_number: { type: 'number', description: 'Número da issue.' },
        body: { type: 'string', description: 'O comentário, em Markdown.' }
      },
      required: ['issue_number', 'body']
    }
  },
  {
    name: 'set_issue_state',
    description: 'Fecha ou reabre uma issue do repositório aberto. Ao fechar, diga se foi resolvida ou se não vai ser feita. Passa pelo cartão de aprovação.',
    parameters: {
      type: 'object',
      properties: {
        issue_number: { type: 'number', description: 'Número da issue.' },
        state: { type: 'string', description: '"closed" para fechar, "open" para reabrir.', enum: ['open', 'closed'] },
        reason: {
          type: 'string',
          description: 'Ao fechar: "completed" (resolvida, padrão) ou "not_planned" (não vai ser feita, duplicada, inválida).',
          enum: ['completed', 'not_planned']
        }
      },
      required: ['issue_number', 'state']
    }
  },
  {
    name: 'change_collaborator_role',
    description:
      'Muda o papel de quem já é colaborador direto do repositório aberto, como a tela Colaboradores. Só em repositório de organização (em repositório pessoal não há papéis) e só para administradores. Não muda o próprio usuário, o dono nem quem tem acesso pela organização ou por um time. Passa pelo cartão de aprovação.',
    parameters: {
      type: 'object',
      properties: {
        username: { type: 'string', description: 'O login da pessoa (aceita @login ou o endereço do perfil).' },
        role: { type: 'string', description: 'O novo papel.', enum: ['read', 'triage', 'write', 'maintain', 'admin'] }
      },
      required: ['username', 'role']
    }
  },
  {
    name: 'remove_collaborator',
    description:
      'Tira o acesso de um colaborador direto ao repositório aberto ou, se a pessoa só tem um convite pendente, cancela o convite, como a tela Colaboradores. Só administradores. Não remove o próprio usuário, o dono nem quem tem acesso pela organização ou por um time. Passa pelo cartão de aprovação.',
    parameters: {
      type: 'object',
      properties: { username: { type: 'string', description: 'O login da pessoa (aceita @login ou o endereço do perfil).' } },
      required: ['username']
    }
  },
  {
    name: 'check_action_versions',
    description:
      'Consulta no GitHub, agora, as versões que existem de actions usadas em workflows (o que vem no uses:, como actions/checkout ou actions/setup-node@v4): a release mais recente e as versões principais (v4, v5…). O que você sabe sobre versões de actions pode estar desatualizado: use antes de dizer que uma versão não existe, está velha ou deveria mudar, e antes de escolher a versão num workflow novo.',
    parameters: {
      type: 'object',
      properties: {
        actions: { type: 'string', description: 'As actions, separadas por vírgula, ex.: "actions/checkout, actions/setup-node@v4". Até 10.' }
      },
      required: ['actions']
    }
  },
  {
    name: 'read_workflow_draft',
    description:
      'Lê o workflow do GitHub Actions que o usuário está editando agora na aba Actions: o nome do arquivo, se há alterações não salvas, se o arquivo está válido (com a linha do erro, se houver) e o texto com as linhas numeradas. O texto atual também vai no contexto de cada mensagem; use esta ferramenta para ver a validação ou quando o arquivo for grande demais para ir no contexto. Só funciona com o editor aberto.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'edit_workflow_draft',
    description:
      'Troca o texto do workflow que está aberto no editor da aba Actions pelo conteúdo completo que você mandar. O usuário vê a mudança na hora, pode desfazer e só ele salva no repositório. Mande o arquivo inteiro (não um trecho), mantendo o que não precisava mudar. A resposta diz se o arquivo ficou válido; se não, corrija e mande de novo. Parta do texto atual do editor, não de uma versão anterior da conversa. Roda sem cartão de aprovação: é só o rascunho na tela, nada é gravado.',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'O YAML completo do workflow.' }
      },
      required: ['content']
    }
  },
  {
    name: 'list_files',
    description:
      'Lista os arquivos do repositório aberto que podem ser lidos (versionados no git, mais os novos ainda não commitados). Arquivos ignorados pelo .gitignore nunca aparecem. Use um padrão para filtrar — sem ele a lista pode ter milhares de arquivos.',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Padrão no estilo do git pathspec, ex: "src/main/*.ts" ou "src/**/*.tsx". Opcional.'
        }
      },
      required: []
    }
  },
  {
    name: 'read_file',
    description:
      'Lê o conteúdo de um arquivo do repositório aberto, com as linhas numeradas. Arquivos ignorados pelo .gitignore são recusados (é onde ficam segredos), assim como binários. Para arquivos grandes, use start_line/end_line em vez de ler tudo.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Caminho do arquivo relativo à raiz do repositório.' },
        start_line: { type: 'string', description: 'Primeira linha a retornar (1-based). Opcional.' },
        end_line: { type: 'string', description: 'Última linha a retornar (inclusive). Opcional.' }
      },
      required: ['path']
    }
  },
  {
    name: 'read_changes',
    description:
      'Mostra o diff das alterações NÃO commitadas do working tree (o que git diff mostraria). Para ver o conteúdo de um commit já feito, use read_commit.',
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          description: 'Quais alterações incluir. Padrão: all.',
          enum: ['unstaged', 'staged', 'all']
        },
        path: { type: 'string', description: 'Limita o diff a um arquivo específico. Opcional.' }
      },
      required: []
    }
  },
  {
    name: 'clone_repository',
    description:
      'Clona um repositório para este computador e abre ele no app, como a tela "Clonar" faz: vai para a pasta base de clones do usuário (organizada por conta, se ele ativou isso). Use quando o usuário pedir para clonar ou baixar um repositório. Pede aprovação mostrando o endereço e a pasta. Depois disso, as ferramentas passam a agir no repositório clonado.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'O repositório: "dono/nome" do GitHub, ou o endereço de clone (HTTPS ou SSH) de qualquer servidor.' },
        folder: {
          type: 'string',
          description:
            'Pasta base, caminho absoluto, só se o usuário pedir uma pasta específica. Sem ela, usa a pasta base de clones de sempre. O app cria dentro dela a pasta do repositório (e a da conta, se o usuário organiza por conta): o destino exato aparece no cartão e no resultado.'
        }
      },
      required: ['url']
    }
  },
  {
    name: 'fork_repository',
    description:
      'Faz um fork de um repositório do github.com na conta do usuário (ou numa organização dele) e clona o fork, com o original como remote "upstream", como a aba Fork da tela Clonar. Se o usuário já tem um fork, clona esse em vez de criar outro. Não faz fork de repositório do próprio usuário. Use quando o usuário quiser contribuir com um projeto em que não pode fazer push. Passa pelo cartão de aprovação.',
    parameters: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'O repositório: "dono/nome" ou o endereço no github.com. Sem ele, o repositório aberto.' },
        organization: { type: 'string', description: 'Organização onde criar o fork. Sem ela, na conta do usuário.' },
        clone: { type: 'string', description: '"false" para só criar o fork, sem clonar. Padrão: "true".' },
        folder: { type: 'string', description: 'Pasta base do clone, caminho absoluto, só se o usuário pedir uma. Sem ela, a pasta base de clones de sempre.' }
      },
      required: []
    }
  },
  {
    name: 'list_all_repos',
    description: 'Lista os repositórios recentes disponíveis para operações globais.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'list_branches',
    description:
      'Lista as branches do repositório aberto, indicando qual é a atual e quais estão abertas em outro worktree (outra pasta do mesmo repositório) — essas não podem receber checkout aqui.',
    parameters: {
      type: 'object',
      properties: {
        include_remote: { type: 'string', description: 'Se deve incluir as branches remotas conhecidas localmente. Padrão: false.', enum: ['true', 'false'] }
      },
      required: []
    }
  },
  {
    name: 'list_branches_all_repos',
    description:
      'Lista as branches locais de cada repositório recente. Use para responder se algum repositório tem branches além da principal.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'list_worktrees',
    description:
      'Lista os worktrees do repositório aberto: cada pasta com seu próprio checkout, a branch aberta nela, qual é a pasta aberta no app e quais pastas foram apagadas. Use quando um checkout ou exclusão de branch falhar com "is already used by worktree" / "checked out at", ou quando o usuário perguntar sobre worktrees.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'open_worktree',
    description:
      'Abre no app a pasta de outro worktree do mesmo repositório, para trabalhar na branch aberta lá. É o caminho quando switch_branch recusa porque a branch está em outro worktree: o Git não deixa a mesma branch aberta em duas pastas. Depois disso, as ferramentas passam a agir nessa pasta.',
    parameters: {
      type: 'object',
      properties: {
        branch_name: { type: 'string', description: 'Branch aberta no worktree que deve ser aberto. Informe este ou path.' },
        path: { type: 'string', description: 'Pasta do worktree, como list_worktrees mostra. Informe este ou branch_name.' }
      },
      required: []
    }
  },
  {
    name: 'prune_worktrees',
    description:
      'Roda git worktree prune: esquece os worktrees cujas pastas foram apagadas, liberando as branches deles para checkout. Não apaga pastas nem branches, e não mexe em worktrees que ainda existem ou estão travados (locked). Use quando list_worktrees mostrar pastas apagadas.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'list_unmerged_branches',
    description:
      'Compara cada branch (locais e as remotas sem cópia local) com a branch principal e diz quais ainda têm trabalho que não chegou nela e quais já estão integradas — inclusive as integradas por squash ou rebase merge, que o git sozinho ainda vê como "não mergeadas". Use quando o usuário perguntar o que falta mergear, o que já está na main ou quais branches podem ser apagadas. Usa as refs do último fetch: se o usuário quiser dados atuais do remoto, chame fetch_all antes.',
    parameters: {
      type: 'object',
      properties: {
        base_branch: {
          type: 'string',
          description: 'Branch com a qual comparar (ex: main, develop). Padrão: a branch padrão do remote (origin/main na maioria dos repositórios).'
        }
      },
      required: []
    }
  },
  {
    name: 'delete_merged_branches',
    description:
      'Apaga branches LOCAIS cujo trabalho já está todo na branch base (mergeadas, ou integradas por squash/rebase). Passe exatamente as branches que o usuário pediu — nunca acrescente outras por conta própria. Se o usuário pedir "todas as que já estão na main", chame list_unmerged_branches antes e passe só as que ela marcou como integradas. A tool recusa a chamada inteira se alguma branch tiver commits fora da base, for a atual, for só remota ou for protegida (main, master e a branch padrão nunca são apagadas). Não apaga nada no remoto.',
    parameters: {
      type: 'object',
      properties: {
        branch_names: { type: 'string', description: 'Branches locais a apagar, separadas por vírgula ou quebra de linha (ex: "feature/a, fix/b").' },
        base_branch: { type: 'string', description: 'Branch base usada na verificação. Padrão: a branch padrão do remote.' }
      },
      required: ['branch_names']
    }
  },
  {
    name: 'check_all_repos',
    description: 'Verifica em todos os repositórios recentes se há atualizações remotas pendentes.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'fetch_all',
    description: 'Executa fetch em todos os repositórios recentes com remote configurado.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'pull_repo',
    description: 'Executa pull em um repositório específico pelo caminho completo.',
    parameters: {
      type: 'object',
      properties: {
        repo_path: { type: 'string', description: 'Caminho completo do repositório.' }
      },
      required: ['repo_path']
    }
  },
  {
    name: 'pull_all',
    description: 'Executa pull em todos os repositórios que tiverem atualização remota detectada.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'push',
    description: 'Envia os commits da branch atual para o remote (origin). Configura o upstream automaticamente se a branch ainda não tiver.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'pull',
    description: 'Traz e aplica os commits novos do remote na branch atual.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'switch_branch',
    description:
      'Faz checkout para outra branch existente. Uma branch aberta em outro worktree não pode receber checkout aqui: para ela, use open_worktree.',
    parameters: {
      type: 'object',
      properties: {
        branch_name: { type: 'string', description: 'Nome da branch para qual mudar.' }
      },
      required: ['branch_name']
    }
  },
  {
    name: 'stash',
    description: 'Salva as mudanças não-commitadas em um stash, deixando o working tree limpo.',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Descrição opcional do stash.' }
      },
      required: []
    }
  },
  {
    name: 'stash_pop',
    description: 'Aplica um stash de volta no working tree e o remove da lista. Por padrão usa o stash mais recente.',
    parameters: {
      type: 'object',
      properties: {
        stash_ref: { type: 'string', description: 'Referência do stash (ex: stash@{0}). Padrão: stash@{0}.' }
      },
      required: []
    }
  },
  {
    name: 'show_in_history',
    description:
      'Abre a aba Histórico no commit indicado e o destaca no grafo de branches para o usuário ver, e diz em quais branches (locais e remotas) e tags o commit já está. Use para responder visualmente perguntas como "onde essa branch saiu da main?", "esse fix já está na release?" ou "qual commit introduziu isso?" — depois de localizar o commit com list_commits ou read_commit. Só leitura.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Commit a mostrar: hash, branch, tag, HEAD~2 etc.' }
      },
      required: ['ref']
    }
  },
  {
    name: 'explain_file_history',
    description:
      'Explica a história de um arquivo: quem escreveu cada parte (blame), os últimos commits que o mudaram e, se "line" for passado, qual commit mudou aquela linha por último, com a mensagem completa dele. Abre na tela a linha do tempo e a autoria do arquivo, com a linha destacada. Use para "por que essa linha está assim?" ou "quem mexeu nesse arquivo?". Só leitura.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Caminho do arquivo relativo à raiz do repositório.' },
        line: { type: 'string', description: 'Número da linha (1-based) a explicar. Opcional.' }
      },
      required: ['path']
    }
  },
  {
    name: 'list_tags',
    description: 'Lista as tags do repositório (nome, commit e data), da mais nova para a mais antiga.',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'create_tag',
    description:
      'Cria uma tag anotada (ex.: uma versão "v1.2.0") num commit, só localmente. Para publicar, chame push_tag depois, se o usuário quiser.',
    parameters: {
      type: 'object',
      properties: {
        tag_name: { type: 'string', description: 'Nome da tag, ex: v1.2.0.' },
        ref: { type: 'string', description: 'Commit onde criar a tag (hash, branch, HEAD). Padrão: HEAD.' },
        message: { type: 'string', description: 'Mensagem da tag. Padrão: o próprio nome.' }
      },
      required: ['tag_name']
    }
  },
  {
    name: 'publish_repository',
    description:
      'Cria o repositório no GitHub para o repositório local atual (que ainda não tem remote), liga-o como origin e envia a branch atual com upstream. Privado por padrão. Use quando o usuário pedir para publicar, subir ou criar o repositório no GitHub. Se já existir um origin, use push.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Nome do repositório no GitHub. Padrão: o nome da pasta.' },
        visibility: {
          type: 'string',
          description: 'private (padrão) ou public. Só use public se o usuário pedir explicitamente.',
          enum: ['private', 'public']
        },
        description: { type: 'string', description: 'Descrição curta do repositório (opcional).' },
        owner: { type: 'string', description: 'Conta ou organização dona. Padrão: a conta do usuário logado.' }
      },
      required: []
    }
  },
  {
    name: 'push_tag',
    description: 'Envia UMA tag local para o remote (origin). Nunca envia todas as tags de uma vez.',
    parameters: {
      type: 'object',
      properties: {
        tag_name: { type: 'string', description: 'Nome da tag a enviar.' }
      },
      required: ['tag_name']
    }
  },
  {
    name: 'prepare_release_notes',
    description:
      'Reúne os commits entre a última tag e HEAD (ou entre from_ref e to_ref) para você escrever notas de release em Markdown na sua resposta. Use quando o usuário pedir notas de release, changelog ou "o que mudou desde a última versão".',
    parameters: {
      type: 'object',
      properties: {
        from_ref: { type: 'string', description: 'Início (exclusivo): tag ou commit. Padrão: a tag mais recente antes de to_ref.' },
        to_ref: { type: 'string', description: 'Fim (inclusivo). Padrão: HEAD.' }
      },
      required: []
    }
  },
  {
    name: 'reorganize_local_commits',
    description:
      'Reorganiza os commits da branch atual que AINDA NÃO FORAM ENVIADOS: reordenar, juntar (squash/fixup), renomear (reword) ou descartar (drop). O usuário vê o plano visualmente e aprova antes. Commits já publicados nunca entram. O plano deve listar TODOS os commits locais, do mais antigo para o mais novo, um por linha: "pick <hash>", "reword <hash> <nova mensagem>", "squash <hash> [mensagem combinada]", "fixup <hash>" ou "drop <hash>". squash/fixup juntam o commit ao da linha anterior do plano. Use list_commits antes para ver quais commits são locais. Exemplo para juntar 3 commits de WIP: "pick a1b2c3d\\nfixup d4e5f6a\\nfixup 9f8e7d6".',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'O plano, uma linha por commit, do mais antigo para o mais novo.' }
      },
      required: ['plan']
    }
  }
]

// ---------------------------------------------------------------------------
// Human-approval rules and the textual tool-calling fallback protocol.
// Ported from AiToolService.BuildRulesSection() / BuildSystemPromptSection().
// ---------------------------------------------------------------------------

export const TOOL_RULES_SECTION = `You have access to tools that can perform actions on the user's Git repository.

CRITICAL RULES:
1. NEVER fabricate or report a tool result. Read-only tools run right away; any tool that changes the repository, a remote or GitHub only runs AFTER the user explicitly approves it.
2. Before each tool call, explain in plain text what you intend to do and why.
3. Call at most ONE tool per response. Wait for the result before chaining another tool.
4. If the user only asked a question, answer it — do NOT call a tool.
5. If the previous tool was cancelled by the user, do NOT immediately retry. Ask what they want instead.
6. Never end a response with only a stated intention ("I'll check...", "now I'll push...") and no tool call attached. If you're about to do something, attach the tool call for it in that same response — don't describe it and stop. The only reason to end a response without a tool call is because you're asking the user a question you need their answer to before continuing.
7. The approval card the app shows for each tool call IS the yes/no question. Never ask for permission in text ("Do you want me to run...?", "Should I...?") — call the tool and let the user approve or cancel it. You have no terminal: never offer to run commands in one, and never hand the user commands or buttons for something one of your tools does.
8. NEVER run, suggest or teach destructive Git commands, not even as a "manual step": push --force / --force-with-lease, reset --hard, checkout -- . / restore . over uncommitted work, filter-branch / filter-repo / BFG, rebase of pushed commits, clean -f / -fd / -fdx, stash drop / clear, branch -D (other than through delete_merged_branches, rule 9), deleting remote branches, reflog expire, gc --prune=now, deleting .git or re-cloning. A misread of the situation must never cost the user their repository. If only such a command would fix the problem, stop, explain what you found and the risk, and offer the safe alternatives that exist.
9. The ONLY way to delete branches is the delete_merged_branches tool, which re-verifies that each branch's work is already on the base and never deletes main, master or the default branch. Pass exactly the branches the user asked for — never add others on your own — and never try to delete a protected branch.`

/**
 * Tool arguments the way the tools read them: every value a string. Models
 * send JSON booleans, numbers and arrays too (`"draft": true`), and tools.ts
 * compares against strings (`a.draft === 'true'`), so a boolean read raw was
 * silently false. Lists become one item per line, which parsePathList and
 * parseBranchList split on (they also split on commas, so an item with a comma
 * in it still breaks — as it did before); null/undefined mean "not given".
 */
export function toToolArguments(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const args: Record<string, string> = {}
  for (const [rawKey, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || value === undefined) continue
    // A line break a model put inside the key (see sanitizeToolJson).
    const key = rawKey.trim()
    if (Array.isArray(value)) args[key] = value.map((v) => (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v))).join('\n')
    else if (typeof value === 'object') args[key] = JSON.stringify(value)
    else args[key] = String(value)
  }
  return args
}

// Only sent to providers that rejected a native `tools` array — teaching this
// textual format alongside native tools makes models blend the two and emit
// malformed JSON, exactly as the original C# comment warns.
export function buildTextualToolsPrompt(tools: ToolDefinition[]): string {
  const lines: string[] = [
    TOOL_RULES_SECTION,
    '',
    'To request a tool, append a SINGLE <tool_call> block at the END of your message in this exact format:',
    '',
    '<tool_call>',
    '{"tool":"<name>","args":{ ... }}',
    '</tool_call>',
    '',
    'The JSON must be valid and on a single line. Use ONLY the tool names listed below.',
    '',
    'Available tools:'
  ]

  for (const def of tools) {
    const params = Object.entries(def.parameters.properties)
    lines.push(`- ${def.name} — ${def.description}`)
    if (params.length === 0) {
      lines.push('  args: {}')
      continue
    }
    const argsList = params
      .map(([key, p]) => `"${key}"${def.parameters.required.includes(key) ? '' : '?'}: ${p.type}`)
      .join(', ')
    lines.push(`  args: { ${argsList} }`)
    for (const [key, p] of params) lines.push(`    - ${key}: ${p.description}`)
  }

  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Textual tool-call parsing — the fallback path for providers without native
// function-calling. Ported from AiToolService's regexes + TryReadToolCallJson
// + SanitizeToolJson, tolerant of the same key aliases and malformed JSON
// quirks smaller/local models produce.
// ---------------------------------------------------------------------------

const TOOL_CALL_TAG_REGEX = /<\s*tool[_\- ]?call\s*>\s*(\{[\s\S]*?\})\s*<\s*\/\s*tool[_\- ]?call\s*>/i
const FENCED_TOOL_CALL_REGEX = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/i
const TOOL_NAME_KEYS = ['tool', 'name', 'tool_name', 'toolname']
const TOOL_ARGS_KEYS = ['args', 'arguments', 'parameters', 'params', 'input']
const TOOL_WRAPPER_KEYS = ['function', 'tool_call', 'toolcall', 'tool_use']

// Repairs the JSON quirks models emit instead of losing the whole call to a
// parse error: raw line breaks and tabs inside a string (illegal in JSON, and
// sometimes mid-key, e.g. {"\ntool": "list_all_repos"}) become their escapes,
// so a multi-line body keeps its lines; a trailing comma before } or ] goes.
export function sanitizeToolJson(raw: string): string {
  let result = ''
  let inString = false
  let escaped = false

  for (const c of raw) {
    if (escaped) {
      result += c
      escaped = false
      continue
    }
    if (inString && c === '\\') {
      result += c
      escaped = true
      continue
    }
    if (c === '"') {
      inString = !inString
      result += c
      continue
    }
    if (inString && (c === '\n' || c === '\r' || c === '\t')) {
      result += c === '\n' ? '\\n' : c === '\r' ? '\\r' : '\\t'
      continue
    }
    if (!inString && (c === '}' || c === ']')) result = result.replace(/,\s*$/, '')
    result += c
  }

  return result.trim()
}

function findKey(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    for (const k of Object.keys(obj)) {
      if (k.trim().toLowerCase() === key.toLowerCase()) return obj[k]
    }
  }
  return undefined
}

function readToolCallObject(obj: Record<string, unknown>): ToolCallRequest | null {
  let current = obj

  // Unwrap nesting such as {"function":{"name":...,"arguments":...}}.
  for (let depth = 0; depth < 3; depth++) {
    const name = findKey(current, TOOL_NAME_KEYS)
    if (typeof name === 'string' && name.trim()) {
      const argsRaw = findKey(current, TOOL_ARGS_KEYS)
      let args: Record<string, string> = {}

      if (argsRaw && typeof argsRaw === 'object') {
        args = toToolArguments(argsRaw)
      } else if (typeof argsRaw === 'string' && argsRaw.trim()) {
        // OpenAI-compatible servers deliver arguments as a JSON string.
        // Unparseable even repaired: a malformed call, not one with no args.
        try {
          args = toToolArguments(JSON.parse(sanitizeToolJson(argsRaw)))
        } catch {
          return null
        }
      }

      return { id: `textual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: name.trim(), arguments: args }
    }

    const wrapper = findKey(current, TOOL_WRAPPER_KEYS)
    if (wrapper && typeof wrapper === 'object') {
      current = wrapper as Record<string, unknown>
      continue
    }
    return null
  }

  return null
}

export function parseTextualToolCall(text: string): { call: ToolCallRequest | null; textWithoutCall: string } {
  if (!text) return { call: null, textWithoutCall: text }

  const tagged = TOOL_CALL_TAG_REGEX.exec(text)
  const match = tagged ?? FENCED_TOOL_CALL_REGEX.exec(text)
  if (!match) return { call: null, textWithoutCall: text }

  const jsonText = match[1]
  try {
    const parsed = JSON.parse(sanitizeToolJson(jsonText))
    const call = parsed && typeof parsed === 'object' ? readToolCallObject(parsed) : null
    if (!call) return { call: null, textWithoutCall: text }
    // A plain ```json block is often just JSON being shown (a package.json has
    // "name"): without the tool_call tag, only a known tool makes it a call.
    if (!tagged && !TOOL_CATALOG.some((tool) => tool.name === call.name)) return { call: null, textWithoutCall: text }
    const textWithoutCall = (text.slice(0, match.index) + text.slice(match.index + match[0].length)).trim()
    return { call, textWithoutCall }
  } catch {
    return { call: null, textWithoutCall: text }
  }
}

// True when the text carries something that looks like a tool-call attempt,
// whether or not it actually parses — lets the caller report a malformed
// call instead of silently dropping the raw block into the chat.
export function looksLikeToolCall(text: string): boolean {
  return TOOL_CALL_TAG_REGEX.test(text)
}
