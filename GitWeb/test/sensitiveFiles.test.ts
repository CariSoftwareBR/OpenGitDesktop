import { describe, expect, it } from 'vitest'
import { sensitiveFileKind } from '../src/shared/sensitiveFiles'

describe('sensitiveFileKind', () => {
  it('flags env files but not their templates', () => {
    expect(sensitiveFileKind('.env')).toBe('envFile')
    expect(sensitiveFileKind('app/.env.production')).toBe('envFile')
    expect(sensitiveFileKind('.env.local')).toBe('envFile')
    expect(sensitiveFileKind('.envrc')).toBe('envFile')
    expect(sensitiveFileKind('.environment')).toBeNull()
    expect(sensitiveFileKind('.env.example')).toBeNull()
    expect(sensitiveFileKind('config/.env.sample')).toBeNull()
  })

  it('flags keys and credential stores, not public keys or ordinary files', () => {
    expect(sensitiveFileKind('home/.ssh/id_ed25519')).toBe('sshKey')
    expect(sensitiveFileKind('home/.ssh/id_ed25519.pub')).toBeNull()
    expect(sensitiveFileKind('certs/server.pem')).toBe('privateKeyFile')
    expect(sensitiveFileKind('android/release.keystore')).toBe('keystore')
    expect(sensitiveFileKind('.git-credentials')).toBe('credentialsFile')
    expect(sensitiveFileKind('gcp/service-account-prod.json')).toBe('credentialsFile')
    expect(sensitiveFileKind('.aws/credentials')).toBe('credentialsFile')
    expect(sensitiveFileKind('src\\secrets.yml')).toBe('credentialsFile')
    expect(sensitiveFileKind('src/environment.ts')).toBeNull()
    expect(sensitiveFileKind('docs/keyboard.md')).toBeNull()
  })
})

describe('sensitiveFileKind gaps', () => {
  it('flags terraform state, kubeconfig and the old docker config', () => {
    expect(sensitiveFileKind('infra/terraform.tfstate')).toBe('credentialsFile')
    expect(sensitiveFileKind('infra/terraform.tfstate.backup')).toBe('credentialsFile')
    expect(sensitiveFileKind('home/.kube/config')).toBe('credentialsFile')
    expect(sensitiveFileKind('.dockercfg')).toBe('credentialsFile')
    expect(sensitiveFileKind('src/kube/config.ts')).toBeNull()
  })
})

