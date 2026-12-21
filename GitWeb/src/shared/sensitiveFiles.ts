// Files that should not go into a commit, by name (.env, private keys,
// credential stores). The backend (src-tauri/src/sensitive.rs) applies the
// same rules, scans the added lines for tokens too and enforces "block".
// Findings never carry the secret itself — only where it is and what it looks
// like — so nothing sensitive crosses IPC or reaches an AI prompt.

export type SensitiveKind =
  | 'envFile'
  | 'privateKeyFile'
  | 'sshKey'
  | 'keystore'
  | 'credentialsFile'
  | 'privateKey'
  | 'githubToken'
  | 'gitlabToken'
  | 'awsKey'
  | 'openaiKey'
  | 'anthropicKey'
  | 'googleKey'
  | 'slackToken'
  | 'stripeKey'
  | 'npmToken'
  | 'genericSecret'

export interface SensitiveFinding {
  path: string
  kind: SensitiveKind
  /** 1-based line in the new file, for content findings. */
  line?: number
}

/** `truncated`: a scan cap was hit, so some content went unread (names still count). */
export interface SensitiveScanResult {
  findings: SensitiveFinding[]
  truncated: boolean
}

/** What the app does when a commit carries a finding. */
export type SensitiveCheckMode = 'warn' | 'block'

// Templates meant to be committed: they document the variables, not the values.
const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist|defaults)$/i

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

