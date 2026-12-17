// Monta o latest.json, o feed do atualizador do Tauri, a partir das
// assinaturas (.sig) que o build deixa ao lado de cada pacote de atualização.
// Uma vez só, depois de todos os builds: cada job de plataforma mesclando o
// seu no mesmo arquivo da release podia apagar o de outro que terminasse junto.
//
// Uso: node scripts/updater-manifest.mjs <saída.json> <tag> <notas.md> <arquivo.sig>...

import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO = 'CariSoftwareBR/OpenGitDesktop'

// Pacote de atualização -> chaves do latest.json: `{os}-{arch}`, que versões
// antigas do plugin leem, e `{os}-{arch}-{pacote}`, que as novas preferem.
const PLATFORMS = [
  [/-setup\.exe$/, ['windows-x86_64', 'windows-x86_64-nsis']],
  [/_aarch64\.app\.tar\.gz$/, ['darwin-aarch64', 'darwin-aarch64-app']],
  [/_(x64|x86_64)\.app\.tar\.gz$/, ['darwin-x86_64', 'darwin-x86_64-app']],
  [/\.AppImage$/, ['linux-x86_64', 'linux-x86_64-appimage']],
  [/\.deb$/, ['linux-x86_64-deb']]
]

/** `signatures`: caminhos dos .sig, cada um com o nome do pacote + ".sig", como na release. */
export function updaterManifest({ version, tag, notes, signatures }) {
  const platforms = {}
  for (const sigPath of signatures) {
    const asset = basename(sigPath).replace(/\.sig$/, '')
    const keys = PLATFORMS.find(([pattern]) => pattern.test(asset))?.[1]
    if (!keys) continue
    const entry = {
      signature: readFileSync(sigPath, 'utf8').trim(),
      url: `https://github.com/${REPO}/releases/download/${tag}/${asset}`
    }
    for (const key of keys) platforms[key] = entry
  }
  if (Object.keys(platforms).length === 0) throw new Error('Nenhuma assinatura de pacote de atualização encontrada.')
  return { version, notes, pub_date: new Date().toISOString(), platforms }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, tag, notesPath, ...signatures] = process.argv.slice(2)
  if (!output || !tag || !notesPath || signatures.length === 0) {
    console.error('Uso: node scripts/updater-manifest.mjs <saída.json> <tag> <notas.md> <arquivo.sig>...')
    process.exit(1)
  }
  const manifest = updaterManifest({ version: tag.replace(/^v/, ''), tag, notes: readFileSync(notesPath, 'utf8'), signatures })
  writeFileSync(output, JSON.stringify(manifest, null, 2))
  console.log(`${output}: ${Object.keys(manifest.platforms).join(', ')}`)
}
