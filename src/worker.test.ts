// The card lifecycle over the real worker: real card files in a temporary folder, a stand-in Orca
// host, and a stand-in `orca` CLI that records what would be typed into the terminal.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { Card, Inbox } from './protocol'
import * as main from './worker'

const TERM = 'term_1'
const WORKSPACE = { id: 'identity:w1', kind: 'worktree', name: 'fix-login', project: 'game', projectId: 'p1', path: '/repo/fix-login', branch: 'fix', hostId: 'local' }

let dir: string
let sentLog: string
let worker: Awaited<ReturnType<typeof mountWorker>>
const realNow = Date.now

function card(id: string, over: Partial<Card> = {}): Card {
  return {
    id, state: 'open', createdAt: 1000 + Number(id), terminalId: TERM, workspaceId: 'repo-1::/repo/fix-login', cwd: '/repo/fix-login',
    summary: `Summary ${id}`, detail: 'Detail',
    questions: [
      { question: 'Merge?', options: [{ label: 'Merge now', effect: 'Merges.' }, { label: 'Wait', effect: 'Waits.' }], recommended: 1, why: 'Small.' },
      { question: 'Tell QC?', options: [{ label: 'Yes', effect: 'Comment.' }, { label: 'No', effect: 'Nothing.' }], recommended: 2, why: 'Rule.' }
    ],
    media: [], ...over
  }
}
const file = (id: string) => join(dir, `${id}.qcard.json`)
const write = (c: Card) => writeFileSync(file(c.id), JSON.stringify(c))
const stored = (id: string) => JSON.parse(readFileSync(file(id), 'utf8')) as Card
const inbox = () => worker.request('inbox.get') as Promise<Inbox>
const sent = () => (existsSync(sentLog) ? readFileSync(sentLog, 'utf8').trim().split('\n') : [])
const status = (state: 'working' | 'blocked' | 'waiting' | 'done', terminalId = TERM) =>
  worker.emit('agent.status.changed', { workspaceId: null, workspaceListId: WORKSPACE.id, paneKey: 'pane', terminalId, title: 'Lead', state, receivedAt: realNow() })

/** A stand-in `orca` CLI in JavaScript, so it runs on Windows too: it records its arguments in `log`. */
const recorder = (log: string) => `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n')\n`

/** Records what would be typed, or fails when `ok` is false. */
function fakeCli(ok: boolean): void {
  const path = join(dir, '..', `orca-${ok ? 'ok' : 'fail'}.mjs`)
  writeFileSync(path, ok ? recorder(sentLog) : 'process.exit(1)\n')
  process.env.QUESTION_INBOX_ORCA = path
}

async function start(options: { terminals?: string[]; agents?: unknown[] } = {}): Promise<void> {
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'notifications:show', 'settings:own'],
    settings: { deviceName: 'Mac' },
    results: {
      'workspace.list': { workspaces: [{ ...WORKSPACE, status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: null } }], truncated: false },
      'agents.list': { agents: options.agents ?? [] },
      'terminal.list': { terminals: (options.terminals ?? [TERM]).map((id) => ({ id, title: 'Lead' })), truncated: false }
    }
  })
  worker = await mountWorker(main, { host, events: ['agent.status.changed'], hooks: ['agent.tool.before', 'agent.tool.after'] })
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'question-inbox-'))
  dir = join(root, 'cards')
  mkdirSync(dir)
  sentLog = join(root, 'sent.log')
  process.env.QUESTION_INBOX_DIR = dir
  process.env.QUESTION_INBOX_WEB_HOST = '127.0.0.1'
  process.env.QUESTION_INBOX_WEB_PORT = '0'
  process.env.QUESTION_INBOX_POLL_MS = '40'
  fakeCli(true)
})
afterEach(async () => {
  Date.now = realNow
  await worker.deactivate()
  rmSync(join(dir, '..'), { recursive: true, force: true })
})

test('a filed card is listed with its workspace and agent, and notified once', async () => {
  await start()
  write(card('1'))
  const first = await inbox()
  assert.equal(first.open.length, 1)
  assert.equal(first.open[0].where, 'game / fix-login')
  assert.equal(first.open[0].agent, 'Lead')
  await inbox()
  const notes = worker.host.callsOf('notifications.show')
  assert.equal(notes.length, 1)
  assert.deepEqual(notes[0], { title: 'Question from game / fix-login', body: 'Summary 1' })
  assert.equal(stored('1').notified, true)
  const bar = worker.host.callsOf('statusBar.update').at(-1) as { text: string }
  assert.equal(bar.text, 'Questions: 1')
})

test('open cards are ordered longest waiting first', async () => {
  await start()
  write(card('2'))
  write(card('1'))
  assert.deepEqual((await inbox()).open.map((c) => c.id), ['1', '2'])
})

test('an answer to a stopped agent is typed into its terminal as one line and the card moves to history', async () => {
  await start()
  write(card('1'))
  await inbox()
  await status('done')
  const result = await worker.request('card.send', { id: '1', choices: [0, 1], note: 'skip the\nphone pass' })
  assert.deepEqual(result, { state: 'answered' })
  assert.deepEqual(sent(), [
    `terminal send --terminal ${TERM} --text Answer to card 1: Q1 = a (Merge now). Q2 = b (No). Note: skip the phone pass --enter --json`
  ])
  const now = await inbox()
  assert.deepEqual(now.open, [])
  assert.deepEqual(now.history.map((c) => [c.id, c.state]), [['1', 'answered']])
  assert.ok(stored('1').answer?.deliveredAt)
})

test('an answer needs a choice for every question, unless a note is written', async () => {
  await start()
  write(card('1'))
  await inbox()
  await assert.rejects(worker.request('card.send', { id: '1', choices: [0, null], note: ' ' }), /Pick an answer/)
  assert.equal(stored('1').state, 'open')
  assert.deepEqual(sent(), [])
  await worker.request('card.send', { id: '1', choices: [0, null], note: 'ask me tomorrow' })
  assert.match(sent()[0], /Q1 = a \(Merge now\)\. Q2 = see note\. Note: ask me tomorrow/)
})

test('a card that is not open cannot be answered again', async () => {
  await start()
  write(card('1'))
  await inbox()
  await worker.request('card.send', { id: '1', choices: [0, 0], note: '' })
  await assert.rejects(worker.request('card.send', { id: '1', choices: [1, 1], note: '' }), /no longer open/)
  assert.equal(sent().length, 1)
})

test('an answer to a busy agent is held, then delivered when the agent stops', async () => {
  await start()
  write(card('1'))
  await inbox()
  await status('working')
  assert.deepEqual(await worker.request('card.send', { id: '1', choices: [1, 0], note: '' }), { state: 'sent' })
  assert.deepEqual(sent(), [])
  assert.equal((await inbox()).open[0].state, 'sent')
  await status('done')
  assert.equal(sent().length, 1)
  assert.equal(stored('1').state, 'answered')
})

test('an agent that works again after stopping keeps its card open, flagged, until dismissed', async () => {
  await start()
  write(card('1'))
  await inbox()
  await status('working')
  assert.equal(stored('1').resumed, undefined, 'still in the turn that filed the card')
  await status('done')
  await status('working')
  const now = await inbox()
  assert.equal(now.open[0].state, 'open')
  assert.equal(now.open[0].resumed, true)
  await worker.request('card.dismiss', { id: '1' })
  assert.equal(stored('1').state, 'closed')
  assert.deepEqual((await inbox()).open, [])
})

test('a flagged card can still be answered from the list', async () => {
  await start()
  write(card('1', { seenIdle: true, resumed: true }))
  await inbox()
  await status('done')
  await worker.request('card.send', { id: '1', choices: [0, 0], note: '' })
  assert.equal(stored('1').state, 'answered')
})

test('a card closes only after its terminal has been missing for a minute', async () => {
  await start({ terminals: [] })
  write(card('1'))
  let now = realNow()
  Date.now = () => now
  assert.equal((await inbox()).open.length, 1, 'one absence proves nothing: Orca may be restarting')
  now += 30_000
  assert.equal((await inbox()).open.length, 1)
  now += 31_000
  const after = await inbox()
  assert.deepEqual(after.open, [])
  assert.equal(after.history[0].closedReason, "The agent's terminal was closed.")
})

test('a terminal that comes back resets the missing clock', async () => {
  await start({ terminals: [] })
  write(card('1'))
  let now = realNow()
  Date.now = () => now
  await inbox()
  worker.host.respond('terminal.list', { terminals: [{ id: TERM, title: 'Lead' }], truncated: false })
  now += 61_000
  await inbox()
  worker.host.respond('terminal.list', { terminals: [], truncated: false })
  now += 30_000
  assert.equal((await inbox()).open.length, 1)
})

test('a failed delivery closes the card with the reason', async () => {
  fakeCli(false)
  await start()
  write(card('1'))
  await inbox()
  assert.deepEqual(await worker.request('card.send', { id: '1', choices: [0, 0], note: '' }), { state: 'closed' })
  assert.match(stored('1').closedReason ?? '', /could not be delivered/)
})

test("a question in Claude's own dialog is listed until it is answered", async () => {
  await start()
  const call = { agent: 'claude', workspaceId: null, terminalId: TERM, tool: 'AskUserQuestion', callId: 'c1',
    input: { questions: [{ question: 'Which base?', header: 'Base', options: [{ label: 'dev' }, { label: 'hotfix' }], multiSelect: false }] } }
  const decision = await worker.hooks.fire('agent.tool.before', call)
  assert.equal(decision.kind, 'continue')
  assert.deepEqual((await inbox()).dialogs.map((d) => d.questions), [[{ question: 'Which base?', options: ['dev', 'hotfix'] }]])
  await worker.hooks.fire('agent.tool.after', call)
  assert.deepEqual((await inbox()).dialogs, [])
})

test('other tool calls pass through untouched and are not listed', async () => {
  await start()
  const decision = await worker.hooks.fire('agent.tool.before', { agent: 'claude', workspaceId: null, terminalId: TERM, tool: 'Bash', input: { command: 'ls' } })
  assert.equal(decision.kind, 'continue')
  assert.deepEqual((await inbox()).dialogs, [])
})

test('a stopped agent shows as waiting only while it has no open card', async () => {
  await start()
  await status('done')
  await status('waiting', 'term_2')
  assert.deepEqual((await inbox()).waiting.map((w) => [w.terminalId, w.needsYou]), [['term_2', true], [TERM, false]])
  write(card('1'))
  assert.deepEqual((await inbox()).waiting.map((w) => w.terminalId), ['term_2'])
})

test('media is read in chunks, and only for files a card lists', async () => {
  await start()
  const picture = join(dir, '..', 'shot.png')
  writeFileSync(picture, Buffer.from('hello media'))
  write(card('1', { media: [picture] }))
  await inbox()
  const chunk = (await worker.request('media.read', { path: picture, offset: 6 })) as { base64: string; size: number }
  assert.equal(Buffer.from(chunk.base64, 'base64').toString(), 'media')
  assert.equal(chunk.size, 11)
  await assert.rejects(worker.request('media.read', { path: '/etc/hosts', offset: 0 }), /No card lists this file/)
})

test('a card file deleted by hand leaves the open list and the history', async () => {
  await start()
  write(card('1'))
  write(card('2', { state: 'answered', answer: { choices: [0, 0], note: '', sentAt: 5 } }))
  write(card('3'))
  assert.equal((await inbox()).open.length, 2)
  rmSync(file('1'))
  rmSync(file('2'))
  const now = await inbox()
  assert.deepEqual(now.open.map((c) => c.id), ['3'])
  assert.deepEqual(now.history, [])
})

test('a half-written card file is skipped, then read once complete', async () => {
  await start()
  writeFileSync(file('1'), '{"id": "1", "sta')
  assert.deepEqual((await inbox()).open, [])
  write(card('1'))
  assert.equal((await inbox()).open.length, 1)
})

test('Details opens the card file in a tab and shows the workspace that holds it', async () => {
  await start()
  write(card('1'))
  await inbox()
  await assert.rejects(worker.request('card.open', { id: '1' }), /Add the cards folder to Orca once/)
  const folder = { id: 'folder-1', kind: 'folder', name: 'cards', path: dir, branch: null, hostId: null }
  worker.host.respond('workspace.list', { workspaces: [WORKSPACE, folder], truncated: false })
  worker.host.respond('editor.open', { opened: true })
  worker.host.respond('workspace.open', { opened: true })
  await worker.request('card.open', { id: '1' })
  assert.deepEqual(worker.host.callsOf('editor.open'), [{ workspaceId: 'folder-1', path: '1.qcard.json' }])
  assert.deepEqual(worker.host.callsOf('workspace.open'), [{ workspaceId: 'folder-1' }])
})

test('a card carries its project, and keeps it after its workspace is removed', async () => {
  await start()
  write(card('1'))
  assert.equal((await inbox()).open[0].project, 'game')
  assert.equal(stored('1').project, 'game')
  await worker.deactivate()
  // A later run of the plugin: the workspace is gone, the card is history.
  write({ ...stored('1'), state: 'answered', workspaceId: 'repo-1::/repo/removed', answer: { choices: [0, 0], note: '', sentAt: 5 } })
  await start()
  const row = (await inbox()).history[0]
  assert.equal(row.project, 'game')
  assert.equal(row.where, 'unknown workspace')
})

test('a card is new until it is opened in a list, and only an open card can be new', async () => {
  await start()
  write(card('1'))
  write(card('2', { state: 'answered', answer: { choices: [0, 0], note: '', sentAt: 5 } }))
  assert.equal((await inbox()).open[0].unread, true)
  await worker.request('card.seen', { id: '1' })
  await worker.request('card.seen', { id: '2' })
  const now = await inbox()
  assert.equal(now.open[0].unread, false)
  assert.ok(stored('1').seenAt)
  assert.equal(now.history[0].unread, false)
  assert.equal(stored('2').seenAt, undefined)
})

test('an open card counts as waiting long after thirty minutes', async () => {
  await start()
  const filed = realNow()
  write(card('1', { createdAt: filed }))
  write(card('2', { createdAt: filed, state: 'sent', answer: { choices: [0, 0], note: '', sentAt: filed } }))
  let now = filed + 29 * 60_000
  Date.now = () => now
  assert.deepEqual((await inbox()).open.map((c) => c.overdue), [false, false])
  now = filed + 31 * 60_000
  assert.deepEqual((await inbox()).open.map((c) => c.overdue), [true, false], 'a sent card is waiting on the agent, not on you')
})

test('a workspace list that fails at start is read again, so cards do not stay in an unknown workspace', async () => {
  let failing = true
  worker = await mountIt({}, { 'workspace.list': () => {
    if (failing) throw hostError('not_permitted', 'plugin is not enabled with current consent')
    return { workspaces: [{ ...WORKSPACE, status: { state: 'active', unread: false, terminalCount: 0, lastActivityAt: null } }], truncated: false }
  } })
  write(card('1', { notified: true }))
  assert.equal((await inbox()).open[0].where, 'unknown workspace')
  failing = false
  assert.equal((await inbox()).open[0].where, 'game / fix-login')
})

test('a card from a folder workspace, which names no path, is matched by the folder it was filed from', async () => {
  await start()
  write(card('1', { workspaceId: 'folder:abc', cwd: '/repo/fix-login' }))
  const row = (await inbox()).open[0]
  assert.equal(row.where, 'game / fix-login')
  assert.equal(row.project, 'game')
})

test('a Windows card matches its workspace whatever the slashes and the case', async () => {
  const windows = { ...WORKSPACE, path: 'D:/Work/Game' }
  worker = await mountWorker(main, {
    host: mockHost({
      capabilities: ['workspace:read', 'agent:read', 'notifications:show', 'settings:own'],
      results: { 'workspace.list': { workspaces: [{ ...windows, status: { state: 'active', unread: false, terminalCount: 0, lastActivityAt: null } }], truncated: false }, 'terminal.list': { terminals: [{ id: TERM }], truncated: false } }
    }),
    events: ['agent.status.changed'], hooks: ['agent.tool.before', 'agent.tool.after']
  })
  write(card('1', { workspaceId: 'repo-1::d:\\work\\game', cwd: 'd:\\work\\game' }))
  write(card('2', { workspaceId: 'folder:abc', cwd: 'D:\\Work\\Game\\' }))
  assert.deepEqual((await inbox()).open.map((c) => c.project), ['game', 'game'])
})

// The web page for another computer: the same worker, reached over HTTP.
async function web(): Promise<string> {
  const url = (await inbox()).remoteUrl
  assert.ok(url, 'the page is on')
  return url
}

test('the web page needs the secret link, and nothing else answers', async () => {
  await start()
  const url = await web()
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{32}\/$/)
  const origin = new URL(url).origin
  assert.equal((await fetch(`${origin}/`)).status, 404)
  assert.equal((await fetch(`${origin}/wrong-secret/api/inbox`)).status, 404)
  const page = await fetch(url)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<title>Question Inbox<\/title>/)
  // Windows has no such file modes.
  if (process.platform !== 'win32') assert.equal(stored_secret_mode(), 0o600)
})
const stored_secret_mode = () => statSync(join(dir, '..', 'web.json')).mode & 0o777

test('a card answered from the web page is typed into the terminal like one answered in Orca', async () => {
  await start()
  write(card('1'))
  const url = await web()
  const listed = (await (await fetch(`${url}api/inbox`)).json()) as Inbox
  assert.deepEqual(listed.open.map((c) => c.summary), ['Summary 1'])
  const post = (data: unknown) => fetch(`${url}api/send`, { method: 'POST', body: JSON.stringify(data) })
  const refused = await post({ id: '1', choices: [0, null], note: '' })
  assert.equal(refused.status, 400)
  assert.match(((await refused.json()) as { error: string }).error, /Pick an answer/)
  assert.equal((await post({ id: '1', choices: [0, 7], note: '' })).status, 400, 'an option the card does not have')
  assert.equal((await fetch(`${url}api/seen`, { method: 'POST', body: JSON.stringify({ id: '1' }) })).status, 200)
  assert.ok(stored('1').seenAt)
  assert.equal((await post({ id: '1', choices: 'a', note: 5 })).status, 400)
  assert.deepEqual(sent(), [])
  const ok = await post({ id: '1', choices: [1, 0], note: 'from the PC' })
  assert.deepEqual(await ok.json(), { state: 'answered' })
  assert.deepEqual(sent(), [`terminal send --terminal ${TERM} --text Answer to card 1: Q1 = b (Wait). Q2 = a (Yes). Note: from the PC --enter --json`])
})

test('the web page serves the media a card lists, with seeking, and no other file', async () => {
  await start()
  const clip = join(dir, '..', 'clip.mp4')
  writeFileSync(clip, Buffer.from('0123456789'))
  write(card('1', { media: [clip] }))
  const url = await web()
  const whole = await fetch(`${url}media?card=1&i=0`)
  assert.equal(whole.headers.get('content-type'), 'video/mp4')
  assert.equal(await whole.text(), '0123456789')
  const part = await fetch(`${url}media?card=1&i=0`, { headers: { range: 'bytes=4-6' } })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), 'bytes 4-6/10')
  assert.equal(await part.text(), '456')
  assert.equal((await fetch(`${url}media?card=1&i=1`)).status, 404)
  assert.equal((await fetch(`${url}media?card=9&i=0`)).status, 404)
  assert.equal((await fetch(`${url}media?card=1&i=../../etc/hosts`)).status, 404)
})

test('a flagged card can be dismissed from the web page', async () => {
  await start()
  write(card('1', { seenIdle: true, resumed: true }))
  const url = await web()
  assert.equal((await fetch(`${url}api/dismiss`, { method: 'POST', body: JSON.stringify({ id: '1' }) })).status, 200)
  assert.equal(stored('1').state, 'closed')
})

// Several devices: each keeps its own cards and shows the others' through their pages.
const TOKEN = 's'.repeat(32)
const link = (port: number) => `http://127.0.0.1:${port}/${TOKEN}/`
const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
  })
/** A stand-in for another device's page; resolves once it listens, with its link. */
const stub = (handler: Parameters<typeof createServer>[1]) =>
  new Promise<{ server: ReturnType<typeof createServer>; link: string }>((resolve) => {
    const server = createServer(handler).listen(0, '127.0.0.1', () => resolve({ server, link: `http://127.0.0.1:${(server.address() as { port: number }).port}/secret/` }))
  })
async function until(what: string, check: () => unknown | Promise<unknown>): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  assert.fail(`never happened: ${what}`)
}
const mountIt = (settings: Record<string, string>, results: Record<string, unknown> = {}) =>
  mountWorker(main, {
    host: mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'notifications:show', 'settings:own', 'terminal:send'],
      settings: { deviceName: 'Mac', ...settings },
      results: {
        'workspace.list': { workspaces: [{ ...WORKSPACE, status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: null } }], truncated: false },
        'agents.list': { agents: [] },
        'terminal.list': { terminals: [{ id: TERM, title: 'Lead' }], truncated: false },
        ...results
      }
    }),
    events: ['agent.status.changed'], hooks: ['agent.tool.before', 'agent.tool.after']
  })

/** This device as "Mac" and a second one as "PC", each with its own cards folder and terminal stand-in, linked both ways. */
async function pair() {
  const [macPort, pcPort] = [await freePort(), await freePort()]
  const root = join(dir, '..', 'pc')
  const pcDir = join(root, 'cards')
  mkdirSync(pcDir, { recursive: true })
  const pcLog = join(root, 'sent.log')
  writeFileSync(join(root, 'orca.mjs'), recorder(pcLog))
  for (const folder of [join(dir, '..'), root]) writeFileSync(join(folder, 'web.json'), JSON.stringify({ token: TOKEN, port: 1 }))
  const mac = { dir: process.env.QUESTION_INBOX_DIR, cli: process.env.QUESTION_INBOX_ORCA }
  process.env.QUESTION_INBOX_WEB_PORT = String(macPort)
  worker = await mountIt({ remoteLink: link(pcPort), deviceName: 'Mac' })
  Object.assign(process.env, { QUESTION_INBOX_DIR: pcDir, QUESTION_INBOX_ORCA: join(root, 'orca.mjs'), QUESTION_INBOX_WEB_PORT: String(pcPort) })
  const pc = await mountIt({ remoteLink: link(macPort), deviceName: 'PC' })
  Object.assign(process.env, { QUESTION_INBOX_DIR: mac.dir, QUESTION_INBOX_ORCA: mac.cli })
  return {
    pc,
    pcInbox: () => pc.request('inbox.get') as Promise<Inbox>,
    pcWrite: (c: Card) => writeFileSync(join(pcDir, `${c.id}.qcard.json`), JSON.stringify(c)),
    pcStored: (id: string) => JSON.parse(readFileSync(join(pcDir, `${id}.qcard.json`), 'utf8')) as Card,
    pcSent: () => (existsSync(pcLog) ? readFileSync(pcLog, 'utf8').trim().split('\n') : [])
  }
}
const rows = (now: Inbox) => now.open.map((c) => `${c.device} ${c.id} ${c.summary}`)

test('two linked devices list each other\'s cards by device, without handing them back', async () => {
  const { pcInbox, pcWrite } = await pair()
  write(card('1'))
  pcWrite(card('1', { summary: 'PC question', createdAt: 5000 }))
  await until('the Mac sees the PC card', async () => (await inbox()).open.length === 2)
  const here = await inbox()
  assert.deepEqual(rows(here), ['Mac 1 Summary 1', 'PC 0~1 PC question'])
  assert.deepEqual(here.devices, ['Mac', 'PC'])
  assert.deepEqual(here.unreachable, [])
  assert.match(here.open[1].peer ?? '', /^http:\/\/127\.0\.0\.1:\d+\/s{32}\/$/, 'its Details and media come from the PC')
  assert.equal(here.open[1].localId, '1')
  await until('the PC sees the Mac card', async () => (await pcInbox()).open.length === 2)
  // Several polls later there are still two: each device asks the other for its own cards only.
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(rows(await pcInbox()), ['Mac 0~1 Summary 1', 'PC 1 PC question'])
  assert.deepEqual(rows(await inbox()), ['Mac 1 Summary 1', 'PC 0~1 PC question'])
})

test('an answer is typed into the terminal on the device where the card lives', async () => {
  const { pc, pcWrite, pcSent, pcStored, pcInbox } = await pair()
  write(card('1'))
  pcWrite(card('1', { summary: 'PC question' }))
  await until('the Mac sees the PC card', async () => (await inbox()).open.length === 2)
  await assert.rejects(worker.request('card.send', { id: '0~1', choices: [null, null], note: '' }), /Pick an answer/)
  assert.deepEqual(await worker.request('card.send', { id: '0~1', choices: [1, 0], note: 'from the Mac' }), { state: 'answered' })
  assert.deepEqual(pcSent(), [`terminal send --terminal ${TERM} --text Answer to card 1: Q1 = b (Wait). Q2 = a (Yes). Note: from the Mac --enter --json`])
  assert.deepEqual(sent(), [], 'nothing is typed on the Mac')
  assert.equal(pcStored('1').state, 'answered')
  assert.equal(stored('1').state, 'open', 'the Mac card with the same number is untouched')
  assert.deepEqual(rows(await inbox()), ['Mac 1 Summary 1'], 'the list is fresh right after the answer')
  // And the other way: the PC answers the Mac's card.
  await until('the PC sees the Mac card', async () => (await pcInbox()).open.length === 1)
  await pc.request('card.send', { id: '0~1', choices: [0, 1], note: '' })
  assert.deepEqual(sent(), [`terminal send --terminal ${TERM} --text Answer to card 1: Q1 = a (Merge now). Q2 = b (No). --enter --json`])
  assert.equal(pcSent().length, 1)
})

test('opening or dismissing a card of another device happens on that device; its file tab does not open here', async () => {
  const { pcWrite, pcStored } = await pair()
  pcWrite(card('1'))
  pcWrite(card('2', { seenIdle: true, resumed: true }))
  await until('the Mac sees the PC cards', async () => (await inbox()).open.length === 2)
  assert.equal((await inbox()).open[0].unread, true)
  await worker.request('card.seen', { id: '0~1' })
  assert.ok(pcStored('1').seenAt)
  assert.equal((await inbox()).open[0].unread, false)
  await worker.request('card.dismiss', { id: '0~2' })
  assert.equal(pcStored('2').state, 'closed')
  await assert.rejects(worker.request('card.open', { id: '0~1' }), /lives on another device/)
})

test('a card that is new on another device is announced once; one already open when linking is not', async () => {
  const { pcWrite } = await pair()
  pcWrite(card('1'))
  await until('the Mac sees the PC card', async () => (await inbox()).open.length === 1)
  assert.deepEqual(worker.host.callsOf('notifications.show'), [])
  pcWrite(card('2'))
  await until('the Mac sees the second PC card', async () => (await inbox()).open.length === 2)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.deepEqual(worker.host.callsOf('notifications.show'), [{ title: 'Question from PC: game / fix-login', body: 'Summary 2' }])
})

test('a device that cannot be reached, or refuses its link, is named and this device\'s cards stay', async () => {
  process.env.QUESTION_INBOX_POLL_MS = '40'
  worker = await mountIt({ remoteLink: 'http://127.0.0.1:9/secret/' })
  write(card('1'))
  await until('the reason is shown', async () => (await inbox()).unreachable.length === 1)
  const away = await inbox()
  assert.match(away.unreachable[0], /Cannot reach the other device/)
  assert.deepEqual(rows(away), ['Mac 1 Summary 1'])
  assert.deepEqual(away.devices, ['Mac'])
  await worker.deactivate()
  const { server: peer, link: wrong } = await stub((_req, res) => void res.writeHead(404).end('{}'))
  try {
    worker = await mountIt({ remoteLink: wrong })
    await until('the reason is shown', async () => (await inbox()).unreachable.length === 1)
    assert.match((await inbox()).unreachable[0], /refused its link/)
  } finally {
    peer.close()
  }
})

test('a device that misses one or two checks keeps its cards; after three it is away', async () => {
  let up = true
  let missed = 0
  const theirs: Inbox = { open: [{ ...card('7'), where: 'game / x', agent: 'Lead', project: 'game', device: 'PC', unread: true, overdue: false }], history: [], dialogs: [], waiting: [], devices: ['PC'], unreachable: [] }
  const { server: peer, link: theirLink } = await stub((req, res) => {
    if (up) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(theirs))
    missed++
    req.socket.destroy()
  })
  try {
    process.env.QUESTION_INBOX_POLL_MS = '250'
    worker = await mountIt({ remoteLink: theirLink })
    await until('the PC card is listed', async () => (await inbox()).open.length === 1)
    up = false
    await until('one check missed', () => missed >= 1)
    const once = await inbox()
    assert.deepEqual(rows(once), ['PC 0~7 Summary 7'], 'one miss is not a device gone')
    assert.deepEqual(once.unreachable, [])
    await until('three checks missed', async () => (await inbox()).unreachable.length === 1)
    assert.equal(missed, 3)
    assert.deepEqual(rows(await inbox()), [])
  } finally {
    peer.close()
  }
})

test('a list opens at once even when another device does not answer', async () => {
  const { server: peer, link: silent } = await stub(() => {})   // accepts, never answers
  try {
    worker = await mountIt({ remoteLink: silent })
    write(card('1'))
    const before = realNow()
    assert.deepEqual(rows(await inbox()), ['Mac 1 Summary 1'])
    assert.ok(realNow() - before < 1000, `took ${realNow() - before} ms`)
  } finally {
    peer.closeAllConnections()
    peer.close()
  }
})

// Where the CLI cannot be used (Windows) the answer goes through the host, which only types into the worktree in view.
test('without the CLI the answer is typed through Orca, showing the terminal\'s workspace when Orca asks for it', async () => {
  process.env.QUESTION_INBOX_ORCA = ''
  let inView = false
  const typed: unknown[] = []
  worker = await mountIt({}, {
    'workspace.open': () => ((inView = true), { opened: true }),
    'terminal.sendText': (params: unknown) => {
      if (!inView) throw hostError('not_permitted', 'terminal is outside the active worktree')
      typed.push(params)
      return { accepted: true }
    }
  })
  write(card('1'))
  await inbox()
  assert.deepEqual(await worker.request('card.send', { id: '1', choices: [0, 0], note: '' }), { state: 'answered' })
  assert.deepEqual(typed, [{ terminalId: TERM, text: 'Answer to card 1: Q1 = a (Merge now). Q2 = a (Yes).', enter: true }])
  assert.deepEqual(worker.host.callsOf('workspace.open'), [{ workspaceId: WORKSPACE.id }])
  assert.deepEqual(sent(), [])
})

test('without the CLI a refused answer leaves the question open and says so', async () => {
  process.env.QUESTION_INBOX_ORCA = ''
  worker = await mountIt({}, { 'terminal.sendText': () => { throw hostError('not_permitted', 'terminal is outside the active worktree') } })
  write(card('1'))
  await inbox()
  assert.deepEqual(await worker.request('card.send', { id: '1', choices: [0, 0], note: '' }), { state: 'open' })
  assert.equal(stored('1').state, 'open')
  assert.equal(stored('1').answer, undefined)
  assert.deepEqual(worker.host.callsOf('notifications.show').at(-1), { title: 'Answer to card 1 was not delivered', body: 'The card is open again: answer it once more.' })
})

test('with the web page off (no Tailscale) the inbox still holds only JSON values', async () => {
  process.env.QUESTION_INBOX_WEB_HOST = ''
  await start()
  write(card('1'))
  const now = await inbox()
  assert.equal(now.open.length, 1)
  assert.equal('remoteUrl' in now, false)
  assert.deepEqual(JSON.parse(JSON.stringify(now)), now)
})

/**
 * A stand-in install: a CLI that knows the paired Orcas, of which only `env-mac` has the terminal, and
 * the runtime client beside it, which records what this Orca is asked to show.
 */
function pairedCli(environments: string[], navigated = true): void {
  const root = join(dir, '..')
  const client = join(root, 'app.asar.unpacked', 'out', 'cli', 'runtime')
  mkdirSync(client, { recursive: true })
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(join(client, 'client.js'), `const { appendFileSync } = require('node:fs')
exports.RuntimeClient = class { async call(method, p) {
  appendFileSync(${JSON.stringify(sentLog)}, [method, p.executionHostId, p.worktreeId, p.tabId, p.leafId].join(' ') + '\\n')
  return { result: { reveal: { navigated: ${navigated} } } }
} }
`)
  const path = join(root, 'bin', 'orca.mjs')
  writeFileSync(path, `${recorder(sentLog)}const a = process.argv.slice(2)
if (a[0] === 'environment') console.log(JSON.stringify({ result: { environments: ${JSON.stringify(environments.map((id) => ({ id })))} } }))
else if (a[a.indexOf('--environment') + 1] !== 'env-mac') process.exit(1)
else console.log(JSON.stringify({ result: { terminal: { worktreeId: 'repo::/w', tabId: 'tab', leafId: 'leaf' } } }))
`)
  process.env.QUESTION_INBOX_ORCA = path
}
const there = () => worker.request('terminal.focus', { terminalId: 'term-there', elsewhere: true })

test('Go on a terminal of another device finds the paired Orca that has it and shows it in this window', async () => {
  pairedCli(['env-other', 'env-mac'])
  await start()
  assert.deepEqual(await there(), { ok: true })
  assert.equal(sent()[0], 'environment list --json')
  assert.equal(sent().at(-1), 'terminal.reveal runtime:env-mac repo::/w tab leaf')
  assert.deepEqual(await there(), { ok: true })
  assert.deepEqual(
    sent().filter((line) => line.startsWith('environment') || line.includes('env-mac --terminal')),
    ['environment list --json', 'terminal show --environment env-mac --terminal term-there --json', 'terminal show --environment env-mac --terminal term-there --json'],
    'the second click does not read the list of paired Orcas again'
  )
  assert.deepEqual(worker.host.callsOf('terminal.focus'), [], 'this Orca is not asked for a terminal it does not have')
})

test('Go on a terminal of another device says so when this Orca cannot show it', async () => {
  pairedCli(['env-mac'], false)
  await start()
  await assert.rejects(there(), /could not show it/)
})

test('Go on a terminal of another device says so when no paired Orca has it', async () => {
  pairedCli(['env-other'])
  await start()
  await assert.rejects(worker.request('terminal.focus', { terminalId: 'term-there', elsewhere: true }), /Pair this Orca/)
  assert.deepEqual(worker.host.callsOf('notifications.show').at(-1), { title: 'Cannot show that terminal', body: 'It is on another device. Pair this Orca with that device to jump to its terminals from here.' })
})

test('a stopped agent leaves the waiting list once its terminal has been closed for a while', async () => {
  await start({ terminals: [TERM, 'term_2'] })
  await status('done')
  await status('done', 'term_2')
  let now = realNow()
  Date.now = () => now
  assert.equal((await inbox()).waiting.length, 2)
  worker.host.respond('terminal.list', { terminals: [{ id: TERM, title: 'Lead' }], truncated: false })
  assert.equal((await inbox()).waiting.length, 2, 'one absence proves nothing: Orca may be restarting')
  now += 16_000
  assert.deepEqual((await inbox()).waiting.map((w) => w.terminalId), [TERM])
})

test('a question about a card is typed to its agent, and the explanation it files shows on the card', async () => {
  await start()
  write(card('1', { replyWith: 'node "/skill/ask-owner.mjs" --reply 1' }))
  await status('done')
  assert.deepEqual(await worker.request('card.ask', { id: '1', text: 'What does\n"merge" change for players?' }), { ok: true })
  const [line] = sent()
  assert.match(line, /^terminal send --terminal term_1 --text Question about card 1 \(this is not the answer\): What does "merge" change for players\? /)
  assert.match(line, /file it with node "\/skill\/ask-owner\.mjs" --reply 1 <file>, then end your turn/)
  assert.equal(stored('1').state, 'open')
  await assert.rejects(worker.request('card.ask', { id: '1', text: 'And?' }), /has not explained/)

  // The agent works to explain, then stops: that is not "maybe answered".
  await status('working')
  writeFileSync(join(dir, '1.1700000000000.reply.json'), JSON.stringify({ text: 'Players see the fix today.\nNothing else changes.', at: 5 }))
  await status('done')
  const [row] = (await inbox()).open
  assert.deepEqual(row.asks?.map((a) => [a.text, a.reply, a.repliedAt]), [['What does\n"merge" change for players?', 'Players see the fix today.\nNothing else changes.', 5]])
  assert.ok(!row.resumed)
  assert.ok(!existsSync(join(dir, '1.1700000000000.reply.json')), 'the explanation now lives on the card')
  assert.deepEqual(worker.host.callsOf('notifications.show').at(-1), { title: 'Explanation from game / fix-login', body: 'Players see the fix today.\nNothing else changes.' })
  assert.deepEqual(await worker.request('card.ask', { id: '1', text: '' }), { ok: true }, 'explained: you may ask again')
  assert.match(sent().at(-1)!, /Explain this card and each of its options in simpler words\./)
})

test('a busy agent gets the question about its card when it stops', async () => {
  await start()
  write(card('1'))
  await status('working')
  await worker.request('card.ask', { id: '1', text: 'Why b?' })
  assert.deepEqual(sent(), [])
  assert.equal((await inbox()).open[0].asks?.[0].deliveredAt, undefined)
  await status('done')
  assert.match(sent()[0], /Question about card 1 .*Why b\? .*the ask-owner script with: --reply 1 <file>/)
  assert.ok((await inbox()).open[0].asks?.[0].deliveredAt)
})

test('a question that cannot be typed is not kept on the card', async () => {
  fakeCli(false)
  await start()
  write(card('1'))
  await status('done')
  await assert.rejects(worker.request('card.ask', { id: '1', text: 'Why?' }), /could not be typed/)
  assert.deepEqual(stored('1').asks, [])
  assert.equal(stored('1').state, 'open')
})
