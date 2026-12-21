const still = matchMedia('(prefers-reduced-motion: reduce)')
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const mix = (a, b, k) => a + (b - a) * k

// ── The branch line and Gitin ────────────────────────────────────────────────
// The line runs through every .stop, top to bottom. The width of a stop is
// Gitin's size when he gets there.
const main = document.getElementById('main')
const gitin = document.getElementById('gitin')
const track = main.querySelector('.track')
const [ahead, done] = track.querySelectorAll('path')
const headings = [...main.querySelectorAll('.lane h2, .facts, .points, .providers, .downloads, .ways')]
let stops = []
let beats = [] // [scroll, y]: where Gitin is at each scroll position
let nodes = []
let tones = [] // where each section starts, and its colour
let shown
let y = 0

function measure() {
  const top = main.getBoundingClientRect().top
  stops = [...main.querySelectorAll('.stop')].map((el) => {
    const r = el.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top - top + r.height / 2, size: r.width, hold: 'hold' in el.dataset }
  })
  const max = document.documentElement.scrollHeight - innerHeight
  beats = stops.map((s, i) => [i ? s.y - innerHeight * 0.5 : 0, s.y])
  // On a held stop he stays put until it is about to leave the screen, then catches up.
  const held = stops.findIndex((s) => s.hold)
  beats[held][0] = stops[held].y - innerHeight * 0.42
  beats.splice(held + 1, 0, [stops[held].y - innerHeight * 0.1, stops[held].y])
  beats.at(-1)[0] = Math.min(max - 40, stops.at(-1).y - innerHeight * 0.4)
  for (let i = 1; i < beats.length; i++) beats[i][0] = Math.max(beats[i][0], beats[i - 1][0] + 1)

  const line = stops.map((s, i) => {
    if (!i) return `M${s.x} ${s.y}`
    const p = stops[i - 1]
    const mid = (p.y + s.y) / 2
    return `C${p.x} ${mid} ${s.x} ${mid} ${s.x} ${s.y}`
  })
  ahead.setAttribute('d', line.join(''))
  done.setAttribute('d', line.join(''))

  // One commit per block of content, wherever the line runs down the rail.
  const g = track.querySelector('g')
  g.textContent = ''
  nodes = headings.map((el) => {
    const r = el.getBoundingClientRect()
    const at = r.top - top + (el.tagName === 'H2' ? Math.min(r.height / 2, 40) : 16)
    const c = g.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'circle'))
    c.setAttribute('cx', place(at).x)
    c.setAttribute('cy', at)
    return { c, at }
  })
  tones = [...main.querySelectorAll('[data-tone]')].filter((el) => el !== gitin).map((el) => ({ tone: el.dataset.tone, color: getComputedStyle(el).backgroundColor, top: el.getBoundingClientRect().top - top }))
}

// Point of the line (and size) at a given height. Between two stops the line is a
// curve with vertical ends, so its x follows from y.
function place(at) {
  const i = clamp(stops.findIndex((s) => s.y >= at), 1, stops.length - 1)
  const a = stops[i - 1]
  const b = stops[i]
  const goal = clamp((at - a.y) / (b.y - a.y), 0, 1)
  let lo = 0
  let hi = 1
  for (let n = 0; n < 22; n++) {
    const t = (lo + hi) / 2
    if (1.5 * t - 1.5 * t * t + t * t * t < goal) lo = t
    else hi = t
  }
  const k = lo * lo * (3 - 2 * lo)
  // Big stops shrink early, so he is small before he reaches the text.
  const s = a.size > b.size ? Math.min(1, k * 1.25) : k
  return { x: mix(a.x, b.x, k), size: mix(a.size, b.size, s) }
}

function heightAt(scroll) {
  const i = beats.findIndex((b) => b[0] >= scroll)
  if (i === 0) return beats[0][1]
  if (i < 0) return beats.at(-1)[1]
  const [a, b] = [beats[i - 1], beats[i]]
  return mix(a[1], b[1], (scroll - a[0]) / (b[0] - a[0]))
}

// ── His face ─────────────────────────────────────────────────────────────────
const pointer = { x: 0, y: 0, at: -1e9 }
const look = { x: 0, y: 0 }
let lastSeen = performance.now()
let moodUntil = 0
let tilt = 0
let hop = 0
let arrived = false
let last = 0

function mood(name, ms) {
  if (name) gitin.dataset.mood = name
  else delete gitin.dataset.mood
  moodUntil = ms ? performance.now() + ms : 0
}

function wake() {
  lastSeen = performance.now()
  if (gitin.dataset.mood === 'sleeping' && !moodUntil) mood()
}

function cheer(big) {
  if (still.matches) return
  mood('happy', big ? 2600 : 1100)
  gitin.querySelector('.orb').animate(
    big
      ? [{ transform: 'none' }, { transform: 'translateY(0.06em) scale(1.08, 0.88)', offset: 0.15 }, { transform: 'translateY(-0.3em) rotate(180deg)', offset: 0.5 }, { transform: 'rotate(360deg)' }]
      : [{ transform: 'none' }, { transform: 'translateY(0.04em) scale(1.06, 0.92)' }, { transform: 'translateY(-0.13em) scale(0.97, 1.04)' }, { transform: 'none' }],
    { duration: big ? 1000 : 480, easing: 'ease-in-out' }
  )
  if (!big) return
  const reach = gitin.offsetWidth
  for (let i = 0; i < 28; i++) {
    const dot = gitin.appendChild(Object.assign(document.createElement('b'), { className: 'spark' }))
    dot.style.background = ['#fff', '#0a0a0b', 'var(--green)', 'var(--amber)'][i % 4]
    const angle = (i / 28) * 2 * Math.PI
    const far = reach * (0.75 + (i % 5) * 0.14)
    dot.animate(
      [{ transform: 'none', opacity: 1 }, { transform: `translate(${Math.cos(angle) * far}px, ${Math.sin(angle) * far}px) scale(0.4)`, opacity: 0 }],
      { duration: 1300, delay: 260, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'both' }
    ).onfinish = () => dot.remove()
  }
}

function frame(now) {
  // Easing by elapsed time, so he keeps up at any frame rate.
  const dt = Math.min(1, (now - last) / 1000)
  last = now
  const ease = (rate) => (still.matches ? 1 : 1 - Math.exp(-rate * dt))
  const goal = heightAt(scrollY)
  const before = place(y).x
  y = Math.abs(goal - y) < 0.3 ? goal : mix(y, goal, ease(13))
  const p = place(y)
  const top = y - scrollY + main.offsetTop

  tilt = still.matches ? 0 : mix(tilt, clamp((p.x - before) * 1.4, -26, 26), ease(10))
  gitin.style.fontSize = `${p.size.toFixed(1)}px`
  gitin.style.transform = `translate(${(p.x - p.size / 2).toFixed(1)}px, ${(top - p.size / 2 + hop).toFixed(1)}px) rotate(${tilt.toFixed(2)}deg)`
  done.style.clipPath = `inset(-20px -20px calc(100% - ${y.toFixed(1)}px) -20px)`
  for (const n of nodes) n.c.classList.toggle('passed', n.at <= y)

  // He looks at the pointer; with none around, where he is going, or here and there.
  let gx = Math.sin(now / 1700) * 0.55
  let gy = Math.sin(now / 2300) * 0.25
  if (Math.abs(goal - y) > 6) {
    gx = clamp((p.x - before) / 6, -1, 1)
    gy = Math.sign(goal - y) * 0.9
  } else if (now - pointer.at < 6000) {
    const dx = pointer.x - p.x
    const dy = pointer.y - top
    const far = Math.max(Math.hypot(dx, dy), p.size * 0.6)
    gx = dx / far
    gy = dy / far
  }
  look.x = mix(look.x, gx, ease(9))
  look.y = mix(look.y, gy, ease(9))
  gitin.style.setProperty('--look-x', look.x.toFixed(3))
  gitin.style.setProperty('--look-y', look.y.toFixed(3))

  if (moodUntil && now > moodUntil) mood()
  if (!moodUntil && now - lastSeen > 25000) mood('sleeping')

  const zone = tones.findLast((t) => t.top <= y)?.tone ?? 'blue'
  gitin.dataset.tone = zone === 'amber' && demo.dataset.step === '3' ? 'green' : zone

  // The scrollbar takes the colour of the section on screen.
  const zoneColor = tones.findLast((t) => t.top <= scrollY + innerHeight / 2)?.color
  if (zoneColor !== shown) document.documentElement.style.setProperty('--zone', (shown = zoneColor))

  const end = y >= stops.at(-1).y - 2
  if (end && !arrived) cheer(true)
  arrived = end
  if (!still.matches && !document.hidden) requestAnimationFrame(frame)
}

// ── Approval demo ────────────────────────────────────────────────────────────
// Each "go ahead" adds one step to the graph; "not now" adds nothing.
const demo = document.getElementById('demo')
const button = (name) => demo.querySelector(`[data-do="${name}"]`)

function showDemo(step, refused = false) {
  const over = refused || step === 3
  demo.dataset.step = step
  for (const el of demo.querySelectorAll('[data-show]')) {
    el.hidden = el.dataset.show !== (refused ? 'refused' : String(step))
  }
  button('approve').hidden = button('refuse').hidden = over
  button('again').hidden = !over
  button('again').textContent = refused ? button('again').dataset.refused : button('again').dataset.done
  button(over ? 'again' : 'approve').focus({ preventScroll: true })
}

demo.addEventListener('click', (e) => {
  const action = e.target.closest('[data-do]')?.dataset.do
  const step = Number(demo.dataset.step)
  if (action === 'approve') {
    showDemo(step + 1)
    cheer(step === 2)
  }
  if (action === 'refuse') {
    showDemo(step, true)
    mood('sad', 2200)
  }
  if (action === 'again') showDemo(step === 3 ? 0 : step)
  if (still.matches) requestAnimationFrame(frame)
})

// ── App screens: each card steps back as the next one covers it ──────────────
const cards = [...document.querySelectorAll('.views figure')]
function pile() {
  if (still.matches) return
  for (let i = 0; i < cards.length - 1; i++) {
    const gap = cards[i + 1].getBoundingClientRect().top - cards[i].getBoundingClientRect().top
    const covered = clamp(1 - gap / cards[i].offsetHeight, 0, 1)
    cards[i].style.transform = covered ? `scale(${1 - covered * 0.05})` : ''
  }
}

// ── Start ────────────────────────────────────────────────────────────────────
function relayout() {
  measure()
  if (still.matches) requestAnimationFrame(frame)
}
measure()
y = heightAt(scrollY)
gitin.classList.add('riding')
if (!still.matches) {
  // He wakes up as the page opens.
  gitin.dataset.mood = 'sleeping'
  setTimeout(() => cheer(false), 900)
}
requestAnimationFrame(frame)
new ResizeObserver(relayout).observe(main)
addEventListener('resize', relayout)
addEventListener('scroll', () => {
  wake()
  pile()
  if (still.matches) requestAnimationFrame(frame)
}, { passive: true })
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !still.matches) requestAnimationFrame(frame)
})
addEventListener('pointermove', (e) => {
  wake()
  if (e.pointerType === 'touch') return
  pointer.x = e.clientX
  pointer.y = e.clientY
  pointer.at = performance.now()
}, { passive: true })
addEventListener('keydown', wake)
gitin.addEventListener('click', () => cheer(gitin.dataset.mood === 'happy'))

// ── Copy buttons ─────────────────────────────────────────────────────────────
for (const b of document.querySelectorAll('[data-copy]')) {
  const label = b.textContent
  b.addEventListener('click', async () => {
    await navigator.clipboard.writeText(b.previousElementSibling.textContent)
    b.textContent = b.dataset.copy
    setTimeout(() => (b.textContent = label), 1600)
  })
}

// ── Downloads ────────────────────────────────────────────────────────────────
// Main button: names the visitor's system. Only Windows has a single installer;
// macOS and Linux go to the list, where the right file can be picked.
const cta = document.getElementById('cta')
const ua = navigator.userAgent
const system = /Android|iPhone|iPad/.test(ua) ? '' : /Windows/.test(ua) ? 'windows' : /Mac/.test(ua) ? 'macos' : /Linux/.test(ua) ? 'linux' : ''
if (system) cta.querySelector('span').textContent = cta.dataset[system]

// File names carry the version, so the direct links come from the latest release.
// If GitHub does not answer, every link still opens the releases page.
const latest = document.querySelector('#version a')
fetch(latest.href.replace('github.com/', 'api.github.com/repos/'))
  .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
  .then((release) => {
    const fileFor = (suffix) => release.assets.find((a) => a.name.endsWith(suffix))?.browser_download_url
    for (const a of document.querySelectorAll('[data-asset]')) a.href = fileFor(a.dataset.asset) ?? a.href
    if (system === 'windows') cta.href = fileFor('_x64-setup.exe') ?? cta.href
    latest.textContent = release.tag_name
    latest.parentElement.hidden = false
  })
  .catch(() => {})
