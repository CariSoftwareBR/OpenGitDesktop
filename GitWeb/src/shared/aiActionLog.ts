// The assistant's action log: every action that would change something,
// with what the user decided and how it ended. Read-only lookups are left out —
// they run on their own and would bury the decisions that matter.

export type AiActionSeverity = 'write' | 'danger'
/** approved: the user clicked approve. rejected: cancelled. blocked: a rule in Settings stopped it before the card. */
export type AiActionDecision = 'approved' | 'rejected' | 'blocked'
export type AiActionOutcome = 'completed' | 'failed'

export interface AiActionEntry {
  id: string
  /** ISO time. */
  at: string
  repoPath: string | null
  tool: string
  headline: string
  severity: AiActionSeverity
  decision: AiActionDecision
  /** Only for approved actions. */
  outcome: AiActionOutcome | null
  /** The result or the reason, shortened. */
  detail: string | null
}

export type NewAiActionEntry = Omit<AiActionEntry, 'id' | 'at'>

// Limits and validation: src-tauri/src/ai_action_log.rs.
