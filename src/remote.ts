// The worker on a second computer: the cards live on the first one, reached through its web page
// (web.ts). A panel has no network, so this worker fetches for it.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Backend } from './backend'
import type { Inbox } from './protocol'

const POLL_MS = 5000

export function startRemote(orca: OrcaWorkerApi, link: string): Backend {
  const base = link.endsWith('/') ? link : `${link}/`
  let shown = ''
  let known: Set<string> | null = null

  async function call(path: string, body?: unknown): Promise<any> {
    let res: Response
    try {
      res = await fetch(base + path, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) })
    } catch (e) {
      throw new Error(`Cannot reach the other computer: ${e instanceof Error ? e.message : e}`)
    }
    if (res.status === 404) throw new Error('The other computer refused the remote link: check it in the plugin settings.')
    const answer = await res.json()
    if (!res.ok) throw new Error(answer.error ?? 'The other computer refused the request.')
    return answer
  }

  async function getInbox(): Promise<Inbox> {
    const inbox: Inbox = { ...((await call('api/inbox')) as Inbox), remote: true, remoteUrl: base }
    const text = JSON.stringify(inbox)
    if (text !== shown) {
      shown = text
      orca.panels.post('inbox.changed', inbox)
      const count = inbox.open.filter((c) => c.state === 'open').length + inbox.dialogs.length
      void orca.host.call('statusBar.update', {
        id: 'inbox', text: `Questions: ${count}`, tone: count ? 'warning' : 'neutral',
        tooltip: count ? `${count} question(s) waiting for you` : 'No questions waiting'
      }).catch(() => {})
      // Cards already open when this computer connects are not news.
      for (const card of inbox.open) {
        if (known && !known.has(card.id)) void orca.host.call('notifications.show', { title: `Question from ${card.where}`, body: card.summary }).catch(() => {})
      }
      known = new Set(inbox.open.map((c) => c.id))
    }
    return inbox
  }

  const timer = setInterval(() => void getInbox().catch(() => {}), POLL_MS)
  void getInbox().catch((e) => orca.log(String(e)))

  const here = async (): Promise<never> => {
    throw new Error('Not available from this computer.')
  }
  return {
    handlers: {
      'inbox.get': getInbox,
      'card.send': async (input) => {
        const result = await call('api/send', input)
        await getInbox()
        return result
      },
      'card.dismiss': async (input) => {
        const result = await call('api/dismiss', input)
        await getInbox()
        return result
      },
      'card.seen': async (input) => {
        const result = await call('api/seen', input)
        await getInbox()
        return result
      },
      'card.open': here, 'terminal.focus': here, 'media.read': here
    },
    // Agents on this computer are not this inbox's business: their cards belong to the other one.
    onStatus: async () => {},
    toolBefore: () => {},
    toolAfter: () => {},
    stop: () => clearInterval(timer)
  }
}
