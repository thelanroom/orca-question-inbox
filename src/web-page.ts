// The page the web server sends: one file, no build step, no outside requests.
export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Question Inbox</title>
<style>
  :root { color-scheme: light dark; --line: #8885; --muted: #8a8a8a; --accent: #3b82f6; --warn: #b45309; }
  body { margin: 0; font: 15px/1.5 system-ui, sans-serif; }
  main { max-width: 760px; margin: 0 auto; padding: 16px; }
  h1 { font-size: 20px; margin: 8px 0 16px; } h2 { font-size: 15px; margin: 24px 0 8px; } h3 { font-size: 15px; margin: 16px 0 6px; }
  .card { border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin: 12px 0; }
  .muted { color: var(--muted); font-size: 13px; }
  .summary { font-weight: 600; margin: 4px 0 8px; }
  label.option { display: flex; gap: 10px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; margin: 6px 0; cursor: pointer; }
  label.option:has(input:checked) { border-color: var(--accent); outline: 1px solid var(--accent); }
  .tag { font-size: 11px; margin-left: 6px; padding: 1px 6px; border-radius: 8px; border: 1px solid var(--line); }
  .tags { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 4px; }
  .tags .tag { margin-left: 0; }
  .tag.device { border-color: #16a34a; color: #16a34a; }
  .tag.new { border-color: var(--accent); color: var(--accent); }
  .tag.long { border-color: #dc2626; color: #dc2626; }
  .tag.state { border-color: var(--warn); color: var(--warn); }
  #filters { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 8px; }
  #filters select, #filters input { font: inherit; padding: 6px 8px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: inherit; }
  #filters input { flex: 1; min-width: 140px; }
  textarea { width: 100%; box-sizing: border-box; min-height: 56px; margin-top: 8px; padding: 8px; border-radius: 8px; border: 1px solid var(--line); font: inherit; background: transparent; color: inherit; }
  button { font: inherit; padding: 7px 16px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: inherit; cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: white; }
  .row { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; align-items: center; }
  .warn { color: var(--warn); font-size: 13px; margin-top: 8px; }
  .error { color: #dc2626; font-size: 13px; }
  .detail { white-space: pre-wrap; margin: 8px 0; }
  .ask { border-left: 3px solid var(--accent); padding: 2px 12px; margin: 10px 0; }
  .asked { font-weight: 600; }
  img, video { display: block; max-width: 100%; max-height: 70vh; border-radius: 8px; margin: 8px 0 2px; }
  details.more > summary { cursor: pointer; color: var(--accent); margin-top: 8px; }
  details.card > summary { cursor: pointer; list-style: none; }
  details.card > summary::-webkit-details-marker { display: none; }
  details.card:not([open]) > summary .summary { font-weight: 500; margin: 2px 0 0; }
</style>
</head>
<body>
<main>
  <h1>Question Inbox</h1>
  <div id="filters"></div>
  <div id="status" class="muted">Loading</div>
  <div id="open"></div>
  <div id="other"></div>
  <h2>History</h2>
  <div id="history"></div>
</main>
<script>
const LETTERS = 'abcd'
const drafts = {}      // card id -> { choices, note }: what you picked but have not sent
let expanded = null    // the one open card: null until you pick (a lone card opens itself), '' once you close all
// A link ending in #card-<id> (the Details button of a remote panel) opens that card's details.
const linked = location.hash.startsWith('#card-') ? location.hash.slice(6) : null
const openDetails = new Set(linked ? [linked] : [])
let shown = ''
// Filters narrow what is drawn, never what the page title counts.
const filter = { device: '', project: '', status: '', search: '' }
let several = false   // more than one device: only then is a device tag worth its room
const STATUS = {
  new: ['New', (c) => c.unread],
  overdue: ['Waiting long', (c) => c.overdue],
  flagged: ['Maybe answered', (c) => c.state === 'open' && !!c.resumed],
  sent: ['Sent, not delivered', (c) => c.state === 'sent']
}
const inProject = (row) => (!filter.project || row.project === filter.project) && (!filter.device || row.device === filter.device)
const found = (...texts) => texts.join('\\n').toLowerCase().includes(filter.search.trim().toLowerCase())
const shows = (card) => inProject(card) && (!filter.status || STATUS[filter.status][1](card)) &&
  found(card.summary, card.agent, card.where, ...card.questions.map((q) => q.question))
function tags(card) {
  const box = el('div', { className: 'tags' }, several ? el('span', { className: 'tag device' }, card.device) : null, el('span', { className: 'tag' }, card.project))
  if (card.unread) box.append(el('span', { className: 'tag new' }, 'New'))
  if (card.overdue) box.append(el('span', { className: 'tag long' }, 'Waiting long'))
  if (card.state === 'sent') box.append(el('span', { className: 'tag state' }, 'Sent, not delivered'))
  else if (card.state === 'open' && card.resumed) box.append(el('span', { className: 'tag state' }, 'Maybe answered'))
  if (asking(card)) box.append(el('span', { className: 'tag state' }, 'Asked the agent'))
  else if (card.asks && card.asks.length) box.append(el('span', { className: 'tag new' }, 'Explained'))
  return box
}

const asking = (card) => !!(card.asks || []).some((a) => a.reply === undefined)
// What you asked the agent about a card, and what it said.
function asks(card) {
  if (!card.asks || !card.asks.length) return null
  return el('div', null, ...card.asks.map((a) => el('div', { className: 'ask' },
    a.text ? el('div', { className: 'asked' }, 'You asked: ' + a.text) : a.reply === undefined ? el('div', { className: 'asked' }, 'You asked the agent to explain this card.') : null,
    a.reply === undefined
      ? el('div', { className: 'muted' }, a.deliveredAt ? 'Waiting for the agent to explain.' : 'The agent is busy: it gets your question when it stops.')
      : el('div', { className: 'detail' }, a.reply))))
}

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props || {})
  for (const child of children) if (child != null) node.append(child)
  return node
}
const ago = (at) => {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60000))
  return minutes < 1 ? 'just now' : minutes < 60 ? minutes + ' min ago' : Math.round(minutes / 60) + ' h ago'
}
const who = (row, at) => el('div', { className: 'muted' }, row.where + ' · ' + row.agent + ' · ' + ago(at))

async function post(path, data) {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
  const answer = await res.json()
  if (!res.ok) throw new Error(answer.error || 'Failed')
  return answer
}

function media(card) {
  if (!card.media.length) return null
  const box = el('div')
  card.media.forEach((path, i) => {
    // A card of another device is served by that device.
    const src = (card.peer || '') + 'media?card=' + encodeURIComponent(card.localId || card.id) + '&i=' + i
    const video = /\\.(mp4|mov|webm)$/i.test(path)
    box.append(video ? el('video', { src, controls: true, preload: 'metadata' }) : el('img', { src, loading: 'lazy' }),
      el('div', { className: 'muted' }, path.split('/').pop()))
  })
  return box
}

function detail(card) {
  const node = el('details', { className: 'more', open: openDetails.has(card.id) },
    el('summary', null, 'Details' + (card.media.length ? ' and ' + card.media.length + ' picture(s) or video(s)' : '')),
    el('div', { className: 'detail' }, card.detail), media(card))
  node.addEventListener('toggle', () => node.open ? openDetails.add(card.id) : openDetails.delete(card.id))
  return node
}

function openCard(card, openId) {
  const draft = drafts[card.id] || (drafts[card.id] = { choices: card.questions.map(() => null), note: '' })
  const sent = card.state === 'sent'
  const error = el('div', { className: 'error' })
  const count = card.questions.length
  const head = who(card, card.createdAt)
  head.append(' · ' + count + ' question' + (count > 1 ? 's' : ''))
  // A row per card so many fit on a screen; one opens at a time.
  const box = el('details', { className: 'card', id: 'card-' + card.id, open: card.id === openId }, el('summary', null, tags(card), head, el('div', { className: 'summary' }, card.summary)))
  box.addEventListener('toggle', () => {
    const was = expanded
    // Opening a card is what makes it no longer new, on every screen.
    if (box.open && card.unread) post('api/seen', { id: card.id }).then(() => refresh(false))
    if (box.open) expanded = card.id
    else if (openIdNow() === card.id) expanded = ''
    if (expanded !== was) render(JSON.parse(shown))
  })
  card.questions.forEach((q, i) => {
    box.append(el('h3', null, (card.questions.length > 1 ? 'Q' + (i + 1) + '. ' : '') + q.question))
    q.options.forEach((o, j) => {
      const recommended = j + 1 === q.recommended
      const input = el('input', { type: 'radio', name: card.id + '-' + i, disabled: sent, checked: (sent ? card.answer.choices[i] : draft.choices[i]) === j })
      input.addEventListener('change', () => { draft.choices[i] = j })
      box.append(el('label', { className: 'option' }, input, el('div', null,
        el('div', null, LETTERS[j] + '. ' + o.label, recommended ? el('span', { className: 'tag' }, 'recommended') : null),
        el('div', { className: 'muted' }, o.effect + (recommended ? ' Why: ' + q.why : '')))))
    })
  })
  box.append(detail(card), asks(card) || '')
  if (sent) box.append(el('div', { className: 'warn' }, 'Sent, waiting to deliver: the agent is busy.'))
  else {
    const note = el('textarea', { placeholder: 'A note, a different answer, or a question for the agent', value: draft.note })
    note.addEventListener('input', () => { draft.note = note.value })
    const send = el('button', { className: 'primary' }, 'Send')
    send.addEventListener('click', async () => {
      send.disabled = true
      try { await post('api/send', { id: card.id, choices: draft.choices, note: draft.note }); delete drafts[card.id]; await refresh(true) }
      catch (e) { error.textContent = e.message; send.disabled = false }
    })
    const row = el('div', { className: 'row' }, send)
    if (!asking(card)) {
      // The note box holds the question; empty, the agent explains the whole card in simpler words.
      const ask = el('button', null, draft.note.trim() ? 'Ask agent' : 'Explain')
      note.addEventListener('input', () => { ask.textContent = note.value.trim() ? 'Ask agent' : 'Explain' })
      ask.addEventListener('click', async () => {
        ask.disabled = true
        try { await post('api/ask', { id: card.id, text: draft.note }); draft.note = ''; await refresh(true) }
        catch (e) { error.textContent = e.message; ask.disabled = false }
      })
      row.append(ask)
    }
    if (card.resumed) {
      box.append(el('div', { className: 'warn' }, 'The agent has worked since asking. If you already answered in its terminal, dismiss this card.'))
      const dismiss = el('button', null, 'Dismiss')
      dismiss.addEventListener('click', async () => { await post('api/dismiss', { id: card.id }); await refresh(true) })
      row.append(dismiss)
    }
    box.append(note, row, error)
  }
  return box
}

function historyCard(card) {
  const box = el('div', { className: 'card', id: 'card-' + card.id }, tags(card), who(card, card.closedAt || (card.answer && card.answer.sentAt) || card.createdAt), el('div', null, card.summary))
  if (card.state === 'closed') box.append(el('div', { className: 'muted' }, card.closedReason))
  if (card.answer) {
    card.questions.forEach((q, i) => {
      const c = card.answer.choices[i]
      box.append(el('div', { className: 'muted' }, c == null ? 'See note' : LETTERS[c] + '. ' + q.options[c].label))
    })
    if (card.answer.note) box.append(el('div', { className: 'muted' }, 'Note: ' + card.answer.note))
  }
  box.append(detail(card), asks(card) || '')
  return box
}

function drawFilters(inbox) {
  const box = document.getElementById('filters')
  // Typing in the search box must not lose its focus: the pickers are rebuilt around it.
  let input = box.querySelector('input')
  if (!input) {
    input = el('input', { type: 'search', placeholder: 'Search questions' })
    input.addEventListener('input', () => { filter.search = input.value; render(JSON.parse(shown)) })
  }
  const pick = (key, first, options) => {
    const select = el('select', null, el('option', { value: '' }, first), ...options.map(([value, label]) => el('option', { value }, label)))
    select.value = filter[key]
    select.addEventListener('change', () => { filter[key] = select.value; render(JSON.parse(shown)) })
    return select
  }
  const projects = [...new Set([...inbox.open, ...inbox.history, ...inbox.dialogs, ...inbox.waiting].map((r) => r.project))].sort()
  if (filter.project && !projects.includes(filter.project)) filter.project = ''
  const scope = inbox.open.filter(inProject)
  if (filter.device && !inbox.devices.includes(filter.device)) filter.device = ''
  const active = filter.device || filter.project || filter.status || filter.search.trim()
  const clear = el('button', null, 'Clear filters')
  clear.addEventListener('click', () => { filter.device = filter.project = filter.status = filter.search = ''; input.value = ''; render(JSON.parse(shown)) })
  box.replaceChildren(
    ...(several ? [pick('device', 'All devices', inbox.devices.map((d) => [d, d + ' (' + inbox.open.filter((c) => c.device === d).length + ')']))] : []),
    pick('project', 'All projects', projects.map((p) => [p, p + ' (' + inbox.open.filter((c) => c.project === p).length + ')'])),
    pick('status', 'Any status', Object.entries(STATUS).map(([value, s]) => [value, s[0] + ' (' + scope.filter(s[1]).length + ')'])),
    input, ...(active ? [clear] : []))
  box.hidden = !inbox.open.length && !inbox.history.length
}

// Several cards start closed so the whole list fits on a screen; a lone or linked card opens itself.
function openIdOf(inbox) {
  if (inbox.open.some((c) => c.id === expanded)) return expanded
  if (expanded !== null) return ''
  if (linked && inbox.open.some((c) => c.id === linked)) return linked
  return inbox.open.length === 1 ? inbox.open[0].id : ''
}
const openIdNow = () => openIdOf(JSON.parse(shown))

function render(inbox) {
  document.title = (inbox.open.length ? '(' + inbox.open.length + ') ' : '') + 'Question Inbox'
  several = inbox.devices.length > 1
  drawFilters(inbox)
  const cards = inbox.open.filter(shows)
  const active = filter.device || filter.project || filter.status || filter.search.trim()
  // A status or a search is about cards; dialog questions and stopped agents only follow the project.
  const cardsOnly = filter.status || filter.search.trim()
  const dialogs = cardsOnly ? [] : inbox.dialogs.filter(inProject)
  const waiting = cardsOnly ? [] : inbox.waiting.filter(inProject)
  const history = inbox.history.filter((c) => inProject(c) && found(c.summary, c.agent, c.where))
  document.getElementById('status').textContent = [...inbox.unreachable, !inbox.open.length && !inbox.dialogs.length ? 'No questions waiting.'
    : active ? 'Showing ' + cards.length + ' of ' + inbox.open.length + ' open cards.' : ''].filter(Boolean).join(' ')
  const openId = openIdOf(inbox)
  document.getElementById('open').replaceChildren(...cards.map((card) => openCard(card, openId)))
  const other = []
  for (const d of dialogs) {
    other.push(el('div', { className: 'card' }, who(d, d.since),
      ...d.questions.map((q) => el('div', null, el('div', { className: 'summary' }, q.question), el('div', { className: 'muted' }, q.options.join(' / ')))),
      el('div', { className: 'muted' }, "Asked in the terminal's own dialog: answer it there.")))
  }
  if (waiting.length) {
    other.push(el('h2', null, 'Stopped, no question filed'))
    for (const w of waiting) other.push(el('div', { className: 'muted' }, (w.needsYou ? 'Needs you' : 'Stopped') + ' · ' + w.where + ' · ' + w.agent + ' · ' + ago(w.since)))
  }
  document.getElementById('other').replaceChildren(...other)
  document.getElementById('history').replaceChildren(...(history.length ? history.map(historyCard) : [el('div', { className: 'muted' }, 'Nothing answered here.')]))
}

async function refresh(force) {
  try {
    const text = await (await fetch('api/inbox')).text()
    // Redraw only when something changed, so typing and a playing video are not interrupted.
    if (!force && text === shown) return
    shown = text
    render(JSON.parse(text))
  } catch (e) {
    document.getElementById('status').textContent = 'Cannot reach the Mac: ' + e.message
  }
}
refresh(true).then(() => { const target = linked && document.getElementById('card-' + linked); if (target) target.scrollIntoView() })
setInterval(() => refresh(false), 4000)
</script>
</body>
</html>`
