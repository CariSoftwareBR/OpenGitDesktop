import type { SensitiveFinding } from './generated/SensitiveFinding'

// The IPC types come from the Rust backend: `cargo test` writes them.
export type { SensitiveFinding } from './generated/SensitiveFinding'
export type { SensitiveScanResult } from './generated/SensitiveScanResult'

// Files that should not go into a commit, by name (.env, private keys,
// credential stores). The backend (src-tauri/src/sensitive.rs) applies the
// same rules, scans the added lines for tokens too and enforces "block".
// Findings never carry the secret itself — only where it is and what it looks
// like — so nothing sensitive crosses IPC or reaches an AI prompt.

export type SensitiveKind = SensitiveFinding['kind']

/** What the app does when a commit carries a finding. */
export type SensitiveCheckMode = 'warn' | 'block'

// Templates meant to be committed: they document the variables, not the values.
const ENV_TEMPLATE = /^\.env(\.[^.]+)*\.(example|sample|template|dist|defaults)$/i

const NAME_RULES: { kind: SensitiveKind; test: (name: string, path: string) => boolean }[] = [
  {
    kind: 'envFile',
    // .envrc: direnv's file, usually a list of `export TOKEN=…`.
    test: (name) => (/^\.env(rc)?$/i.test(name) || /^\.env\..+/i.test(name)) && !ENV_TEMPLATE.test(name)
  },
  { kind: 'sshKey', test: (name) => /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/i.test(name) },
  { kind: 'privateKeyFile', test: (name) => /\.(pem|key|ppk)$/i.test(name) },
  { kind: 'keystore', test: (name) => /\.(p12|pfx|jks|keystore)$/i.test(name) },
  {
    kind: 'credentialsFile',
    test: (name, path) =>
      /^(\.git-credentials|\.netrc|_netrc|\.htpasswd|\.pgpass)$/i.test(name) ||
      /^(credentials|secrets?)\.(json|ya?ml|toml|xml)$/i.test(name) ||
      /^service[-_]?account.*\.json$/i.test(name) ||
      // Terraform state holds every resource's secrets in plain text.
      /^(terraform\.tfstate(\.backup)?|\.dockercfg)$/i.test(name) ||
      /(^|\/)\.(aws\/credentials|kube\/config)$/i.test(path)
  }
]

function baseName(path: string): string {
  const parts = path.split('/')
  return parts[parts.length - 1] ?? path
}

/** The name-based kind for a repository path (forward slashes), or null. */
export function sensitiveFileKind(path: string): SensitiveKind | null {
  const normalized = path.replace(/\\/g, '/')
  const name = baseName(normalized)
  if (name.toLowerCase().endsWith('.pub')) return null
  return NAME_RULES.find((rule) => rule.test(name, normalized))?.kind ?? null
}

