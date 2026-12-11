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

test('ten open cards are all drawn, each with its own Send button', async () => {
  const drawn = await show(inboxOf(10))
  assert.deepEqual(drawn.errors, [])
  assert.equal(drawn.findAll({ type: 'Button', text: 'Send' }).length, 10)
  assert.ok(drawn.find({ text: 'Summary of card 1' }))
  assert.ok(drawn.find({ text: 'Summary of card 10' }))
  drawn.unmount()
})

// Orca refuses a drawing over 512 KiB, which this shape reaches near 190 open cards.
for (const count of [50, 100]) {
  test(`${count} open cards of the largest shape (4 questions, 4 options) still draw`, async () => {
    const drawn = await show(inboxOf(count, 4))
    assert.deepEqual(drawn.errors, [])
    assert.equal(drawn.findAll({ type: 'Button', text: 'Send' }).length, count)
    drawn.unmount()
  })
}
