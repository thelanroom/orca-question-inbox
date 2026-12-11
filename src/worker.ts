/// <reference types="node" />
// The plugin's worker (Node). With no remote link set it runs where the agents run and owns the
// cards (local.ts); with one, it shows another computer's cards through its web page (remote.ts).
import type { OrcaWorkerApi } from 'orca/worker'
import type { Backend } from './backend'
import { startLocal } from './local'
import { startRemote } from './remote'

const running = new Set<Promise<Backend>>()

export function deactivate(): void {
  for (const backend of running) void backend.then((b) => b.stop())
  running.clear()
}

export default function activate(orca: OrcaWorkerApi): void {
  // The setting is read asynchronously, but handlers must exist before the first panel request.
  const backend = orca.settings.get('remoteLink').catch(() => '').then((link) =>
    typeof link === 'string' && link.trim() ? startRemote(orca, link.trim()) : startLocal(orca)
  )
  running.add(backend)
  orca.panels.handle('inbox.get', async () => (await backend).handlers['inbox.get'](undefined))
  orca.panels.handle('card.send', async (input) => (await backend).handlers['card.send'](input))
  orca.panels.handle('card.dismiss', async (input) => (await backend).handlers['card.dismiss'](input))
  orca.panels.handle('card.seen', async (input) => (await backend).handlers['card.seen'](input))
  orca.panels.handle('card.open', async (input) => (await backend).handlers['card.open'](input))
  orca.panels.handle('terminal.focus', async (input) => (await backend).handlers['terminal.focus'](input))
  orca.panels.handle('media.read', async (input) => (await backend).handlers['media.read'](input))
  orca.events.on('agent.status.changed', async (e) => (await backend).onStatus(e))
  // A hook must answer at once: note the call, never hold it.
  orca.hooks.on('agent.tool.before', (e) => void backend.then((b) => b.toolBefore(e)))
  orca.hooks.on('agent.tool.after', (e) => void backend.then((b) => b.toolAfter(e)))
}
