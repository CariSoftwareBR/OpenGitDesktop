/// <reference types="vite/client" />

declare const __BUILD_TIME__: string
/** Short hash of the commit the build came from; '' when built outside a git checkout. */
declare const __BUILD_COMMIT__: string

/**
 * src/tauri/bootstrap.ts, aliased in vite.config.ts. Declared here so the UI's
 * type check does not walk into the bridge, which tsconfig.node.json checks.
 */
declare module '@backend' {
  export function startTauriBackend(): Promise<void>
}
