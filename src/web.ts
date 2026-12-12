/// <reference types="node" />
// The inbox as a web page, for a browser on another computer: the same cards, answers and media.
// Every path starts with a secret, so the link is the key.
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import type { Inbox } from './protocol'
import { PAGE } from './web-page'

export type WebApi = {
  /** `own`: this device's cards only, which is what another device asks for. */
  inbox(own: boolean): Promise<Inbox>
  send(input: { id: string; choices: (number | null)[]; note: string }): Promise<unknown>
  ask(input: { id: string; text: string }): Promise<unknown>
  dismiss(id: string): Promise<unknown>
  seen(id: string): Promise<unknown>
  /** The file a card lists at this position, or null. */
  media(cardId: string, index: number): string | null
}

const TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm'
}

/** This computer's Tailscale address (100.64.0.0/10), or null when Tailscale is off. */
export function tailscaleAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      const [first, second] = a.address.split('.').map(Number)
      if (a.family === 'IPv4' && first === 100 && second >= 64 && second <= 127) return a.address
    }
  }
  return null
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function body(req: IncomingMessage): Promise<any> {
  let text = ''
  for await (const chunk of req) {
    text += chunk
    if (text.length > 100_000) throw new Error('Too large.')
  }
  return JSON.parse(text)
}

/** Sends a file, honouring Range so a video can seek. */
async function sendFile(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const { size } = await stat(path)
  const type = TYPES[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  if (!range) {
    res.writeHead(200, { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes' })
    createReadStream(path).pipe(res)
    return
  }
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
  if (start > end) {
    res.writeHead(416, { 'content-range': `bytes */${size}` }).end()
    return
  }
  res.writeHead(206, { 'content-type': type, 'content-length': end - start + 1, 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${size}` })
  createReadStream(path, { start, end }).pipe(res)
}

/** Starts the server; resolves with its port and a function that stops it. */
export function startWeb(options: { host: string; port: number; token: string; api: WebApi }): Promise<{ port: number; close(): void }> {
  const prefix = `/${options.token}/`
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    // No hint that anything is here without the secret.
    if (!url.pathname.startsWith(prefix)) return void res.writeHead(404).end()
    const route = `${req.method} ${url.pathname.slice(prefix.length)}`
    try {
      if (route === 'GET ') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(PAGE)
      } else if (route === 'GET api/inbox') json(res, 200, await options.api.inbox(url.searchParams.has('own')))
      else if (route === 'POST api/send') json(res, 200, await options.api.send(await body(req)))
      else if (route === 'POST api/ask') json(res, 200, await options.api.ask(await body(req)))
      else if (route === 'POST api/dismiss') json(res, 200, await options.api.dismiss((await body(req)).id))
      else if (route === 'POST api/seen') json(res, 200, await options.api.seen((await body(req)).id))
      else if (route === 'GET media') {
        const path = options.api.media(url.searchParams.get('card') ?? '', Number(url.searchParams.get('i')))
        if (path) await sendFile(req, res, path)
        else res.writeHead(404).end()
      } else res.writeHead(404).end()
    } catch (e) {
      if (res.headersSent) res.destroy()
      else json(res, 400, { error: e instanceof Error ? e.message : String(e) })
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, () => {
      const address = server.address()
      resolve({
        port: typeof address === 'object' && address ? address.port : options.port,
        close: () => {
          server.close()
          server.closeAllConnections()
        }
      })
    })
  })
}
