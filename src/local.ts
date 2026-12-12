/// <reference types="node" />
// This device's own cards: it owns the cards folder, knows which of its agents are stopped, delivers
// answers into their terminals and reads media for the detail tab. hub.ts adds the other devices.
import { execFile } from 'node:child_process'
import { watch } from 'node:fs'
import { mkdir, open, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Backend } from './backend'
import { OVERDUE_MS, type Card, type CardRow, type DialogRow, type Inbox, type WaitingRow } from './protocol'

// Answers are JSON capped at 1 MiB; 512 KiB of bytes is ~683 KiB of base64.
const CHUNK = 512 * 1024
const HISTORY = 50
const GONE_MS = 60_000
// A waiting row comes back with the agent's next status, so it may leave sooner than a card closes.
const AGENT_GONE_MS = 15_000

/** Orca writes `D:/a/b` where Node writes `D:\a\b`; Windows also ignores case. */
const samePath = (path: string) => {
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[a-z]:/i.test(slashed) ? slashed.toLowerCase() : slashed
}

type AgentState = 'working' | 'blocked' | 'waiting' | 'done'
type Agent = { state: AgentState; title: string; workspaceId: string | null; since: number }
type Dialog = { callId?: string; since: number; questions: DialogRow['questions'] }

export type LocalOptions = {
  /** The cards folder. */
  dir: string
  /** The `orca` CLI that types into any terminal, or null to go through the host (see deliver). */
  cli: string | null
  /** This computer's name on every row. */
  device: string
  /** Something a list shows has changed. */
  changed(): void
}
export type Local = Backend & {
  ready: Promise<void>
  /** This device's rows only. */
  inbox(): Inbox
  /** Re-reads the cards folder and closes cards whose terminal is gone. */
  refresh(): Promise<void>
  mediaPath(cardId: string, index: number): string | null
}

export function startLocal(orca: OrcaWorkerApi, options: LocalOptions): Local {
  let stop = (): void => {}
  const DIR = options.dir
  const cards = new Map<string, Card>()
  const agents = new Map<string, Agent>()
  const dialogs = new Map<string, Dialog>()
  /** Names by the id `workspace.list` gives; a card carries the terminal's own id, `<repo>::<path>`. */
  const workspaces = new Map<string, { project: string; name: string }>()
  const byPath = new Map<string, string>()
  const titles = new Map<string, string>()
  /** When a card's terminal was first seen missing, by card id; an agent's, by `agent:<terminal id>`. */
  const missing = new Map<string, number>()
  // A worktree card carries `<repo>::<path>`. A folder workspace's card carries `folder:<id>`, which no
  // list uses, so it is found by its terminal's agent, or else by the exact folder it was filed from.
  const listId = (card: Card) => {
    const path = card.workspaceId.split('::')[1]
    if (path) return byPath.get(samePath(path)) ?? null
    return agents.get(card.terminalId)?.workspaceId ?? byPath.get(samePath(card.cwd)) ?? null
  }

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
      byPath.set(samePath(w.path), w.id)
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
      ...c, where: where(listId(c)), agent: agentName(c.terminalId), device: options.device,
      // A workspace removed since keeps the project the card was filed under.
      project: listId(c) ? projectOf(listId(c)) : c.project ?? UNKNOWN,
      unread: c.state === 'open' && !c.seenAt,
      overdue: c.state === 'open' && now - c.createdAt > OVERDUE_MS
    }))
    const live = rows.filter((c) => c.state === 'open' || c.state === 'sent')
    const asked = new Set(live.map((c) => c.terminalId))
    const dialogRows: DialogRow[] = [...dialogs].map(([terminalId, d]) => ({
      terminalId, where: where(agents.get(terminalId)?.workspaceId ?? null), project: projectOf(agents.get(terminalId)?.workspaceId ?? null), device: options.device, agent: agentName(terminalId), since: d.since, questions: d.questions
    }))
    const waiting: WaitingRow[] = [...agents]
      .filter(([id, a]) => a.state !== 'working' && !asked.has(id) && !dialogs.has(id))
      .map(([terminalId, a]) => ({ terminalId, where: where(a.workspaceId), project: projectOf(a.workspaceId), device: options.device, agent: a.title, since: a.since, needsYou: a.state !== 'done' }))
      .sort((a, b) => Number(b.needsYou) - Number(a.needsYou) || a.since - b.since)
    return {
      open: live.sort((a, b) => a.createdAt - b.createdAt),
      history: rows.filter((c) => c.state === 'answered' || c.state === 'closed')
        .sort((a, b) => (b.closedAt ?? b.answer?.sentAt ?? 0) - (a.closedAt ?? a.answer?.sentAt ?? 0)).slice(0, HISTORY),
      dialogs: dialogRows,
      waiting,
      devices: [options.device],
      unreachable: []
    }
  }

  const publish = options.changed

  async function scan(): Promise<void> {
    await mkdir(DIR, { recursive: true })
    const names = await readdir(DIR)
    // A card file deleted by hand leaves the lists.
    for (const id of cards.keys()) if (!names.includes(`${id}.qcard.json`)) cards.delete(id)
    for (const name of names) {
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
    await explanations(names)
    publish()
  }

  /**
   * An agent's explanation arrives as its own file (`<card id>.<time>.reply.json`, from ask-owner.mjs), so
   * that only this worker ever writes a card file. It goes to the oldest question still without one.
   */
  async function explanations(names: string[]): Promise<void> {
    for (const name of names) {
      const id = /^(.+?)\.\d+\.reply\.json$/.exec(name)?.[1]
      if (!id) continue
      let reply: { text?: unknown; at?: unknown }
      try {
        reply = JSON.parse(await readFile(join(DIR, name), 'utf8'))
      } catch {
        continue // Still being written: the next change event reads it again.
      }
      await unlink(join(DIR, name)).catch(() => {})
      const card = cards.get(id)
      if (!card || typeof reply.text !== 'string' || !reply.text.trim()) continue
      const repliedAt = typeof reply.at === 'number' ? reply.at : Date.now()
      const asked = (card.asks ??= []).find((a) => a.reply === undefined)
      if (asked) Object.assign(asked, { reply: reply.text.trim(), repliedAt })
      else card.asks.push({ text: '', askedAt: repliedAt, reply: reply.text.trim(), repliedAt })
      await save(card)
      void orca.host.call('notifications.show', { title: `Explanation from ${where(listId(card))}`, body: reply.text.trim().slice(0, 200) }).catch(() => {})
    }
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

  /** The CLI types into any terminal without moving your view. A `.mjs` is the tests' stand-in, which must run on every system. */
  const viaCli = (cli: string, terminalId: string, text: string) =>
    new Promise<boolean>((resolve) =>
      execFile(cli.endsWith('.mjs') ? process.execPath : cli, [...(cli.endsWith('.mjs') ? [cli] : []), 'terminal', 'send', '--terminal', terminalId, '--text', text, '--enter', '--json'], (error, stdout) => {
        if (error) orca.log(`send to ${terminalId} failed: ${error.message} ${stdout}`)
        resolve(!error)
      })
    )
  /** Where the CLI cannot be run safely (Windows): the host only types into the worktree in view, so show it first. */
  const viaHost = async (card: Card, text: string) => {
    const send = () => orca.host.call('terminal.sendText', { terminalId: card.terminalId, text, enter: true })
    try {
      return (await send()).accepted
    } catch (e) {
      orca.log(`send to ${card.terminalId}: ${e}; showing its workspace and trying again`)
    }
    try {
      const workspaceId = listId(card)
      if (workspaceId) await orca.host.call('workspace.open', { workspaceId })
      // The switch takes a moment to become the worktree in view.
      for (let attempt = 0; ; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 300))
        try {
          return (await send()).accepted
        } catch (e) {
          if (attempt === 6) throw e
        }
      }
    } catch (e) {
      orca.log(`send to ${card.terminalId} failed: ${e}`)
      return false
    }
  }

  const EXPLAIN = 'Explain this card and each of its options in simpler words.'
  /** What the agent reads: it must explain on the card and go on waiting, not take this for the answer. */
  function askLine(card: Card, text: string): string {
    const how = card.replyWith ? `${card.replyWith} <file>` : `the ask-owner script with: --reply ${card.id} <file>`
    return `Question about card ${card.id} (this is not the answer): ${text} Write your explanation in plain words to a text file, file it with ${how}, then end your turn. The card stays open and the answer comes later.`
  }
  /** Types every question not yet delivered. A refusal leaves it for the agent's next stop, or for you to ask again. */
  async function deliverAsks(card: Card): Promise<boolean> {
    for (const ask of card.asks ?? []) {
      if (ask.deliveredAt) continue
      const line = askLine(card, ask.text || EXPLAIN).replace(/\s*\n\s*/g, ' ')
      if (!(await (options.cli ? viaCli(options.cli, card.terminalId, line) : viaHost(card, line)))) return false
      ask.deliveredAt = Date.now()
      // The agent now works to explain: that is not "it may have its answer".
      delete card.seenIdle
      await save(card)
    }
    return true
  }

  async function deliver(card: Card): Promise<void> {
    // Newlines would submit the line early; the agent gets one line.
    const text = answerLine(card).replace(/\s*\n\s*/g, ' ')
    const accepted = await (options.cli ? viaCli(options.cli, card.terminalId, text) : viaHost(card, text))
    if (accepted) {
      card.state = 'answered'
      card.answer!.deliveredAt = Date.now()
      await save(card)
    } else if (options.cli) await close(card, 'The answer could not be delivered: the terminal is gone.')
    else {
      // The host refuses for more reasons than a closed terminal: keep the question, lose only the answer.
      card.state = 'open'
      delete card.answer
      await save(card)
      void orca.host.call('notifications.show', { title: `Answer to card ${card.id} was not delivered`, body: 'The card is open again: answer it once more.' }).catch(() => {})
    }
  }

  /** Closes cards whose terminal no longer exists, and forgets the agents of such terminals: Orca has no event for a closed terminal. */
  async function sweep(): Promise<void> {
    const live = [...cards.values()].filter((c) => c.state === 'open' || c.state === 'sent')
    for (const workspaceId of new Set([...live.map(listId), ...[...agents.values()].map((a) => a.workspaceId)])) {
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
      for (const [terminalId, agent] of agents) {
        if (agent.workspaceId !== workspaceId) continue
        const key = `agent:${terminalId}`
        if (ids.has(terminalId)) missing.delete(key)
        else if (!missing.has(key)) missing.set(key, Date.now())
        else if (Date.now() - missing.get(key)! > AGENT_GONE_MS) {
          agents.delete(terminalId)
          dialogs.delete(terminalId)
          missing.delete(key)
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
      else if (card.state === 'open' && e.state !== 'working' && card.asks?.some((a) => !a.deliveredAt)) await deliverAsks(card)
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

  async function refresh(): Promise<void> {
    await ready
    // The first read can fail while Orca is still approving the plugin: without this, every card stays "unknown workspace".
    if (!workspaces.size) await loadWorkspaces().catch((e) => orca.log(`workspace list failed: ${e}`))
    await scan()
    await sweep()
  }
  async function getInbox(): Promise<Inbox> {
    await refresh()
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

  /** Also called by the web page, so the input is checked, not trusted. */
  async function ask({ id, text }: { id: string; text: string }): Promise<{ ok: true }> {
    await ready
    const card = cards.get(id)
    if (!card || card.state !== 'open') throw new Error('This card is no longer open.')
    if (typeof text !== 'string' || text.length > 2000) throw new Error('This question does not fit the card.')
    if (card.asks?.some((a) => a.reply === undefined)) throw new Error('The agent has not explained your last question yet.')
    const asked = { text: text.trim(), askedAt: Date.now() }
    ;(card.asks ??= []).push(asked)
    await save(card)
    // A busy agent gets the question when it stops (agent.status.changed).
    if (agents.get(card.terminalId)?.state !== 'working' && !(await deliverAsks(card))) {
      card.asks.splice(card.asks.indexOf(asked), 1)
      await save(card)
      publish()
      throw new Error("The question could not be typed into the agent's terminal.")
    }
    publish()
    return { ok: true }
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

  const open_: Backend['handlers']['card.open'] = async ({ id }) => {
    const card = cards.get(id)
    if (!card) throw new Error('No such card.')
    // editor.open takes a path inside a workspace, so the cards folder is one (see README, Install).
    const { workspaces: list } = await orca.host.call('workspace.list')
    const folder = list.find((w) => samePath(w.path) === samePath(DIR))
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
    // "Waiting long" is a matter of time, not of an event: tell the lists once a minute. So is a closed
    // terminal, which nothing announces: look for those first, or its rows stay while no list is asked for.
    const minute = setInterval(() => void sweep().catch((e) => orca.log(`sweep failed: ${e}`)).then(publish), 60_000)
    const watcher = watch(DIR, () => {
      clearTimeout(timer)
      timer = setTimeout(() => void scan(), 200)
    })
    stop = () => {
      clearTimeout(timer)
      clearInterval(minute)
      watcher.close()
    }
    if (stopped) stop()
  })()

  return {
    handlers: { 'inbox.get': getInbox, 'card.send': send, 'card.ask': ask, 'card.dismiss': ({ id }) => dismiss(id), 'card.seen': ({ id }) => seen(id), 'card.open': open_, 'terminal.focus': focus, 'media.read': mediaRead },
    onStatus, toolBefore, toolAfter,
    stop: () => stop(),
    ready, inbox, refresh,
    mediaPath: (cardId, index) => cards.get(cardId)?.media[index] ?? null
  }
}
