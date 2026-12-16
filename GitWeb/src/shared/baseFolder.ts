/** What the welcome screen learns about the folder chosen for repositories. */
export interface BaseFolderCheck {
  path: string
  // false: the folder will be created (its nearest existing parent is what `writable` checks).
  exists: boolean
  // Something other than a folder sits at that path.
  notFolder: boolean
  writable: boolean
  // The folder is itself a repository, not a folder that holds them.
  isRepository: boolean
  repositories: string[]
}
