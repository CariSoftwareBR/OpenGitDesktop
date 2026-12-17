// Escreve o feed que o atualizador da versão Electron (até a 0.1.95) lê:
// latest.yml no Windows, latest-linux.yml no Linux. Ele aponta para os
// instaladores do Tauri desta release, então quem ainda está no Electron
// recebe a versão nova pela atualização automática em vez de ficar parado.
// O instalador do Windows remove o app Electron (src-tauri/windows/hooks.nsh)
// e o .deb substitui o pacote antigo (src-tauri/tauri.linux.conf.json).
//
// Uso: node scripts/electron-update-feed.mjs <saída.yml> <instalador>...

import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** O conteúdo do .yml; o primeiro instalador é o padrão. */
export function electronUpdateFeed({ version, installers }) {
  const files = installers.map((path) => ({
    url: basename(path),
    sha512: createHash('sha512').update(readFileSync(path)).digest('base64'),
    size: statSync(path).size
  }))
  const lines = [`version: ${version}`, 'files:']
  for (const file of files) {
    lines.push(`  - url: ${file.url}`, `    sha512: ${file.sha512}`, `    size: ${file.size}`)
  }
  lines.push(`path: ${files[0].url}`, `sha512: ${files[0].sha512}`, `releaseDate: '${new Date().toISOString()}'`, '')
  return lines.join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, ...installers] = process.argv.slice(2)
  if (!output || installers.length === 0) {
    console.error('Uso: node scripts/electron-update-feed.mjs <saída.yml> <instalador>...')
    process.exit(1)
  }
  const projectDir = join(dirname(fileURLToPath(import.meta.url)), '..')
  const { version } = JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8'))
  writeFileSync(output, electronUpdateFeed({ version, installers }))
  console.log(`${output}: ${installers.map((path) => basename(path)).join(', ')}`)
}
