// Records today's download totals and rewrites the page that shows them.
// GitHub only keeps a running total per file, so the day-by-day view exists
// only from the first recorded day on.
//
// Usage: node download-stats.mjs <folder>   (needs `gh` signed in, GITHUB_REPOSITORY)
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const folder = process.argv[2]
const repository = process.env.GITHUB_REPOSITORY
if (!folder || !repository) throw new Error('Usage: GITHUB_REPOSITORY=owner/repo node download-stats.mjs <folder>')

// Each column of the CSV, in order: which release files it adds up.
const COLUMNS = {
  windows: /\.exe$/,
  linux_deb: /\.deb$/,
  linux_appimage: /\.AppImage$/,
  macos_dmg: /\.dmg$/,
  macos_update: /\.app\.tar\.gz$|\.zip$/,
  update_checks: /^latest\.json$/
}
const names = Object.keys(COLUMNS)

const lines = execFileSync(
  'gh',
  ['api', '--paginate', `repos/${repository}/releases?per_page=100`, '--jq', '.[].assets[] | [.name, .download_count] | @tsv'],
  { encoding: 'utf8' }
)
const totals = Object.fromEntries(names.map((name) => [name, 0]))
for (const line of lines.split('\n').filter(Boolean)) {
  const [file, count] = line.split('\t')
  const name = names.find((candidate) => COLUMNS[candidate].test(file))
  if (name) totals[name] += Number(count)
}

const csvPath = join(folder, 'downloads.csv')
const today = new Date().toISOString().slice(0, 10)
const rows = (existsSync(csvPath) ? readFileSync(csvPath, 'utf8').trim().split('\n').slice(1) : [])
  .map((line) => line.split(','))
  // Run again on the same day: the newer count replaces the older one.
  .filter(([date]) => date !== today)
rows.push([today, ...names.map((name) => String(totals[name]))])
writeFileSync(csvPath, `${['date', ...names].join(',')}\n${rows.map((row) => row.join(',')).join('\n')}\n`)

// A total can drop when a release is deleted: that is not a negative day.
const since = (row, previous) => row.slice(1).map((total, i) => Math.max(0, Number(total) - Number(previous[i + 1])))
const table = rows
  .slice(1)
  .map((row, i) => `| ${row[0]} | ${since(row, rows[i]).join(' | ')} |`)
  .slice(-60)
  .reverse()
const header = 'Windows (.exe) | Linux (.deb) | Linux (.AppImage) | macOS (.dmg) | macOS (atualização) | Consultas de atualização'
const divider = '--: | --: | --: | --: | --: | --:'

writeFileSync(
  join(folder, 'README.md'),
  `# Downloads do OpenGitDesktop

Gerado uma vez por dia por \`.github/workflows/download-stats.yml\`, com os totais públicos das releases. O histórico completo está em [downloads.csv](downloads.csv).

## Total até ${today}

| ${header} |
| ${divider} |
| ${names.map((name) => totals[name]).join(' | ')} |

## Por dia

Cada linha conta desde o registro anterior.

| Dia | ${header} |
| --- | ${divider} |
${table.join('\n') || `| (a partir do segundo registro) |${' |'.repeat(names.length)}`}

## Como ler

- **Isto não conta pessoas.** No Windows e no Linux, uma atualização baixa o mesmo arquivo de uma instalação nova, e robôs também baixam.
- **Consultas de atualização** mostram uso: o app consulta ao abrir e a cada 10 minutos enquanto está aberto, até baixar uma versão nova.
`
)
console.log(rows.at(-1).join(','))
