// The detail tab of a question card: the full text, every option with its effect, the media and
// the answer once given. The frame has no file system, so the worker hands media over in chunks.
import type { Card } from '../src/protocol'

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm'
}
const LETTERS = 'abcd'

const style = document.createElement('style')
style.textContent = `
  body { margin: 0; padding: 24px; font: 14px/1.5 system-ui; color: var(--orca-foreground); background: var(--orca-background); }
  main { max-width: 760px; margin: 0 auto; }
  h1 { font-size: 18px; margin: 0 0 4px; } h2 { font-size: 14px; margin: 24px 0 8px; }
  .muted { color: var(--orca-muted-foreground); font-size: 12px; }
  .detail { white-space: pre-wrap; }
  .option { border: 1px solid var(--orca-border, #8884); border-radius: 6px; padding: 8px 12px; margin: 6px 0; }
  .option.picked { border-color: var(--orca-primary); border-width: 2px; }
  .tag { font-size: 11px; margin-left: 8px; padding: 1px 6px; border-radius: 8px; background: var(--orca-muted); }
  img, video { display: block; max-width: 100%; max-height: 480px; margin: 8px 0 4px; border-radius: 6px; }
`
document.head.append(style)
const main = document.createElement('main')
document.body.append(main)

function add(parent: HTMLElement, tag: string, text = '', className = ''): HTMLElement {
  const el = document.createElement(tag)
  el.textContent = text
  if (className) el.className = className
  parent.append(el)
  return el
}

async function load(path: string): Promise<Blob> {
  const parts: Uint8Array[] = []
  let offset = 0
  for (;;) {
    const chunk = await orca.plugin.request('media.read', { path, offset })
    const bytes = Uint8Array.from(atob(chunk.base64), (c) => c.charCodeAt(0))
    parts.push(bytes)
    offset += bytes.length
    if (offset >= chunk.size || !bytes.length) break
  }
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  return new Blob(parts as BlobPart[], { type: MIME[ext] ?? 'application/octet-stream' })
}

async function showMedia(parent: HTMLElement, path: string): Promise<void> {
  const name = path.split('/').pop() ?? path
  const caption = add(parent, 'div', `${name}: loading`, 'muted')
  try {
    const blob = await load(path)
    const el = document.createElement(blob.type.startsWith('video/') ? 'video' : 'img')
    if (el instanceof HTMLVideoElement) el.controls = true
    el.src = URL.createObjectURL(blob)
    parent.insertBefore(el, caption)
    caption.textContent = name
  } catch (e) {
    caption.textContent = `${name}: could not be shown (${e instanceof Error ? e.message : e})`
  }
}

function render(card: Card): void {
  main.replaceChildren()
  add(main, 'h1', card.summary)
  const status =
    card.state === 'open' ? 'Waiting for your answer: answer in the Question Inbox panel'
    : card.state === 'sent' ? 'Answer sent, waiting to deliver'
    : card.state === 'answered' ? 'Answered' : `Closed: ${card.closedReason ?? ''}`
  add(main, 'div', `Card ${card.id} · ${card.cwd} · ${new Date(card.createdAt).toLocaleString()} · ${status}`, 'muted')
  add(main, 'h2', 'What this is about')
  add(main, 'div', card.detail, 'detail')
  card.questions.forEach((q, i) => {
    add(main, 'h2', card.questions.length > 1 ? `Q${i + 1}. ${q.question}` : q.question)
    q.options.forEach((o, j) => {
      const picked = card.answer?.choices[i] === j
      const box = add(main, 'div', '', picked ? 'option picked' : 'option')
      const head = add(box, 'div', `${LETTERS[j]}. ${o.label}`)
      head.style.fontWeight = '600'
      if (j + 1 === q.recommended) add(head, 'span', 'recommended', 'tag')
      if (picked) add(head, 'span', 'your answer', 'tag')
      add(box, 'div', o.effect)
      if (j + 1 === q.recommended) add(box, 'div', `Why: ${q.why}`, 'muted')
    })
  })
  if (card.asks?.length) {
    add(main, 'h2', 'What you asked the agent')
    for (const ask of card.asks) {
      if (ask.text) add(main, 'div', `You asked: ${ask.text}`).style.fontWeight = '600'
      add(main, 'div', ask.reply ?? 'Waiting for the agent to explain.', ask.reply ? 'detail' : 'muted')
    }
  }
  if (card.answer?.note) {
    add(main, 'h2', 'Your note')
    add(main, 'div', card.answer.note, 'detail')
  }
  if (card.media.length) {
    add(main, 'h2', 'Pictures and video')
    const box = add(main, 'div')
    void (async () => {
      for (const path of card.media) await showMedia(box, path)
    })()
  }
}

function show(text: string): void {
  try {
    render(JSON.parse(text) as Card)
  } catch {
    main.replaceChildren()
    add(main, 'div', 'This file is not a question card.', 'muted')
  }
}

const doc = await orca.document!.session<string>()
show(doc.value)
doc.onReplace(show)
