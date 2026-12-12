/// <reference types="node" />
// One inbox over several devices: this device's own cards (local.ts) plus those of each linked
// device, read through its web page (web.ts). It also serves this device's page to the others.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Backend } from './backend'
import { startLocal, type LocalOptions } from './local'
import type { Inbox } from './protocol'
import { startWeb } from './web'

const POLL_MS = 5000
const PEER_TIMEOUT_MS = 4000
/** A sleeping laptop or one lost request is not a device gone: its cards stay until this many misses in a row. */
const MISSES = 3
const HISTORY = 50
const WEB_PORT = 47821
const CLI_TIMEOUT_MS = 8000

export type HubOptions = Omit<LocalOptions, 'changed'> & {
  /** The links of the other devices' web pages. */
  peers: string[]
  /** The address this device's page listens on, or null to leave it off. */
  webHost: string | null
  webPort?: number
  /** How often the other devices are asked; a test shortens it. */
  pollMs?: number
}

type Peer = { base: string; inbox: Inbox | null; error: string | null; misses: number }

export function startHub(orca: OrcaWorkerApi, options: HubOptions): Backend {
  const peers: Peer[] = options.peers.map((link) => ({ base: link.endsWith('/') ? link : `${link}/`, inbox: null, error: null, misses: 0 }))
  let remoteUrl: string | undefined
  let posted = ''
  /** Peer cards already announced; null until the first answer, since cards open before are not news. */
  let known: Set<string> | null = null
  const local = startLocal(orca, { ...options, changed: () => publish() })

  /** A card on another device is named `<peer number>~<its id there>` here. */
  const split = (id: string): { peer: Peer; id: string } | null => {
    const match = /^(\d+)~(.+)$/.exec(String(id))
    return match && peers[Number(match[1])] ? { peer: peers[Number(match[1])], id: match[2] } : null
  }

  async function call(peer: Peer, path: string, body?: unknown): Promise<any> {
    let res: Response
    try {
      res = await fetch(peer.base + path, { signal: AbortSignal.timeout(PEER_TIMEOUT_MS), ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) })
    } catch (e) {
      throw new Error(`Cannot reach the other device: ${e instanceof Error ? e.message : e}`)
    }
    if (res.status === 404) throw new Error('The other device refused its link: check it in the plugin settings.')
    const answer = await res.json()
    if (!res.ok) throw new Error(answer.error ?? 'The other device refused the request.')
    return answer
  }

  /** Runs the Orca CLI and gives its output. A `.mjs` is the tests' stand-in. */
  const orcaCli = (...args: string[]) =>
    new Promise<string>((resolve, reject) => {
      const cli = options.cli as string
      execFile(cli.endsWith('.mjs') ? process.execPath : cli, [...(cli.endsWith('.mjs') ? [cli] : []), ...args, '--json'], { timeout: CLI_TIMEOUT_MS }, (error, stdout) => (error ? reject(error) : resolve(stdout)))
    })

  /** A terminal of another device shows here only through Orca's own pairing: each paired Orca is asked for it in turn. */
  const focus: Backend['handlers']['terminal.focus'] = async (input) => {
    if (!input.elsewhere) return local.handlers['terminal.focus'](input)
    try {
      const paired: { id: string }[] = options.cli ? JSON.parse(await orcaCli('environment', 'list')).result.environments : []
      for (const { id } of paired) {
        if (await orcaCli('terminal', 'switch', '--environment', id, '--terminal', input.terminalId).then(() => true, () => false)) return { ok: true as const }
      }
    } catch (e) {
      orca.log(`paired Orca list failed: ${e}`)
    }
    const body = 'It is on another device. Pair this Orca with that device to jump to its terminals from here.'
    void orca.host.call('notifications.show', { title: 'Cannot show that terminal', body }).catch(() => {})
    throw new Error(body)
  }

  async function fetchPeers(): Promise<void> {
    await Promise.all(peers.map(async (peer) => {
      try {
        peer.inbox = (await call(peer, 'api/inbox?own')) as Inbox
        peer.error = null
        peer.misses = 0
      } catch (e) {
        if (++peer.misses < MISSES && peer.inbox) return
        // By now its last known cards are stale: better to say it is away.
        peer.inbox = null
        peer.error = e instanceof Error ? e.message : String(e)
      }
    }))
  }

  function merged(): Inbox {
    const all = local.inbox()
    const result: Inbox = { ...all, open: [...all.open], history: [...all.history], dialogs: [...all.dialogs], waiting: [...all.waiting], devices: [...all.devices], unreachable: [] }
    peers.forEach((peer, n) => {
      if (!peer.inbox) return void (peer.error && result.unreachable.push(peer.error))
      const there = <T extends object>(row: T) => ({ ...row, peer: peer.base })
      result.open.push(...peer.inbox.open.map((c) => ({ ...there(c), id: `${n}~${c.id}`, localId: c.id })))
      result.history.push(...peer.inbox.history.map((c) => ({ ...there(c), id: `${n}~${c.id}`, localId: c.id })))
      result.dialogs.push(...peer.inbox.dialogs.map(there))
      result.waiting.push(...peer.inbox.waiting.map(there))
      result.devices.push(...peer.inbox.devices.filter((d) => !result.devices.includes(d)))
    })
    // Orca refuses an answer with an undefined value in it, so the key exists only while the page is on.
    if (remoteUrl) result.remoteUrl = remoteUrl
    result.open.sort((a, b) => a.createdAt - b.createdAt)
    result.history.sort((a, b) => (b.closedAt ?? b.answer?.sentAt ?? 0) - (a.closedAt ?? a.answer?.sentAt ?? 0))
    result.history = result.history.slice(0, HISTORY)
    return result
  }

  /** Tells the open lists and the status bar, and announces cards that are new on another device. */
  function publish(): Inbox {
    const now = merged()
    const text = JSON.stringify(now)
    if (text !== posted) {
      posted = text
      orca.panels.post('inbox.changed', now)
      const count = now.open.filter((c) => c.state === 'open').length + now.dialogs.length
      void orca.host.call('statusBar.update', {
        id: 'inbox', text: `Questions: ${count}`, tone: count ? 'warning' : 'neutral',
        tooltip: count ? `${count} question(s) waiting for you` : 'No questions waiting'
      }).catch(() => {})
    }
    if (peers.some((p) => p.inbox)) {
      const theirs = now.open.filter((c) => c.peer)
      for (const card of theirs) {
        if (known && !known.has(card.id)) void orca.host.call('notifications.show', { title: `Question from ${card.device}: ${card.where}`, body: card.summary }).catch(() => {})
      }
      known = new Set(theirs.map((c) => c.id))
    }
    return now
  }

  /** Never waits for another device: a list must open at once even when one is asleep. The poll brings their news. */
  async function getInbox(): Promise<Inbox> {
    await local.refresh()
    return publish()
  }

  /** Runs an action where the card lives. */
  const routed = <I extends { id: string }, O>(path: string, here: (input: I) => Promise<O>) => async (input: I): Promise<O> => {
    const far = split(input.id)
    if (!far) return here(input)
    const result = await call(far.peer, path, { ...input, id: far.id })
    await fetchPeers()
    publish()
    return result
  }
  const send = routed('api/send', local.handlers['card.send'])
  const dismiss = routed('api/dismiss', local.handlers['card.dismiss'])
  const seen = routed('api/seen', local.handlers['card.seen'])
  const elsewhere = async (): Promise<never> => {
    throw new Error('This card lives on another device: open it on that device\'s page.')
  }

  /** This device's page: on the given address only, behind a secret link. */
  async function serveWeb(): Promise<() => void> {
    if (!options.webHost) {
      orca.log('web page off: Tailscale is not running on this computer')
      return () => {}
    }
    const configFile = join(options.dir, '..', 'web.json')
    let config = JSON.parse(await readFile(configFile, 'utf8').catch(() => 'null')) as { token: string; port: number } | null
    if (!config?.token) {
      config = { token: randomBytes(24).toString('base64url'), port: WEB_PORT }
      await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
    }
    const web = await startWeb({
      host: options.webHost, port: options.webPort ?? config.port, token: config.token,
      api: {
        // Another device asks for this device's cards only, or each would hand the other's back.
        inbox: async (own) => {
          if (!own) return getInbox()
          await local.refresh()
          return local.inbox()
        },
        send, dismiss: (id) => dismiss({ id }), seen: (id) => seen({ id }), media: local.mediaPath
      }
    })
    remoteUrl = `http://${options.webHost}:${web.port}/${config.token}/`
    return web.close
  }

  let stopped = false
  let stop = (): void => {
    stopped = true
  }
  const started = local.ready.then(async () => {
    const closeWeb = await serveWeb().catch((e) => {
      orca.log(`web page off: ${e}`)
      return () => {}
    })
    const timer = peers.length ? setInterval(() => void fetchPeers().then(publish), options.pollMs ?? POLL_MS) : undefined
    stop = () => {
      clearInterval(timer)
      closeWeb()
    }
    if (stopped) stop()
    if (peers.length) void fetchPeers().then(publish)
  })

  return {
    handlers: {
      'inbox.get': async () => {
        await started
        return getInbox()
      },
      'card.send': send, 'card.dismiss': dismiss, 'card.seen': seen,
      'card.open': (input) => (split(input.id) ? elsewhere() : local.handlers['card.open'](input)),
      'terminal.focus': focus,
      'media.read': local.handlers['media.read']
    },
    onStatus: local.onStatus,
    toolBefore: local.toolBefore,
    toolAfter: local.toolAfter,
    stop: () => {
      stop()
      local.stop()
    }
  }
}
