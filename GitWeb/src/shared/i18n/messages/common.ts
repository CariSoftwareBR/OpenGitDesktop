// Strings shared by several screens, plus the app shell (App.tsx).

const ptBR = {
  cancel: 'Cancelar',
  close: 'Fechar',
  confirm: 'Confirmar',
  save: 'Salvar',
  delete: 'Excluir',
  retry: 'Tentar novamente',
  loading: 'Carregando…',
  dismissError: 'Fechar aviso de erro',
  dismissSuccess: 'Fechar aviso de sucesso',
  resizeAiChat: 'Redimensionar chat de IA',
  aiChat: 'Chat de IA',
  openAiChat: 'Conversar com o Gitin',
  translate: 'Traduzir com a IA',
  showOriginal: 'Ver o original',
  showImage: 'Mostrar imagem',
  translatedByAi: 'traduzido pela IA',
  // Gitin (said "guitin"), the assistant: friendly, warm and welcoming, like a friend at your side.
  gitin: {
    name: 'Gitin',
    hello: (hour: number) =>
      `${hour >= 5 && hour < 12 ? 'Bom dia' : hour >= 12 && hour < 18 ? 'Boa tarde' : 'Boa noite'}!`,
    welcome:
      'Bora cuidar do seu repositório? Me pede o que precisar: um commit, uma branch, um PR ou só uma explicação.',
    status: {
      idle: 'Tô por aqui',
      sleeping: 'Cochilando…',
      thinking: 'Pensando…',
      working: 'Mexendo no repo…',
      idea: 'Tenho uma resposta!',
      pending: (n: number) => (n === 1 ? 'Esperando seu OK' : `${n} OKs pendentes`),
      error: 'Algo deu errado'
    },
  }
}

type M = typeof ptBR

const en: M = {
  cancel: 'Cancel',
  close: 'Close',
  confirm: 'Confirm',
  save: 'Save',
  delete: 'Delete',
  retry: 'Try again',
  loading: 'Loading…',
  dismissError: 'Dismiss error',
  dismissSuccess: 'Dismiss success message',
  resizeAiChat: 'Resize AI chat',
  aiChat: 'AI chat',
  openAiChat: 'Talk to Gitin',
  translate: 'Translate with AI',
  showOriginal: 'See the original',
  showImage: 'Show image',
  translatedByAi: 'translated by AI',
  gitin: {
    name: 'Gitin',
    hello: (hour) =>
      `${hour >= 5 && hour < 12 ? 'Good morning' : hour >= 12 && hour < 18 ? 'Good afternoon' : 'Good evening'}!`,
    welcome:
      'Shall we look after your repository? Ask me for whatever you need: a commit, a branch, a PR or just an explanation.',
    status: {
      idle: "I'm around",
      sleeping: 'Napping…',
      thinking: 'Thinking…',
      working: 'Working on the repo…',
      idea: 'Got an answer!',
      pending: (n) => (n === 1 ? 'Waiting for your OK' : `${n} OKs pending`),
      error: 'Something went wrong'
    },
  }
}

const es: M = {
  cancel: 'Cancelar',
  close: 'Cerrar',
  confirm: 'Confirmar',
  save: 'Guardar',
  delete: 'Eliminar',
  retry: 'Reintentar',
  loading: 'Cargando…',
  dismissError: 'Cerrar aviso de error',
  dismissSuccess: 'Cerrar aviso de éxito',
  resizeAiChat: 'Redimensionar chat de IA',
  aiChat: 'Chat de IA',
  openAiChat: 'Hablar con Gitin',
  translate: 'Traducir con la IA',
  showOriginal: 'Ver el original',
  showImage: 'Mostrar imagen',
  translatedByAi: 'traducido por la IA',
  gitin: {
    name: 'Gitin',
    hello: (hour) =>
      `${hour >= 5 && hour < 12 ? '¡Buenos días' : hour >= 12 && hour < 20 ? '¡Buenas tardes' : '¡Buenas noches'}!`,
    welcome:
      '¿Cuidamos tu repositorio? Pídeme lo que necesites: un commit, una rama, un PR o solo una explicación.',
    status: {
      idle: 'Por aquí ando',
      sleeping: 'Echando una siesta…',
      thinking: 'Pensando…',
      working: 'Trabajando en el repo…',
      idea: '¡Tengo una respuesta!',
      pending: (n) => (n === 1 ? 'Esperando tu OK' : `${n} OK pendientes`),
      error: 'Algo salió mal'
    },
  }
}

export default { 'pt-BR': ptBR, en, es }
