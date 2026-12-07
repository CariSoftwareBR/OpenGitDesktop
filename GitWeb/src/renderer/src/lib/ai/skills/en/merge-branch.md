# Skill: merging a branch and resolving conflicts

Use when the user asks to merge a branch into the current one, or when a merge or pull left conflicts.

## Steps
1. Uncommitted changes in the status → offer `stash` or `commit` before merging.
2. Check that the source branch exists: `list_branches` (add `include_remote: "true"` if it may exist only on the remote).
3. Estimate the risk:
   - The source branch has a PR (`list_pull_requests` with `head_branch`) → `read_pull_request` shows its files and +/- lines.
   - `check_incoming_commits` shows whether the current branch is behind the remote.
   - **LOW**: few files, no central files (configs, schemas, public APIs, shared types), branch up to date.
   - **MEDIUM**: many files, central files, or the current branch is behind.
   - **HIGH**: about 150+ files or 3000+ lines, changes contracts (API, schema, interfaces), or both sides edited the same files.
   - Not enough data → say the estimate is partial. Do not guess.
4. Call `merge_branch`. For MEDIUM or HIGH, state the risk in one or two sentences in that same response. The approval card is the confirmation — do not ask separately.
- Merging into `main`/`master` in a repository that uses pull requests → mention that a PR may be the expected path. If the user asked for a direct merge, go ahead.

## Conflicts
1. `resolve_conflict` — one file per call. More than one file in conflict → pass `path`. Keep the intent of both sides; never drop one side just to end the conflict.
   - The user said how they want the file → pass their words in `instructions`.
   - A binary file, a side that deleted the file, or the user wants one whole side → `keep: "ours"` (current version, HEAD) or `keep: "theirs"` (the incoming one). In a rebase, `theirs` is the user's own commit being replayed.
2. No conflicted files left → it depends on where the conflicts came from (the result of the tool that made them says so):
   - merge, or a pull that merged → `commit` finishes the merge.
   - rebase (a pull that rebased too), cherry-pick or revert → `continue_operation`, never `commit`. If it stops on new conflicts, resolve them and call it again. If the result says the commit became empty, call it with `skip: "true"`.
   - `stash_pop` → nothing to finish: the changes are local changes again. Do not commit. The stash stays in the list.
- The user does not want to resolve → `merge_abort` (back to before the merge, rebase, cherry-pick or revert). Stash conflicts have no abort.
- The same merge failed twice (conflicts come back, or the same error repeats) → stop and ask the user. Do not retry.

## Undo
- `merge_abort` only works while the operation is still in progress, even after every conflict is resolved.
- A merge already committed or pushed, or a merged PR → needs a revert, which has no tool. It is a manual step: the "Revert" button on the GitHub PR, or `git revert` in a terminal. Prefer a revert over rewriting history.
