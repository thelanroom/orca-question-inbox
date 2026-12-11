// The card lifecycle over the real worker: real card files in a temporary folder, a stand-in Orca
// host, and a stand-in `orca` CLI that records what would be typed into the terminal.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, mockHost, mountWorker, test } from 'orca/testing'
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

/** A stand-in for the `orca` CLI: records its arguments, or fails when `ok` is false. */
function fakeCli(ok: boolean): void {
  const path = join(dir, '..', `orca-${ok ? 'ok' : 'fail'}.sh`)
  writeFileSync(path, ok ? `#!/bin/sh\necho "$@" >> "${sentLog}"\n` : '#!/bin/sh\nexit 1\n')
  chmodSync(path, 0o755)
  process.env.QUESTION_INBOX_ORCA = path
}

async function start(options: { terminals?: string[]; agents?: unknown[] } = {}): Promise<void> {
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'notifications:show', 'settings:own'],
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
  assert.equal(stored_secret_mode(), 0o600)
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

// Remote mode: a second worker, as on the PC, that shows the first one's cards through its web page.
async function second(remoteLink: string) {
  const host = mockHost({ capabilities: ['notifications:show', 'settings:own'], settings: { remoteLink } })
  return mountWorker(main, { host, events: ['agent.status.changed'], hooks: ['agent.tool.before', 'agent.tool.after'] })
}

test('a second computer lists the first one\'s cards and its answer is typed into the terminal there', async () => {
  await start()
  write(card('1'))
  const far = await second(await web())
  const listed = (await far.request('inbox.get')) as Inbox
  assert.equal(listed.remote, true)
  assert.deepEqual(listed.open.map((c) => [c.id, c.where]), [['1', 'game / fix-login']])
  assert.deepEqual(far.host.callsOf('notifications.show'), [], 'a card already open when connecting is not news')
  write(card('2'))
  await far.request('inbox.get')
  assert.deepEqual(far.host.callsOf('notifications.show'), [{ title: 'Question from game / fix-login', body: 'Summary 2' }])
  await assert.rejects(far.request('card.send', { id: '1', choices: [null, null], note: '' }), /Pick an answer/)
  assert.deepEqual(await far.request('card.send', { id: '1', choices: [0, 1], note: 'from the PC panel' }), { state: 'answered' })
  assert.deepEqual(sent(), [`terminal send --terminal ${TERM} --text Answer to card 1: Q1 = a (Merge now). Q2 = b (No). Note: from the PC panel --enter --json`])
  assert.deepEqual(((await far.request('inbox.get')) as Inbox).open.map((c) => c.id), ['2'])
  assert.equal(((await far.request('inbox.get')) as Inbox).open[0].unread, true)
  await far.request('card.seen', { id: '2' })
  assert.ok(stored('2').seenAt, 'opened on the second computer, no longer new on the first')
  await assert.rejects(far.request('card.open', { id: '2' }), /Not available from this computer/)
})

test('a second computer says why when the link is wrong or the first computer is away', async () => {
  await start()
  const url = await web()
  const wrong = await second(url.replace(/\/[\w-]{32}\/$/, '/not-the-secret/'))
  await assert.rejects(wrong.request('inbox.get'), /refused the remote link/)
  const away = await second('http://127.0.0.1:9/secret')
  await assert.rejects(away.request('inbox.get'), /Cannot reach the other computer/)
})
