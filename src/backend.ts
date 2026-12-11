// What the worker needs from wherever the cards live: this computer (local.ts) or, on a second
// computer, the first one's web page (remote.ts).
import type { PluginRequests } from 'orca'
import type { PluginEvents, PluginHooks } from 'orca/worker'

type Handler<K extends keyof PluginRequests> = (
  input: PluginRequests[K] extends { input: infer I } ? I : undefined
) => Promise<PluginRequests[K]['output']>

export type Backend = {
  handlers: { [K in keyof PluginRequests]: Handler<K> }
  onStatus(event: PluginEvents['agent.status.changed']): Promise<void>
  toolBefore(event: PluginHooks['agent.tool.before']['event']): void
  toolAfter(event: PluginHooks['agent.tool.after']['event']): void
  stop(): void
}
