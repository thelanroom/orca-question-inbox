// The sidebar list with many cards: it must draw them all, in order, and stay within Orca's limits.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { CardRow, Inbox } from './protocol'

function row(n: number, questions = 2, options = 4): CardRow {
  return {
    id: String(n), state: 'open', createdAt: n, terminalId: `term_${n}`, workspaceId: 'w', cwd: '/repo', where: 'game / fix', agent: `Agent ${n}`,
    project: 'game', unread: false, overdue: false,
    summary: `Summary of card ${n}`, detail: 'Detail', media: [],
    questions: Array.from({ length: questions }, (_, q) => ({
      question: `Question ${q + 1} of card ${n}?`, recommended: 1, why: 'Because.',
      options: Array.from({ length: options }, (_, o) => ({ label: `Option ${o + 1}`, effect: 'What happens.' }))
    }))
  }
}
const inboxOf = (count: number, questions?: number): Inbox => ({
  open: Array.from({ length: count }, (_, i) => row(i + 1, questions)), history: [], dialogs: [], waiting: []
})
const show = (inbox: Inbox) => mount(panel, { host: mockHost({ requests: { 'inbox.get': inbox } }) })

test('ten open cards show as ten closed rows', async () => {
  const drawn = await show(inboxOf(10))
  assert.deepEqual(drawn.errors, [])
  assert.equal(drawn.findAll({ type: 'Collapsible' }).length, 10)
  assert.equal(drawn.findAll({ type: 'Button', text: 'Send' }).length, 0)
  assert.equal(drawn.find({ label: 'Q1. Question 1 of card 1?' }), null)
})

test('a lone card opens itself', async () => {
  const drawn = await show(inboxOf(1))
  assert.ok(drawn.find({ label: 'Q1. Question 1 of card 1?' }))
  assert.equal(drawn.findAll({ type: 'Button', text: 'Send' }).length, 1)
})

test('one card is open at a time, and closing it leaves all closed', async () => {
  const drawn = await show(inboxOf(10))
  await drawn.toggle(drawn.findAll({ type: 'Collapsible' })[0])
  assert.ok(drawn.find({ label: 'Q1. Question 1 of card 1?' }))
  await drawn.toggle(drawn.findAll({ type: 'Collapsible' })[6])
  assert.ok(drawn.find({ label: 'Q1. Question 1 of card 7?' }))
  assert.equal(drawn.find({ label: 'Q1. Question 1 of card 1?' }), null)
  assert.equal(drawn.findAll({ type: 'Button', text: 'Send' }).length, 1)
  await drawn.toggle(drawn.findAll({ type: 'Collapsible' })[6])
  assert.equal(drawn.findAll({ type: 'Button', text: 'Send' }).length, 0)
})

test('when the open card is answered, the rest stay closed', async () => {
  const drawn = await show(inboxOf(3))
  await drawn.toggle(drawn.findAll({ type: 'Collapsible' })[1])
  assert.ok(drawn.find({ label: 'Q1. Question 1 of card 2?' }))
  const left = inboxOf(3)
  left.open.splice(1, 1)
  await drawn.post('inbox.changed', left)
  assert.equal(drawn.findAll({ type: 'Collapsible' }).length, 2)
  assert.equal(drawn.findAll({ type: 'Button', text: 'Send' }).length, 0)
})

test('a row is tagged with its project and with what makes it stand out', async () => {
  const inbox = inboxOf(4)
  inbox.open[0] = { ...inbox.open[0], project: 'engine', unread: true }
  inbox.open[1] = { ...inbox.open[1], state: 'sent', answer: { choices: [0, 0], note: '', sentAt: 1 } }
  inbox.open[2] = { ...inbox.open[2], resumed: true, overdue: true }
  const drawn = await show(inbox)
  const tags = drawn.findAll({ type: 'Badge' }).map((b) => b.text)
  assert.deepEqual(tags, ['engine', 'New', 'game', 'Sent, not delivered', 'game', 'Waiting long', 'Maybe answered', 'game'])
})

test('opening a new card tells the worker it was seen, once it is new', async () => {
  const inbox = inboxOf(2)
  inbox.open[0] = { ...inbox.open[0], unread: true }
  const host = mockHost({ requests: { 'inbox.get': inbox, 'card.seen': { ok: true } } })
  const drawn = await mount(panel, { host })
  await drawn.toggle(drawn.findAll({ type: 'Collapsible' })[1])
  await drawn.toggle(drawn.findAll({ type: 'Collapsible' })[0])
  assert.deepEqual(host.callsOf('plugin.request').filter((c) => JSON.stringify(c).includes('card.seen')).length, 1)
})

function mixed(): Inbox {
  const inbox = inboxOf(6)
  inbox.open[0] = { ...inbox.open[0], project: 'engine', summary: 'Crash on old phones', unread: true }
  inbox.open[1] = { ...inbox.open[1], project: 'engine', overdue: true }
  inbox.open[2] = { ...inbox.open[2], unread: true, overdue: true }
  inbox.open[3] = { ...inbox.open[3], resumed: true }
  inbox.open[4] = { ...inbox.open[4], state: 'sent', answer: { choices: [0, 0], note: '', sentAt: 1 } }
  inbox.history = [{ ...row(9), state: 'answered', project: 'engine', summary: 'Old engine card' }, { ...row(10), state: 'answered' }]
  return inbox
}
const titles = (drawn: Awaited<ReturnType<typeof show>>) =>
  drawn.findAll({ type: 'Collapsible' }).map((r) => String(r.props.title))

test('the project filter shows one project, with counts in the picker', async () => {
  const drawn = await show(mixed())
  const project = drawn.find({ type: 'Select', label: 'Project' })!
  assert.deepEqual((project.props.options as { label: string }[]).map((o) => o.label), ['All projects', 'engine (2)', 'game (4)'])
  await drawn.select(project, 'engine')
  assert.deepEqual(titles(drawn), ['Crash on old phones', 'Summary of card 2'])
  assert.ok(drawn.find({ text: 'Showing 2 of 6 open cards' }))
  assert.match(String(drawn.find({ type: 'Tab', label: /^Open/ })?.props.label), /Open \(6\)/, 'the tab still counts every card')
})

test('the status filters pick new, waiting long, maybe answered and sent cards', async () => {
  const drawn = await show(mixed())
  const status = () => drawn.find({ type: 'Select', label: 'Status' })!
  assert.deepEqual((status().props.options as { label: string }[]).map((o) => o.label),
    ['Any status', 'New (2)', 'Waiting long (2)', 'Maybe answered (1)', 'Sent, not delivered (1)'])
  await drawn.select(status(), 'new')
  assert.deepEqual(titles(drawn), ['Crash on old phones', 'Summary of card 3'])
  await drawn.select(status(), 'overdue')
  assert.deepEqual(titles(drawn), ['Summary of card 2', 'Summary of card 3'])
  await drawn.select(status(), 'flagged')
  assert.deepEqual(titles(drawn), ['Summary of card 4'])
  await drawn.select(status(), 'sent')
  assert.deepEqual(titles(drawn), ['Summary of card 5'])
  await drawn.select(drawn.find({ type: 'Select', label: 'Project' })!, 'engine')
  assert.deepEqual(titles(drawn), [])
  assert.ok(drawn.find({ text: 'No cards match these filters' }))
})

test('search narrows by words in the summary, question or agent, and Clear brings everything back', async () => {
  const drawn = await show(mixed())
  await drawn.type({ type: 'Input', label: 'Search' }, 'OLD PHONES')
  assert.deepEqual(titles(drawn), ['Crash on old phones'])
  await drawn.type({ type: 'Input', label: 'Search' }, 'agent 6', { replace: true })
  assert.deepEqual(titles(drawn), ['Summary of card 6'])
  await drawn.press({ type: 'Button', text: 'Clear filters' })
  assert.equal(titles(drawn).length, 6)
  assert.equal(drawn.find({ text: /^Showing/ }), null)
})

test('the project filter and the search also narrow the history', async () => {
  const drawn = await show(mixed())
  await drawn.select({ type: 'Tabs', label: 'Questions' }, 'history')
  assert.ok(drawn.find({ text: 'Summary of card 10' }))
  await drawn.select(drawn.find({ type: 'Select', label: 'Project' })!, 'engine')
  assert.ok(drawn.find({ text: 'Old engine card' }))
  assert.equal(drawn.find({ text: 'Summary of card 10' }), null)
})

// Closed rows are cheap: Orca's limit of 5000 drawn nodes is reached near 900 open cards.
test('500 open cards of the largest shape (4 questions, 4 options) still draw', async () => {
  const drawn = await show(inboxOf(500, 4))
  assert.deepEqual(drawn.errors, [])
  assert.deepEqual(drawn.warnings, [])
  assert.equal(drawn.findAll({ type: 'Collapsible' }).length, 500)
})
