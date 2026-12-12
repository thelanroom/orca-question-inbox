/// <reference types="node" />
// The plugin's worker (Node): one inbox over this device's cards and those of the linked devices.
import { existsSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Backend } from './backend'
import { startHub } from './hub'
import { tailscaleAddress } from './web'

const MAC_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca'
const running = new Set<Promise<Backend>>()

export function deactivate(): void {
  for (const backend of running) void backend.then((b) => b.stop())
  running.clear()
}

export default function activate(orca: OrcaWorkerApi): void {
  // Read now, not at import or after a wait, so a test can give each worker its own folder and stand-ins.
  const env = process.env
  const dir = env.QUESTION_INBOX_DIR ?? join(homedir(), '.orca-question-inbox', 'cards')
  // Only a native program: a .cmd runs through a shell, which must not see text an agent or a note supplies.
  const installed = [MAC_CLI, join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'orca', 'resources', 'bin', 'orca.exe')]
  const cli = env.QUESTION_INBOX_ORCA !== undefined ? env.QUESTION_INBOX_ORCA || null : installed.find((p) => existsSync(p)) ?? null
  const webHost = env.QUESTION_INBOX_WEB_HOST ?? tailscaleAddress()
  const webPort = env.QUESTION_INBOX_WEB_PORT ? Number(env.QUESTION_INBOX_WEB_PORT) : undefined
  const text = (key: string) => orca.settings.get(key).then((v) => (typeof v === 'string' ? v.trim() : ''), () => '')

  // The settings are read asynchronously, but handlers must exist before the first panel request.
  const backend = Promise.all([text('remoteLink'), text('deviceName')]).then(([links, name]) =>
    startHub(orca, {
      dir, cli, webHost, webPort, pollMs: env.QUESTION_INBOX_POLL_MS ? Number(env.QUESTION_INBOX_POLL_MS) : undefined,
      device: name || (platform() === 'darwin' ? 'Mac' : platform() === 'win32' ? 'PC' : 'Linux'),
      peers: links.split(/[\s,]+/).filter(Boolean)
    })
  )
  running.add(backend)
  orca.panels.handle('inbox.get', async () => (await backend).handlers['inbox.get'](undefined))
  orca.panels.handle('card.send', async (input) => (await backend).handlers['card.send'](input))
  orca.panels.handle('card.ask', async (input) => (await backend).handlers['card.ask'](input))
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
