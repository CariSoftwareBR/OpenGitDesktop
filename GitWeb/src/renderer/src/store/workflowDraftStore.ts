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
  /** Which opening of the editor `draft` is: another workflow opened is another draft, even with the same path. */
  draftId: number
  /** The text before Gitin's last change, while it can still be undone. */
  beforeGitin: string | null
  /** The draft and text Gitin last saw (in its context or by reading it): what its next change was written against. */
  seenByGitin: { draftId: number; text: string } | null
  open: (draft: WorkflowDraft) => void
  close: () => void
  /** The user's own edit (or the editor syncing name and saved state); it ends Gitin's undo. */
  update: (patch: Partial<WorkflowDraft>) => void
  /** Records the text Gitin is shown now. */
  markSeenByGitin: () => void
  /**
   * Gitin replaces the text: 'closed' when no editor is open, 'changed' when the text or the workflow is not
   * the one Gitin last saw (the user typed, or opened another workflow, while it wrote), so nothing is lost.
   */
  setByGitin: (text: string) => 'done' | 'closed' | 'changed'
  undoGitin: () => void
}

export const useWorkflowDraftStore = create<WorkflowDraftState>((set, get) => ({
  draft: null,
  draftId: 0,
  beforeGitin: null,
  seenByGitin: null,
  open: (draft) => set((state) => ({ draft, draftId: state.draftId + 1, beforeGitin: null })),
  close: () => set({ draft: null, beforeGitin: null }),
  update: (patch) =>
    set((state) => (state.draft ? { draft: { ...state.draft, ...patch }, beforeGitin: 'text' in patch ? null : state.beforeGitin } : {})),
  markSeenByGitin: () => {
    const { draft, draftId } = get()
    set({ seenByGitin: draft ? { draftId, text: draft.text } : null })
  },
  setByGitin: (text) => {
    const { draft, draftId, beforeGitin, seenByGitin } = get()
    if (!draft) return 'closed'
    if (seenByGitin?.draftId !== draftId || seenByGitin.text !== draft.text) return 'changed'
    // Several changes in a row undo back to the user's own text.
    set({ draft: { ...draft, text, dirty: true }, beforeGitin: beforeGitin ?? draft.text, seenByGitin: { draftId, text } })
    return 'done'
  },
  undoGitin: () => {
    const { draft, beforeGitin } = get()
    if (draft && beforeGitin !== null) set({ draft: { ...draft, text: beforeGitin }, beforeGitin: null })
  }
}))
