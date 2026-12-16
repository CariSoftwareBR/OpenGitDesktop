import { create } from 'zustand'

/** The workflow file open in the Actions editor, shared with Gitin so it can read and change it. */
export interface WorkflowDraft {
  /** `.github/workflows/x.yml`; empty while a new file has no name yet. */
  path: string
  text: string
  /** Differs from what is on disk (a new file always does). */
  dirty: boolean
}

interface WorkflowDraftState {
  draft: WorkflowDraft | null
  /** The text before Gitin's last change, while it can still be undone. */
  beforeGitin: string | null
  open: (draft: WorkflowDraft) => void
  close: () => void
  /** The user's own edit (or the editor syncing name and saved state); it ends Gitin's undo. */
  update: (patch: Partial<WorkflowDraft>) => void
  /** Gitin replaces the text; resolves false when no editor is open. */
  setByGitin: (text: string) => boolean
  undoGitin: () => void
}

export const useWorkflowDraftStore = create<WorkflowDraftState>((set, get) => ({
  draft: null,
  beforeGitin: null,
  open: (draft) => set({ draft, beforeGitin: null }),
  close: () => set({ draft: null, beforeGitin: null }),
  update: (patch) =>
    set((state) => (state.draft ? { draft: { ...state.draft, ...patch }, beforeGitin: 'text' in patch ? null : state.beforeGitin } : {})),
  setByGitin: (text) => {
    const { draft, beforeGitin } = get()
    if (!draft) return false
    // Several changes in a row undo back to the user's own text.
    set({ draft: { ...draft, text, dirty: true }, beforeGitin: beforeGitin ?? draft.text })
    return true
  },
  undoGitin: () => {
    const { draft, beforeGitin } = get()
    if (draft && beforeGitin !== null) set({ draft: { ...draft, text: beforeGitin }, beforeGitin: null })
  }
}))
