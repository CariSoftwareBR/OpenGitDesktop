/**
 * The recents live in the Rust backend (src-tauri/src/recent_repos.rs); the
 * renderer reaches them through the recentRepos:* channels. These are the two
 * calls the TypeScript backend still makes.
 */
import { invokeRust } from './desktop'
import type { RecentReposData } from '../shared/git'

export function listRecentRepositories(): Promise<RecentReposData> {
  return invokeRust('recentRepos:list')
}

/** Repositories that changed folder keep their place in the list and in their group. */
export function moveRecentRepositories(moves: { from: string; to: string }[]): Promise<RecentReposData> {
  return invokeRust('recentRepos:move', moves)
}
