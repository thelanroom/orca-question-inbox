// The sidebar list with many cards: it must draw them all, in order, and stay within Orca's limits.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { CardRow, Inbox } from './protocol'

function row(n: number, questions = 2, options = 4): CardRow {
  return {
    id: String(n), state: 'open', createdAt: n, terminalId: `term_${n}`, workspaceId: 'w', cwd: '/repo', where: 'game / fix', agent: `Agent ${n}`,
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

test('a row says when its card is sent or flagged', async () => {
  const inbox = inboxOf(3)
  inbox.open[1] = { ...inbox.open[1], state: 'sent', answer: { choices: [0, 0], note: '', sentAt: 1 } }
  inbox.open[2] = { ...inbox.open[2], resumed: true }
  const drawn = await show(inbox)
  const rows = drawn.findAll({ type: 'Collapsible' }).map((r) => String(r.props.description))
  assert.match(rows[0], /^game \/ fix · Agent 1 · 2 questions$/)
  assert.match(rows[1], /sent, waiting to deliver$/)
  assert.match(rows[2], /agent has worked since asking$/)
})

// Closed rows are cheap, so the list stays far inside Orca's 512 KiB drawing limit.
test('1000 open cards of the largest shape (4 questions, 4 options) still draw', async () => {
  const drawn = await show(inboxOf(1000, 4))
  assert.deepEqual(drawn.errors, [])
  assert.equal(drawn.findAll({ type: 'Collapsible' }).length, 1000)
})
