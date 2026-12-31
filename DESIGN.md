---
name: OpenGitDesktop
description: Design system for OpenGitDesktop — a cross-platform desktop Git client with supervised AI assistance.
colors:
  window-frame: "#000000"
  midnight-base: "#131417"
  obsidian-panel: "#1a1b1f"
  coal-raised: "#24262b"
  hover-overlay: "#ffffff0d"
  active-overlay: "#479ffa14"
  primary-text: "#ffffff"
  secondary-text: "#9aa2aa"
  tertiary-text: "#999999"
  default-border: "#ffffff14"
  focus-border: "#479ffa"
  command-blue: "#479ffa"
  command-blue-soft: "#479ffa1f"
  attention-orange: "#ffa16c"
  attention-orange-soft: "#ffa16c1a"
  success-green: "#4ebe96"
  success-green-soft: "#4ebe961a"
  danger-red: "#ec7070"
  danger-red-soft: "#2c2022"
  danger-fill: "#c24848"
  danger-fill-hover: "#ad3e3e"
  on-danger: "#ffffff"
  field-border: "#ffffff57"
  diff-add-ink: "#4ebe96"
  diff-hunk-ink: "#479ffa"
  diff-meta-ink: "#999999"
  diff-gutter-ink: "#94969a"
  warning-amber: "#f2b84b"
  warning-amber-soft: "#f2b84b1f"
  action-surface: "#e6e6e6"
  action-ink: "#000000"
themeVariants:
  # `colors` above is the dark theme and the default/fallback. Each variant
  # below overrides the same role set for a different canvas/contrast
  # combination; roles not listed keep their dark-theme value unless a
  # component-level exception says otherwise. Selection between variants is
  # app logic (prefers-color-scheme + prefers-contrast + manual override),
  # not a design decision recorded here.
  light:
    window-frame: "#e6e3dd"
    midnight-base: "#f6f5f3"
    obsidian-panel: "#ffffff"
    coal-raised: "#ececea"
    hover-overlay: "#00000009"
    active-overlay: "#195cbd14"
    primary-text: "#14171a"
    secondary-text: "#4d5761"
    tertiary-text: "#5f6873"
    default-border: "#00000014"
    focus-border: "#195cbd"
    command-blue: "#195cbd"
    command-blue-soft: "#195cbd14"
    attention-orange: "#96490c"
    attention-orange-soft: "#96490c14"
    success-green: "#116848"
    success-green-soft: "#11684814"
    danger-red: "#c22b2b"
    danger-red-soft: "#fbe9e9"
    danger-fill: "#c22b2b"
    danger-fill-hover: "#a82424"
    on-danger: "#ffffff"
    field-border: "#0000006b"
    diff-add-ink: "#136f4d"
    diff-hunk-ink: "#1b5fc1"
    diff-meta-ink: "#646d78"
    diff-gutter-ink: "#646d78"
    warning-amber: "#8a5a00"
    warning-amber-soft: "#8a5a0014"
    action-surface: "#262b30"
    action-ink: "#ffffff"
  dark-hc:
    window-frame: "#000000"
    midnight-base: "#000000"
    obsidian-panel: "#000000"
    coal-raised: "#0d0d0d"
    hover-overlay: "#ffffff26"
    active-overlay: "#7fc4ff26"
    primary-text: "#ffffff"
    secondary-text: "#e6e6e6"
    tertiary-text: "#cfcfcf"
    default-border: "#ffffff66"
    focus-border: "#7fc4ff"
    command-blue: "#7fc4ff"
    command-blue-soft: "#7fc4ff33"
    attention-orange: "#ffb366"
    attention-orange-soft: "#ffb36633"
    success-green: "#5be8ac"
    success-green-soft: "#5be8ac33"
    danger-red: "#ff6b6b"
    danger-red-soft: "#3a1414"
    danger-fill: "#ff6b6b"
    danger-fill-hover: "#ff8585"
    on-danger: "#000000"
    field-border: "#ffffff66"
    diff-add-ink: "#5be8ac"
    diff-hunk-ink: "#7fc4ff"
    diff-meta-ink: "#cfcfcf"
    diff-gutter-ink: "#cfcfcf"
    warning-amber: "#ffd166"
    warning-amber-soft: "#ffd16633"
    action-surface: "#f0f0f0"
    action-ink: "#000000"
  light-hc:
    window-frame: "#ffffff"
    midnight-base: "#ffffff"
    obsidian-panel: "#ffffff"
    coal-raised: "#f2f2f2"
    hover-overlay: "#00000026"
    active-overlay: "#0050b326"
    primary-text: "#000000"
    secondary-text: "#1a1a1a"
    tertiary-text: "#333333"
    default-border: "#00000066"
    focus-border: "#0050b3"
    command-blue: "#0050b3"
    command-blue-soft: "#0050b31a"
    attention-orange: "#8a3d00"
    attention-orange-soft: "#8a3d001a"
    success-green: "#07523a"
    success-green-soft: "#07523a1a"
    danger-red: "#a30000"
    danger-red-soft: "#f7dede"
    danger-fill: "#a30000"
    danger-fill-hover: "#8a0000"
    on-danger: "#ffffff"
    field-border: "#0000006b"
    diff-add-ink: "#07523a"
    diff-hunk-ink: "#0050b3"
    diff-meta-ink: "#333333"
    diff-gutter-ink: "#333333"
    warning-amber: "#7a4b00"
    warning-amber-soft: "#7a4b001a"
    action-surface: "#202020"
    action-ink: "#ffffff"
typography:
  display:
    fontFamily: "calibre, Inter, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "34px"
    fontWeight: 600
    lineHeight: 0.95
    letterSpacing: "-0.04em"
  headline:
    fontFamily: "calibre, Inter, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "22px"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  metric:
    fontFamily: "calibre, Inter, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  title:
    fontFamily: "calibre, Inter, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.02em"
  body:
    fontFamily: "calibre, Inter, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "normal"
  caption:
    fontFamily: "calibre, Inter, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.45
    letterSpacing: "normal"
  meta:
    fontFamily: "calibre, Inter, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "11px"
    letterSpacing: "normal"
  code:
    fontFamily: "JetBrains Mono, ui-monospace, monospace"
    fontSize: "13px"
    fontWeight: 400
    letterSpacing: "normal"
  label:
    fontFamily: "calibre, Inter, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "11px"
    fontWeight: 600
    lineHeight: 1.5
    letterSpacing: "0.08em"
rounded:
  sm: "5px"
  md: "6px"
  lg: "8px"
  frame: "10px"
  button: "6px"
  pill: "99px"
spacing:
  xxs: "4px"
  xs: "8px"
  sm: "12px"
  md: "16px"
  lg: "20px"
  xl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.action-surface}"
    textColor: "{colors.action-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.button}"
    padding: "7px 16px"
    height: "34px"
  button-primary-hover:
    backgroundColor: "{colors.primary-text}"
    textColor: "{colors.action-ink}"
  button-secondary:
    backgroundColor: "{colors.midnight-base}"
    textColor: "{colors.primary-text}"
    typography: "{typography.body}"
    rounded: "{rounded.button}"
    padding: "7px 16px"
    height: "34px"
  button-danger:
    backgroundColor: "{colors.danger-fill}"
    textColor: "{colors.on-danger}"
    typography: "{typography.body}"
    rounded: "{rounded.button}"
    padding: "7px 16px"
    height: "34px"
  input-default:
    backgroundColor: "{colors.midnight-base}"
    textColor: "{colors.primary-text}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "10px 12px"
  card-default:
    backgroundColor: "{colors.obsidian-panel}"
    textColor: "{colors.secondary-text}"
    rounded: "{rounded.lg}"
    padding: "20px"
  chip-command:
    backgroundColor: "{colors.command-blue-soft}"
    textColor: "{colors.command-blue}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "2px 10px"
---

# Design System: OpenGitDesktop

## 1. Overview

**Creative North Star: "The Local Workbench"**

OpenGitDesktop is a dense, calm desktop Git workbench. Near-black surfaces keep attention on the repository state — changes, diffs, branches, conflicts, and the next commit — while chrome stays quiet. The visual system is controlled intensity: clear when something needs action (conflicts, errors, destructive confirms), restrained everywhere else.

The interface is a product workspace, not a spectacle. Compact controls, exact labels, restrained interaction color, and explicit semantic states support fast daily Git workflows. Navigation and chrome recede; success, danger, warnings, and primary actions remain unmistakable. The system rejects glossy generic SaaS marketing, neon decoration, and undifferentiated admin CRUD chrome.

**Key Characteristics:**
- Near-black tonal layers with crisp content contrast.
- Compact, decisive controls built for repeated operational use.
- Color reserved for interaction and semantic state.
- Dense layouts organized by hierarchy rather than decoration.
- Structure that preserves the primary task when the window is narrowed.

## 2. Colors

The palette is restrained at rest and categorical in motion: neutrals carry the workspace while operational colors identify action, attention, success, danger, and warning.

### Primary
- **Command Blue** (`#479ffa`): marks focus, active navigation, selected states, links, and informational feedback. It is an interaction signal, never ambient decoration.

### Secondary
- **Attention Orange** (`#ffa16c`): marks setup emphasis and information that deserves review but is not yet a warning or failure.

### Tertiary
- **Success Green** (`#4ebe96`): communicates successful execution, additions in diffs, and healthy state.
- **Danger Red** (`#ec7070`): communicates destructive action, failed state, deletions in diffs, and conditions requiring intervention.
- **Warning Amber** (`#f2b84b`): communicates caution, merge conflicts, and unresolved operational risk.

### Neutral
- **Window Frame** (`#000000`): the frame around the work, which the side menu sits on. Nothing else uses it.
- **Midnight Base** (`#131417`): the application canvas and recessed control background. Light enough for the work panel's rounded outline to read against the frame.
- **Obsidian Panel** (`#1a1b1f`): the default panel, menu, and card surface.
- **Coal Raised** (`#24262b`): the raised layer for selected blocks and secondary surfaces.
- **Primary Text** (`#ffffff`): headings, key values, and active control content.
- **Secondary Text** (`#9aa2aa`): body copy, descriptions, and supporting data.
- **Tertiary Text** (`#999999`): compact metadata and placeholders where contrast remains compliant.
- **Action Surface** (`#e6e6e6`): the default primary button surface with black action ink.

### Named Rules

**The Operational Color Rule.** Chromatic color always means action or state. If a hue does not help the operator decide, remove it.

**The Data-Viz Exception.** Charts on the Dashboard are the one place hue encodes *identity* (a language, a contributor) instead of action or state. They use their own `--viz-1…8` categorical set and a `--viz-seq-1…5` blue ramp (defined in `global.css`), validated for colour-vision deficiency against the real panel surfaces, separately stepped for dark and light. Chart text stays in text tokens; every coloured mark has a visible text label beside it.

**The Lit Pane Exception.** By explicit product decision, the pane of the open message and the start screen's panes for the last three repositories carry the same light as the window frame, softer: one color from the top corner and a trace of Attention Orange from the opposite one, under the work panel's dot screen. A message is Command Blue, Success Green once an invitation is accepted, and Warning Amber for a star, where amber means the star and not caution. The Dashboard's activity card carries it too, in Command Blue. A repository takes the color of what it is waiting for: Attention Orange to pull, Warning Amber when diverged, Command Blue with work of its own, Danger Red when the check failed, Success Green when in sync, gray until it is known. The light never moves, and no other work surface has it. High-contrast themes drop it and draw the edges.

**The Frame Light Exception.** By explicit product decision, the window frame behind the side menu carries atmosphere: Command Blue light from the top corner and Attention Orange from the bottom one (the logo's two colors), under a fine dot screen that fades with them. The light never moves, and of it only a trace of Command Blue (`8%`; `4%` in the light theme, none in high contrast) reaches the top corner of the work panel, gone by 60% of the way down, so the work is never a flat black. It is one gradient per screen: the pane that shows what a list opened is an even veil over it, and where a lit pane is present the panel goes flat. The dot screen runs on under the whole work panel far fainter than the menu's (`3.5%` against `15%`), as one screen beneath lists and panes; the status cluster is solid and carries none. The marker, the islands and the work panel share one relief on it: a lit top edge, a shaded bottom edge on the glass, and a short neutral shadow.

**The Red Means Danger Rule.** Danger Red is reserved for destructive actions, failures, and intervention. It is forbidden as decorative emphasis.

**The Contrast Before Atmosphere Rule.** Readability wins over subtlety. Muted text and placeholders must meet WCAG 2.2 AA against their actual surface, in every theme variant, not only the dark default.

### Theme Variants

The dark palette above (`colors:`) is the default and the reference identity — every other variant is that same role set recomposed for a different canvas, never a mechanical color inversion:

- **Light**: a warm near-white canvas (`#f6f5f3`, not sterile white) replaces Midnight Base, set into a deeper warm frame (`#e6e3dd`); every semantic hue (Command Blue, Success Green, Danger Red, Warning Amber, Attention Orange) is deepened enough to still read as text at WCAG AA on that canvas — the same hue family, recomposed, never the raw dark-theme value lightened. The primary button flips from a light "ink" surface to a dark one (`#262b30`) so it stays the single strongest tonal object in the room, matching what Action Surface already does in the dark theme.
- **Dark, high contrast** and **Light, high contrast**: pure black or pure white canvas. Every role that depended on a subtle tonal step (panel vs. raised) or a low-alpha overlay (borders, hover, active) instead depends on an always-visible border or a brightened/deepened, more saturated hue — subtlety is exactly what a high-contrast user cannot rely on. Text and semantic colors clear 6.5:1–14:1 against their canvas, well past the 4.5:1 floor the other two variants target.

Full token values live in `themeVariants` in this file's frontmatter, and are mirrored as CSS custom-property overrides per `data-theme` value in `GitWeb/src/renderer/src/styles/global.css`. Selecting a variant (from `prefers-color-scheme`, `prefers-contrast`, or a manual override) is application logic, not a design decision this file makes.

**The Recomposed, Not Inverted Rule.** A new theme variant may never be produced by mechanically inverting or lightening/darkening the dark theme's raw values. Compose each surface, text, and semantic role independently against its own canvas, verify contrast, and only then compare against the sibling variants for family resemblance.

## 3. Typography

**Display Font:** calibre with Inter and system sans-serif fallbacks  
**Body Font:** calibre with Inter and system sans-serif fallbacks  
**Mono Font:** JetBrains Mono for diffs, hashes, and genuine code content only

**Character:** One technical sans family carries the product chrome. Hierarchy comes from size, weight, and spacing rather than competing typefaces. Monospace is reserved for repository content, never UI labels.

### Hierarchy
- **Display** (600, `34px`, `0.95`): reserved for rare hero statements (e.g. empty first-run). Tracking must never tighten beyond `-0.04em`.
- **Opening** (600, `26px` to `30px`): the one heading that opens a screen made to be read first: the start screen, Welcome, and an open message.
- **Headline** (600, `22px`, `1.2`): page titles, dialog titles that open a flow, and the title of an open pull request.
- **Metric** (600, `18px`, `1.2`): compact counts and values that must lead within a block.
- **Title** (600, `16px`, `1.3`): panel titles, the other dialog titles, and high-priority row labels.
- **Body** (400, `14px`, `1.5`): instructions, descriptions, controls, and operational copy; prose stays within `45` to `75` characters a line (`60ch` in Inter).
- **Caption** (400, `12px`, `1.45`): secondary metadata on pointer-precise layouts.
- **Meta** (`11px`, inherits line-height): dense metadata inside compact rows — ref chips, counts, timestamps, branch tokens. Token `--text-meta` / `text-meta`; never an arbitrary `text-[11px]`.
- **Code** (400, `13px`, JetBrains Mono): diffs and the workflow editor; logs use `12px`. Mono loads 400 and 500 only: above that the browser fakes the bold, so never ask for it.
- **Label** (600, `11px`, `0.08em`, uppercase when categorical): section headers and short state labels only. No text goes below `11px`; Ctrl/Cmd with `+` and `-` zooms the whole window.

### Named Rules

**The One-Family Rule.** Product labels, buttons, data, and headings use the same sans family. Display fonts are prohibited in operational UI.

**The Tabular Data Rule.** Counts, hashes (when aligned), and timestamps use tabular numerals whenever columns or repeated values must align.

**The Uppercase Budget Rule.** Uppercase tracking is reserved for compact categorical labels and section headers; it must not become a decorative scaffold.

## 4. Elevation

OpenGitDesktop uses structural layering. Midnight Base, Obsidian Panel, and Coal Raised establish most depth; tone and shape separate surfaces first, and a subtle border only where tone is not enough. Shadows belong to floating menus, dialogs, toasts, and genuine overlays. Ambient card shadow must not be the default treatment for every panel.

### Shadow Vocabulary
- **Floating Surface** (`rgba(0, 0, 0, 0.8) 0 12px 44px -12px`): menus, dialogs, toasts, and overlays that must separate from the application shell.
- **Subtle Edge** (`rgba(0, 0, 0, 0.85) 0 1px 0`): compact notification surfaces or controls that need a single lower edge.
- **Command Glow** (`0 0 20px rgba(71, 159, 250, 0.06)`): rare informational emphasis around an active system surface, never routine card decoration.
- **Raised** (`--shadow-raised`: a 1px inset top highlight plus `0 1px 2px` drop): cards and tile controls. It reads as a machined edge, not a float, so it does not break the No Ghost Card Rule. Disabled in high-contrast variants.

### Motion

- **View enter**: switching tabs brings the incoming view up 6px with a 3px de-blur over 280ms (expo ease-out). It uses `backwards` fill only, so no transform or filter lingers to trap `position: fixed` menus.
- **List selection**: the chosen row lies on a plate of graphite (Primary Text at 8% over the work, 4% in the light theme, lit on its top edge) that slides to the next choice in 480ms. No outline, no accent bar and no Command Blue: a list is content, and blue marks where the app is or how it shows. High contrast draws the plate's edge.
- **Dialogs and menus**: a dialog rises 8px over its scrim in 260ms and fades out with it in 140ms. A menu comes up 6px in 160ms and closes at once. The repository and branch lists are part of the top strip instead: same tone, no edge or gap between them, they slide out from behind it in 340ms and back in 200ms.
- **Side menu**: opening widens the menu and slides the work panel over in one 560ms movement (`cubic-bezier(0.32, 0.72, 0, 1)`); the labels come in just behind it, out of a short blur. Closing, they fade first. The marker behind the current view slides to the next one in 480ms, leaving on the press rather than on the release.
- **Gitin**: the assistant floats, blinks and now and then makes a gesture of its own. It is the only thing that moves while the app is at rest, besides the DNA strand of the Dashboard.
- **Messages**: choosing a message slides the marker to it and sends the light along the thread, both in about half a second; its pane comes in from the side, out of a short blur.
- **Start screen**: one pane of glass follows the pointer or the focus down the list, sliding from row to row in 320ms. A repository's lanes draw themselves again only when a check changed what they show.
- **Dashboard**: each chart waits, still, and plays once when it is scrolled into view; after that it only answers the pointer, except the DNA strand, which keeps turning slowly while it is on screen and the window is in use. Numbers run up to their value in 1.1s; the activity line is drawn in 1.6s by a point of light riding its tip; the year rises as a city, one building per day, in a wave from January on; the hours light up in a ring from the busiest one; the languages come in over five seconds as a thread of light that opens and winds into a DNA strand, a base per file, which parts under the pointer and turns when dragged; the recent commits come in along a thread of light. Pointing at one mark steps the others back. Height, area and length stay proportional to the data; a bar cut short for the others' sake shows the cut and its number; the strand gives its smallest stretches a minimum, so the bars below it carry the comparison. High contrast drops the glow.
- All of it collapses under `prefers-reduced-motion`.

### Named Rules

**The Structural Layering Rule.** Use tonal surface changes first, and a border only where they are not enough. Add shadow only when an element physically floats above its context.

**The No Ghost Card Rule.** Never pair a one-pixel border with a wide decorative drop shadow on ordinary cards or buttons.

### Scrollbars

Every scrollable surface — vertical **and** horizontal — uses the application scrollbar, never the operating system default.

- **Thumb** (`rgba(255, 255, 255, 0.16)`): visible against Obsidian Panel without competing with content.
- **Thumb, hover** (`rgba(255, 255, 255, 0.32)`): confirms the bar is grabbable.
- **Track**: always transparent — the panel behind it supplies the surface.
- **Thickness**: `10px` with a `2px` transparent inset (`background-clip: padding-box`). Firefox gets the same result through `scrollbar-width: thin`.

Declared once globally in `GitWeb/src/renderer/src/styles/global.css` under `@layer base`. Scrollable areas inherit it; they must not restyle it locally.

**The Application Scrollbar Rule.** Scrollable surfaces use the application scrollbar in both axes. Never ship a default OS scrollbar inside a panel, and never hide a scrollbar that still scrolls.

**The Far-Right Vertical Scrollbar Rule.** A page-level or pane-level vertical scrollbar must sit on the far right edge of the surface that owns the scroll — the window, `main`, or the split pane — never on a centered column. Center the content *inside* a full-width scroller (`h-full overflow-y-auto` wrapping `mx-auto max-w-*`). Do not put `overflow-y-auto` on the `max-w-*` wrapper itself; that parks the thumb in the middle of the window. Nested widget scrollers (combobox lists, modal repo lists, the About release-notes card) stay on their own box.

## 5. Components

Components are compact and decisive. Every control must expose a familiar affordance and a complete set of default, hover, focus, active, disabled, loading, and error states where applicable.

### Buttons
- **Shape:** primary, secondary and semantic actions use the button radius (`6px`) — a barely softened rectangle, never the full pill, which stays reserved for counts, switches and progress tracks. Chips and tags use the small radius (`5px`). Compact icon and ghost controls use the small or medium radius (`5px` to `6px`). A split button (action + attached menu trigger) squares the two inner corners where the halves meet and keeps the button radius on the outer ones.
- **Primary:** Action Surface with black text, `7px 16px` padding, and a `34px` default height.
- **Hover / Focus:** hover increases surface contrast; keyboard focus is a two-pixel solid Focus Border (Command Blue) outline, which must hold 3:1 against every surface it lands on — never a translucent ring. State transitions complete in `100ms` to `150ms`.
- **Disabled primary:** drops the Action Surface for Coal Raised with Tertiary Text and a Default Border edge, at full opacity: it reads as "not yet", never as a faded copy of the live button. The attached half of a split button borrows the same look while its partner is disabled and lights up on hover or focus.
- **Secondary / Ghost / Semantic:** secondary remains transparent with a quiet border; ghost controls recede to secondary text; danger variants are reserved for destructive actions and fill with Danger Fill under On Danger text (≥4.5:1 in every theme); Danger Red stays the text/icon hue.

### Chips
- **Style:** compact pill, soft semantic background, matching semantic text, and a low-contrast full border.
- **State:** blue identifies selection or information, green success, red danger, orange attention, amber warning, and neutral metadata. Color must be reinforced by text or iconography.

### Cards / Containers
- **Corner Style:** barely rounded (`8px` maximum for cards; `6px` for embedded blocks). The lit panes, and the pane that shows what a list opened, use `8px` on the side of the list and `5px` on the right. The work panel inside the window frame uses the frame radius (`10px`) on the side of the menu, and it is the only surface that does; on the right it is barely round (`5px`), so the scrollbars that run along that edge are never cut by a corner.
- **Background:** Obsidian Panel on Midnight Base; Coal Raised only for nested emphasis without creating a card inside a card.
- **Shadow Strategy:** flat by default; use the Floating Surface shadow only for true overlays.
- **Border:** one-pixel Default Border separates panels where tonal contrast is insufficient.
- **Internal Padding:** `16px` to `20px`; dense rows use `8px` to `12px` vertical rhythm.

### Empty States
- **One component** (`EmptyState`): a `56px` Coal Raised mark with the icon, ringed by two concentric outlines at `-9px` and `-19px` that fade outward — the app's quiet signature for "nothing here yet". Under it a Metric-size semibold title (balanced) and an optional hint capped at `38ch`.
- **Tone:** neutral by default; Success Green when the empty state is a finished result (clean tree, inbox zero), Command Blue when it invites the next action, Danger Red for a failed load. Only the rings and icon take the tone.
- **Header sync segment:** while origin waits on a step, the sync segment of the status cluster carries the state's soft fill (Command Blue Soft for push/publish, Warning Amber Soft for pull/diverged); at rest it is as quiet as its neighbours.

### Inputs / Fields
- **Style:** Midnight Base, Primary Text, a one-pixel Field Border (3:1 against both the fill and the surrounding panel, so an empty field is findable at rest), the button radius (`6px`), and `10px 12px` padding. The commit message is the one filled field, on the same plate as a chosen row: its edge appears on hover and while it is written in. Hover strengthens the edge to half-strength Primary Text.
- **Focus:** Command Blue border with a three-pixel Command Blue Soft ring.
- **Error / Disabled:** Danger Red communicates invalid state with adjacent text; disabled controls remain legible, preserve their label, and reduce opacity without disappearing.

### Choosing One of a Few
One control for every short choice (a filter, a period, a scope): a strip of the menu's glass (`8px` radius) with a marker of Command Blue glass that slides to the choice in 280ms. Never a second style for the same job.

### Lists and What They Open
One notice at a time. When there is nothing to list, the pane says so, centered, and the list stays quiet; the list speaks only when it is alone on the screen or the pane has something open.

A list sits on Midnight Base and what it opens in a pane set into the work, an even veil lighter than it, so no line has to divide the two. The grip between them only lights up under the pointer. An action that waits for the pointer or the focus to appear is simply there on a screen without hover (the `touch:` variant), and the grips take a `24px` finger. Page titles are Headline, without an icon, `24px` below the top bar. Controls fixed to the bottom right leave `88px` for Gitin, and pages end with room to scroll past it.

A row of the Pull Requests list is a title, never cut, over one quiet line; branch chips belong to the open pull request, not to the list. The list has three layouts, chosen in Settings › Appearance: **Tree** (the default) hangs each one from the branch it goes into, with the way from the chosen one to the trunk in Command Blue; **Plain** leads with who opened it; **Grouped** splits yours, other people's and drafts. They differ in what leads the row, never in type, color or selection.

The comment thread of an open pull request is cards from edge to edge; it stops `56px` short only while Gitin sits in that corner. Writing one starts from an icon button, and the field slides open under the thread. Text written by other people (pull request, comment, message, commit, release notes) carries a small translate icon at the end of its author line when an AI is set up: Command Blue while the translation is shown, with "translated by AI" beside it, and a second click brings the original back.

### Navigation

The app's views live in a side menu on the window's frame, black in the dark theme, and the work is a rounded panel set into that frame. No line separates the two. The start screen has the same menu.

- **Closed or open:** closed, the menu is a `64px` column of icons, and each one names itself in a tooltip on its right. Open, it is `232px` with labels. It starts closed; the button at the top left of the work panel toggles it, and the choice is remembered.
- **Order:** back to recents, then two groups: Repository (Changes, History, Stash, Pull Requests, Actions) and Overview (Dashboard, Collaborators, Messages). Each group is an island of glass (`11px` radius); a third one at the foot holds Settings and the GitHub account. About lives in Settings. Without a repository open, the first item toggles the menu, since there is no top bar to do it, and a single group holds Repositories and Messages.
- **State:** the current view takes Primary Text on a marker of Command Blue glass, with no glow around it. Counts sit on the icon when closed and at the end of the row when open; only the ones waiting on the user are Command Blue.
- **Small windows:** with no room beside the work, the menu opens over it, and closes on a choice, a click outside, or Escape. That never changes the remembered choice.
- **High contrast:** no light, dots or glass; the work panel, the status cluster, the islands and the current view get a drawn edge, since tone alone separates nothing there.

Repo, branch, and sync share one status cluster at the top of the work panel: one continuous shape, its parts told apart by icon and hover rather than dividers.

### Switches and Floating Menus

Switches use a `42px` by `24px` track with an `18px` thumb and explicit text labels. Comboboxes and row-action menus use Obsidian Panel with a `6px` radius and escape scroll-container clipping. Floating surfaces must manage keyboard focus.

## 6. Do's and Don'ts

### Do:
- **Do** surface blocking Git state (conflicts, errors, ahead/behind) before secondary chrome.
- **Do** use Command Blue only for interaction, focus, selection, and information.
- **Do** use Success Green, Danger Red, and Warning Amber with text or icons so state never depends on hue alone.
- **Do** use Midnight Base, Obsidian Panel, and Coal Raised to create structural depth before adding shadow.
- **Do** keep ordinary cards at or below the canonical `8px` radius and embedded blocks at `6px` or below.
- **Do** preserve complete keyboard operation, visible focus, reduced-motion alternatives, and WCAG 2.2 AA contrast.
- **Do** let scrollable areas inherit the global application scrollbar, in both axes.
- **Do** put page or pane scroll on a full-width container so the vertical thumb rides the far right edge; center content inside that scroller.
- **Do** require explicit confirmation for destructive Git actions (discard, abort merge, drop stash, pop stash, merge or close a pull request). Danger confirms focus Cancel, not the destructive button.

### Don't:
- **Don't** turn OpenGitDesktop into glossy generic SaaS marketing with decorative gradients, hero-metric templates, or glass cards. The Frame Light and Lit Pane exceptions are the only allowances: the frame and its trace on the work panel, the open message, and the start screen's last repositories.
- **Don't** use neon glows or speculative hype aesthetics. The glow on the lit end of the Messages thread is the only exception.
- **Don't** reduce the product to an undifferentiated CRUD admin panel; keep the daily Git path (changes → diff → commit) primary.
- **Don't** compete with that path using equal-weight header cards. An icon alone is only for the closed side menu, where every icon has a tooltip and an accessible name, and one click brings the labels.
- **Don't** use decorative grid backgrounds unless the surface is an actual charting or spatial canvas. The faint dot screen of the Frame Light Exception is the only one.
- **Don't** use gradient text, colored side-stripe borders thicker than the list-row accent system, nested cards, or identical card grids as default structure.
- **Don't** go above `8px` on a card's corners; the frame radius (`10px`) belongs to the work panel alone.
- **Don't** apply the Floating Surface shadow to ordinary bordered cards or buttons.
- **Don't** leave the default OS scrollbar on any scrollable surface, restyle scrollbars per component, or hide a bar on content that still scrolls.
- **Don't** put `overflow-y-auto` on a centered `max-w-*` column; the vertical bar must not float in the middle of the window.
