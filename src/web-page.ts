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
  textarea { width: 100%; box-sizing: border-box; min-height: 56px; margin-top: 8px; padding: 8px; border-radius: 8px; border: 1px solid var(--line); font: inherit; background: transparent; color: inherit; }
  button { font: inherit; padding: 7px 16px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: inherit; cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: white; }
  .row { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; align-items: center; }
  .warn { color: var(--warn); font-size: 13px; margin-top: 8px; }
  .error { color: #dc2626; font-size: 13px; }
  .detail { white-space: pre-wrap; margin: 8px 0; }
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
    const src = 'media?card=' + encodeURIComponent(card.id) + '&i=' + i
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
  const state = sent ? ' · sent, waiting to deliver' : card.resumed ? ' · agent has worked since asking' : ''
  const head = who(card, card.createdAt)
  head.append(' · ' + count + ' question' + (count > 1 ? 's' : '') + state)
  // A row per card so many fit on a screen; one opens at a time.
  const box = el('details', { className: 'card', id: 'card-' + card.id, open: card.id === openId }, el('summary', null, head, el('div', { className: 'summary' }, card.summary)))
  box.addEventListener('toggle', () => {
    const was = expanded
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
  box.append(detail(card))
  if (sent) box.append(el('div', { className: 'warn' }, 'Sent, waiting to deliver: the agent is busy.'))
  else {
    const note = el('textarea', { placeholder: 'A note, or a different answer', value: draft.note })
    note.addEventListener('input', () => { draft.note = note.value })
    const send = el('button', { className: 'primary' }, 'Send')
    send.addEventListener('click', async () => {
      send.disabled = true
      try { await post('api/send', { id: card.id, choices: draft.choices, note: draft.note }); delete drafts[card.id]; await refresh(true) }
      catch (e) { error.textContent = e.message; send.disabled = false }
    })
    const row = el('div', { className: 'row' }, send)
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
  const box = el('div', { className: 'card', id: 'card-' + card.id }, who(card, card.closedAt || (card.answer && card.answer.sentAt) || card.createdAt), el('div', null, card.summary))
  if (card.state === 'closed') box.append(el('div', { className: 'muted' }, card.closedReason))
  if (card.answer) {
    card.questions.forEach((q, i) => {
      const c = card.answer.choices[i]
      box.append(el('div', { className: 'muted' }, c == null ? 'See note' : LETTERS[c] + '. ' + q.options[c].label))
    })
    if (card.answer.note) box.append(el('div', { className: 'muted' }, 'Note: ' + card.answer.note))
  }
  box.append(detail(card))
  return box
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
  document.getElementById('status').textContent = inbox.open.length || inbox.dialogs.length ? '' : 'No questions waiting.'
  const openId = openIdOf(inbox)
  document.getElementById('open').replaceChildren(...inbox.open.map((card) => openCard(card, openId)))
  const other = []
  for (const d of inbox.dialogs) {
    other.push(el('div', { className: 'card' }, who(d, d.since),
      ...d.questions.map((q) => el('div', null, el('div', { className: 'summary' }, q.question), el('div', { className: 'muted' }, q.options.join(' / ')))),
      el('div', { className: 'muted' }, "Asked in the terminal's own dialog: answer it there.")))
  }
  if (inbox.waiting.length) {
    other.push(el('h2', null, 'Stopped, no question filed'))
    for (const w of inbox.waiting) other.push(el('div', { className: 'muted' }, (w.needsYou ? 'Needs you' : 'Stopped') + ' · ' + w.where + ' · ' + w.agent + ' · ' + ago(w.since)))
  }
  document.getElementById('other').replaceChildren(...other)
  document.getElementById('history').replaceChildren(...(inbox.history.length ? inbox.history.map(historyCard) : [el('div', { className: 'muted' }, 'Nothing answered yet.')]))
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
