/// <reference types="node" />
// The worker on the computer where the agents run. It owns the cards folder, knows which agents are stopped,
// delivers answers into terminals and reads media for the detail tab.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, watch } from 'node:fs'
import { mkdir, open, readFile, readdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Backend } from './backend'
import { OVERDUE_MS, type Card, type CardRow, type DialogRow, type Inbox, type WaitingRow } from './protocol'
import { startWeb, tailscaleAddress } from './web'

// Answers are JSON capped at 1 MiB; 512 KiB of bytes is ~683 KiB of base64.
const CHUNK = 512 * 1024
const HISTORY = 50
const GONE_MS = 60_000
const WEB_PORT = 47821
const APP_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca'

type AgentState = 'working' | 'blocked' | 'waiting' | 'done'
type Agent = { state: AgentState; title: string; workspaceId: string | null; since: number }
type Dialog = { callId?: string; since: number; questions: DialogRow['questions'] }

export function startLocal(orca: OrcaWorkerApi): Backend {
  let stop = (): void => {}
  // Read here, not at import, so a test can point them at a temporary folder and a stand-in CLI.
  const DIR = process.env.QUESTION_INBOX_DIR ?? join(homedir(), '.orca-question-inbox', 'cards')
  const ORCA = process.env.QUESTION_INBOX_ORCA ?? (existsSync(APP_CLI) ? APP_CLI : 'orca')
  const cards = new Map<string, Card>()
  const agents = new Map<string, Agent>()
  const dialogs = new Map<string, Dialog>()
  /** Names by the id `workspace.list` gives; a card carries the terminal's own id, `<repo>::<path>`. */
  const workspaces = new Map<string, { project: string; name: string }>()
  const byPath = new Map<string, string>()
  const titles = new Map<string, string>()
  let remoteUrl: string | undefined
  /** When a card's terminal was first seen missing. */
  const missing = new Map<string, number>()
  const listId = (card: Card) => byPath.get(card.workspaceId.split('::')[1] ?? '') ?? null

  const file = (id: string) => join(DIR, `${id}.qcard.json`)
  const save = (card: Card) => writeFile(file(card.id), `${JSON.stringify(card, null, 2)}\n`)
  const UNKNOWN = 'unknown project'
  const where = (workspaceId: string | null) => {
    const w = workspaceId ? workspaces.get(workspaceId) : undefined
    return !w ? 'unknown workspace' : w.project === w.name ? w.name : `${w.project} / ${w.name}`
  }
  const projectOf = (workspaceId: string | null) => (workspaceId && workspaces.get(workspaceId)?.project) || UNKNOWN
  const agentName = (terminalId: string) => agents.get(terminalId)?.title || titles.get(terminalId) || 'agent'

  async function loadWorkspaces(): Promise<void> {
    const { workspaces: list } = await orca.host.call('workspace.list', { includeStatus: true })
    for (const w of list) {
      workspaces.set(w.id, { project: w.project || w.name, name: w.name })
      byPath.set(w.path, w.id)
      if (!w.status?.terminalCount) continue
      const found = await orca.host.call('agents.list', { workspaceId: w.id }).catch(() => ({ agents: [] }))
      for (const a of found.agents) {
        if (a.terminalId && !agents.has(a.terminalId))
          agents.set(a.terminalId, { state: a.state, title: a.title ?? a.agent ?? 'agent', workspaceId: w.id, since: a.stateStartedAt })
      }
    }
  }

  function inbox(): Inbox {
    const now = Date.now()
    const rows: CardRow[] = [...cards.values()].map((c) => ({
      ...c, where: where(listId(c)), agent: agentName(c.terminalId),
      // A workspace removed since keeps the project the card was filed under.
      project: listId(c) ? projectOf(listId(c)) : c.project ?? UNKNOWN,
      unread: c.state === 'open' && !c.seenAt,
      overdue: c.state === 'open' && now - c.createdAt > OVERDUE_MS
    }))
    const live = rows.filter((c) => c.state === 'open' || c.state === 'sent')
    const asked = new Set(live.map((c) => c.terminalId))
    const dialogRows: DialogRow[] = [...dialogs].map(([terminalId, d]) => ({
      terminalId, where: where(agents.get(terminalId)?.workspaceId ?? null), project: projectOf(agents.get(terminalId)?.workspaceId ?? null), agent: agentName(terminalId), since: d.since, questions: d.questions
    }))
    const waiting: WaitingRow[] = [...agents]
      .filter(([id, a]) => a.state !== 'working' && !asked.has(id) && !dialogs.has(id))
      .map(([terminalId, a]) => ({ terminalId, where: where(a.workspaceId), project: projectOf(a.workspaceId), agent: a.title, since: a.since, needsYou: a.state !== 'done' }))
      .sort((a, b) => Number(b.needsYou) - Number(a.needsYou) || a.since - b.since)
    return {
      open: live.sort((a, b) => a.createdAt - b.createdAt),
      history: rows.filter((c) => c.state === 'answered' || c.state === 'closed')
        .sort((a, b) => (b.closedAt ?? b.answer?.sentAt ?? 0) - (a.closedAt ?? a.answer?.sentAt ?? 0)).slice(0, HISTORY),
      dialogs: dialogRows,
      waiting,
      remoteUrl
    }
  }

  function publish(): void {
    const now = inbox()
    orca.panels.post('inbox.changed', now)
    const count = now.open.filter((c) => c.state === 'open').length + now.dialogs.length
    void orca.host.call('statusBar.update', {
      id: 'inbox', text: `Questions: ${count}`, tone: count ? 'warning' : 'neutral',
      tooltip: count ? `${count} question(s) waiting for you` : 'No questions waiting'
    }).catch(() => {})
  }

  async function scan(): Promise<void> {
    await mkdir(DIR, { recursive: true })
    for (const name of await readdir(DIR)) {
      if (!name.endsWith('.qcard.json')) continue
      try {
        const card = JSON.parse(await readFile(join(DIR, name), 'utf8')) as Card
        cards.set(card.id, card)
        if (card.state === 'open' && !card.notified) {
          card.notified = true
          if (!listId(card)) await loadWorkspaces().catch(() => {})
          if (listId(card)) card.project = projectOf(listId(card))
          await save(card)
          void orca.host.call('notifications.show', { title: `Question from ${where(listId(card))}`, body: card.summary }).catch(() => {})
        }
      } catch {
        // A card still being written: the next change event reads it again.
      }
    }
    publish()
  }

  function answerLine(card: Card): string {
    const answer = card.answer!
    const parts = card.questions.map((q, i) => {
      const choice = answer.choices[i]
      const picked = choice == null ? 'see note' : `${'abcd'[choice]} (${q.options[choice].label})`
      return `Q${i + 1} = ${picked}.`
    })
    return `Answer to card ${card.id}: ${parts.join(' ')}${answer.note ? ` Note: ${answer.note}` : ''}`
  }

  async function close(card: Card, reason: string): Promise<void> {
    card.state = 'closed'
    card.closedReason = reason
    card.closedAt = Date.now()
    await save(card)
  }

  async function deliver(card: Card): Promise<void> {
    // Newlines would submit the line early; the agent gets one line.
    const text = answerLine(card).replace(/\s*\n\s*/g, ' ')
    // The host's terminal.sendText only reaches the focused worktree; the CLI reaches any terminal.
    const accepted = await new Promise<boolean>((resolve) =>
      execFile(ORCA, ['terminal', 'send', '--terminal', card.terminalId, '--text', text, '--enter', '--json'], (error, stdout) => {
        if (error) orca.log(`send to ${card.terminalId} failed: ${error.message} ${stdout}`)
        resolve(!error)
      })
    )
    if (accepted) {
      card.state = 'answered'
      card.answer!.deliveredAt = Date.now()
      await save(card)
    } else await close(card, 'The answer could not be delivered: the terminal is gone.')
  }

  /** Closes cards whose terminal no longer exists. */
  async function sweep(): Promise<void> {
    const live = [...cards.values()].filter((c) => c.state === 'open' || c.state === 'sent')
    for (const workspaceId of new Set(live.map(listId))) {
      if (!workspaceId) continue
      const listed = await orca.host.call('terminal.list', { workspaceId }).catch(() => null)
      if (!listed || listed.truncated) continue
      for (const t of listed.terminals) if (t.title) titles.set(t.id, t.title)
      const ids = new Set(listed.terminals.map((t) => t.id))
      for (const card of live) {
        if (listId(card) !== workspaceId) continue
        if (ids.has(card.terminalId)) missing.delete(card.id)
        else if (!missing.has(card.id)) missing.set(card.id, Date.now())
        // While Orca restarts its terminal list is briefly incomplete: one absence proves nothing.
        else if (Date.now() - missing.get(card.id)! > GONE_MS) {
          agents.delete(card.terminalId)
          await close(card, "The agent's terminal was closed.")
        }
      }
    }
  }

  const onStatus: Backend['onStatus'] = async (e) => {
    if (!e.terminalId) return
    await ready
    const before = agents.get(e.terminalId)
    agents.set(e.terminalId, {
      state: e.state, title: e.title ?? before?.title ?? 'agent', workspaceId: e.workspaceListId ?? before?.workspaceId ?? null,
      since: before?.state === e.state ? before.since : e.receivedAt
    })
    if (e.state === 'working' || e.state === 'done') dialogs.delete(e.terminalId)
    for (const card of cards.values()) {
      if (card.terminalId !== e.terminalId) continue
      if (card.state === 'sent' && e.state !== 'working') await deliver(card)
      else if (card.state === 'open' && e.state !== 'working' && !card.seenIdle) {
        card.seenIdle = true
        await save(card)
      } else if (card.state === 'open' && e.state === 'working' && card.seenIdle && !card.resumed) {
        // You typed something in its terminal: maybe the answer, maybe not. You decide.
        card.resumed = true
        await save(card)
      }
    }
    publish()
  }

  // Claude's own question dialog: shown in the list, answered in the terminal.
  const toolBefore: Backend['toolBefore'] = (e) => {
    if (e.tool !== 'AskUserQuestion' || !e.terminalId) return
    const input = e.input as { questions?: { question?: string; options?: { label?: string }[] }[] }
    dialogs.set(e.terminalId, {
      callId: e.callId, since: Date.now(),
      questions: (input.questions ?? []).map((q) => ({ question: q.question ?? '', options: (q.options ?? []).map((o) => o.label ?? '') }))
    })
    publish()
  }
  const toolAfter: Backend['toolAfter'] = (e) => {
    if (e.tool !== 'AskUserQuestion' || !e.terminalId) return
    dialogs.delete(e.terminalId)
    publish()
  }

  async function getInbox(): Promise<Inbox> {
    await ready
    await scan()
    await sweep()
    return inbox()
  }

  /** Also called by the web page, so the input is checked, not trusted. */
  async function send({ id, choices, note }: { id: string; choices: (number | null)[]; note: string }): Promise<{ state: Card['state'] }> {
    await ready
    const card = cards.get(id)
    if (!card || card.state !== 'open') throw new Error('This card is no longer open.')
    const valid = typeof note === 'string' && note.length <= 2000 && Array.isArray(choices) && choices.length === card.questions.length &&
      choices.every((c, i) => c === null || (Number.isInteger(c) && c >= 0 && c < card.questions[i].options.length))
    if (!valid) throw new Error('This answer does not fit the card.')
    if (card.questions.some((_, i) => choices[i] == null) && !note.trim()) throw new Error('Pick an answer for every question, or write a note.')
    card.answer = { choices, note: note.trim(), sentAt: Date.now() }
    card.state = 'sent'
    await save(card)
    let state = agents.get(card.terminalId)?.state
    if (!state) {
      const workspaceId = listId(card)
      const found = workspaceId ? await orca.host.call('agents.list', { workspaceId }).catch(() => ({ agents: [] })) : { agents: [] }
      state = found.agents.find((a) => a.terminalId === card.terminalId)?.state
    }
    // A busy agent gets the answer when it stops (agent.status.changed).
    if (state !== 'working') await deliver(card)
    publish()
    return { state: card.state }
  }

  async function dismiss(id: string): Promise<{ ok: true }> {
    const card = cards.get(id)
    if (card?.state === 'open') await close(card, 'Dismissed: answered in the terminal.')
    publish()
    return { ok: true }
  }

  async function seen(id: string): Promise<{ ok: true }> {
    const card = cards.get(id)
    if (card?.state === 'open' && !card.seenAt) {
      card.seenAt = Date.now()
      await save(card)
      publish()
    }
    return { ok: true }
  }

  /** The page for a browser on another computer: on the Tailscale address only, behind a secret link. */
  async function serveWeb(): Promise<() => void> {
    const configFile = join(DIR, '..', 'web.json')
    let config = JSON.parse(await readFile(configFile, 'utf8').catch(() => 'null')) as { token: string; port: number } | null
    if (!config?.token) {
      config = { token: randomBytes(24).toString('base64url'), port: WEB_PORT }
      await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
    }
    const host = process.env.QUESTION_INBOX_WEB_HOST ?? tailscaleAddress()
    if (!host) {
      orca.log('web page off: Tailscale is not running on this computer')
      return () => {}
    }
    const web = await startWeb({
      host, port: Number(process.env.QUESTION_INBOX_WEB_PORT ?? config.port), token: config.token,
      api: { inbox: getInbox, send, dismiss, seen, media: (cardId, index) => cards.get(cardId)?.media[index] ?? null }
    })
    remoteUrl = `http://${host}:${web.port}/${config.token}/`
    return web.close
  }

  const open_: Backend['handlers']['card.open'] = async ({ id }) => {
    const card = cards.get(id)
    if (!card) throw new Error('No such card.')
    // editor.open takes a path inside a workspace, so the cards folder is one (see README, Install).
    const { workspaces: list } = await orca.host.call('workspace.list')
    const folder = list.find((w) => w.path === DIR)
    if (!folder) throw new Error(`Add the cards folder to Orca once: orca repo add ${DIR}`)
    await orca.host.call('editor.open', { workspaceId: folder.id, path: `${id}.qcard.json` })
    // The tab opens in the cards folder's workspace: without showing that workspace, nothing seems to happen.
    await orca.host.call('workspace.open', { workspaceId: folder.id })
    return { ok: true as const }
  }

  const focus: Backend['handlers']['terminal.focus'] = async ({ terminalId }) => {
    await orca.host.call('terminal.focus', { terminalId })
    return { ok: true as const }
  }

  const mediaRead: Backend['handlers']['media.read'] = async ({ path, offset }) => {
    if (![...cards.values()].some((c) => c.media.includes(path))) throw new Error('No card lists this file.')
    const handle = await open(path, 'r')
    try {
      const { size } = await handle.stat()
      const buffer = Buffer.alloc(Math.min(CHUNK, Math.max(0, size - offset)))
      await handle.read(buffer, 0, buffer.length, offset)
      return { base64: buffer.toString('base64'), size }
    } finally {
      await handle.close()
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  stop = () => {
    stopped = true
  }
  const ready = (async () => {
    await mkdir(DIR, { recursive: true })
    await loadWorkspaces().catch((e) => orca.log(`workspace list failed: ${e}`))
    await scan()
    // Deactivated while starting: a watcher opened now would never be closed.
    if (stopped) return
    // "Waiting long" is a matter of time, not of an event: tell the lists once a minute.
    const minute = setInterval(publish, 60_000)
    const watcher = watch(DIR, () => {
      clearTimeout(timer)
      timer = setTimeout(() => void scan(), 200)
    })
    const closeWeb = await serveWeb().catch((e) => {
      orca.log(`web page off: ${e}`)
      return () => {}
    })
    stop = () => {
      clearTimeout(timer)
      clearInterval(minute)
      watcher.close()
      closeWeb()
    }
    if (stopped) stop()
  })()

  return {
    handlers: { 'inbox.get': getInbox, 'card.send': send, 'card.dismiss': ({ id }) => dismiss(id), 'card.seen': ({ id }) => seen(id), 'card.open': open_, 'terminal.focus': focus, 'media.read': mediaRead },
    onStatus, toolBefore, toolAfter,
    stop: () => stop()
  }
}
