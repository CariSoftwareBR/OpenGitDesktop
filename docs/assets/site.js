// Approval demo: each "go ahead" adds one step to the graph; "not now" adds nothing.
const demo = document.getElementById('demo')
const gitin = demo.querySelector('.gitin')
const still = matchMedia('(prefers-reduced-motion: reduce)')
const button = (name) => demo.querySelector(`[data-do="${name}"]`)

function showDemo(step, refused = false) {
  const over = refused || step === 3
  demo.dataset.step = step
  demo.toggleAttribute('data-refused', refused)
  for (const el of demo.querySelectorAll('[data-show]')) {
    el.hidden = el.dataset.show !== (refused ? 'refused' : String(step))
  }
  button('approve').hidden = button('refuse').hidden = over
  button('again').hidden = !over
  button('again').textContent = refused ? button('again').dataset.refused : button('again').dataset.done
  button(over ? 'again' : 'approve').focus({ preventScroll: true })
}

// Gitin nods at each approval and celebrates the last one.
function react(done) {
  if (still.matches) return
  const ease = 'cubic-bezier(0.16, 1, 0.3, 1)'
  gitin.animate(
    [{ transform: 'none' }, { transform: `translateY(${done ? -26 : -12}px) rotate(${done ? 180 : 0}deg)` }, { transform: `rotate(${done ? 360 : 0}deg)` }],
    { duration: done ? 900 : 420, easing: 'ease-in-out' }
  )
  if (!done) return
  for (let i = 0; i < 18; i++) {
    const dot = gitin.appendChild(Object.assign(document.createElement('b'), { className: 'spark' }))
    dot.style.background = `var(--${['blue', 'green', 'orange'][i % 3]})`
    const angle = (i / 18) * 2 * Math.PI
    const reach = 60 + (i % 4) * 22
    dot.animate(
      [{ transform: 'none', opacity: 1 }, { transform: `translate(${Math.cos(angle) * reach}px, ${Math.sin(angle) * reach}px) scale(0.3)`, opacity: 0 }],
      { duration: 1100, delay: 250, easing: ease, fill: 'both' }
    ).onfinish = () => dot.remove()
  }
}

// Every Gitin on the page looks at the pointer.
addEventListener('pointermove', (e) => {
  if (still.matches) return
  for (const g of document.querySelectorAll('.gitin')) {
    const box = g.getBoundingClientRect()
    const x = e.clientX - (box.x + box.width / 2)
    const y = e.clientY - (box.y + box.height / 2)
    const far = Math.max(Math.hypot(x, y), 120)
    g.style.setProperty('--look-x', x / far)
    g.style.setProperty('--look-y', y / far)
  }
}, { passive: true })

demo.addEventListener('click', (e) => {
  const action = e.target.closest('[data-do]')?.dataset.do
  const step = Number(demo.dataset.step)
  if (action === 'approve') {
    showDemo(step + 1)
    react(step === 2)
  }
  if (action === 'refuse') showDemo(step, true)
  if (action === 'again') showDemo(step === 3 ? 0 : step)
})

// App screens: without JavaScript they are simply listed one after the other.
const views = document.querySelector('.views')
const tabs = [...views.querySelectorAll('[role="tab"]')]

function showView(tab) {
  for (const t of tabs) {
    const on = t === tab
    t.setAttribute('aria-selected', on)
    t.tabIndex = on ? 0 : -1
    document.getElementById(t.getAttribute('aria-controls')).hidden = !on
  }
}

for (const t of tabs) {
  const panel = document.getElementById(t.getAttribute('aria-controls'))
  panel.setAttribute('role', 'tabpanel')
  panel.setAttribute('aria-labelledby', t.id)
  t.addEventListener('click', () => showView(t))
}
views.querySelector('.tabs').addEventListener('keydown', (e) => {
  const move = { ArrowRight: 1, ArrowLeft: -1 }[e.key]
  if (!move) return
  const next = tabs[(tabs.indexOf(document.activeElement) + move + tabs.length) % tabs.length]
  showView(next)
  next.focus()
})
views.dataset.ready = ''
views.querySelector('.tabs').hidden = false
showView(tabs[0])

// Copy buttons
for (const b of document.querySelectorAll('[data-copy]')) {
  const label = b.textContent
  b.addEventListener('click', async () => {
    await navigator.clipboard.writeText(b.previousElementSibling.textContent)
    b.textContent = b.dataset.copy
    setTimeout(() => (b.textContent = label), 1600)
  })
}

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
