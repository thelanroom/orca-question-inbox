// The card command: what it refuses, and the file it writes.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { validate } from '../bin/ask-owner.mjs'

const CLI = join(import.meta.dirname, '..', 'bin', 'ask-owner.mjs')
const good = () => ({
  summary: 'Merge the fix now, or wait for the phone check?',
  detail: 'The fix is done and the tests pass.',
  questions: [{ question: 'Merge?', options: [{ label: 'Merge now', effect: 'Merges today.' }, { label: 'Wait', effect: 'Waits a day.' }], recommended: 1, why: 'Small change.' }],
  media: [] as string[]
})

function run(input: unknown, env: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'ask-owner-'))
  const cards = join(root, 'cards')
  writeFileSync(join(root, 'in.json'), JSON.stringify(input))
  const once = () => spawnSync(process.execPath, [CLI, join(root, 'in.json')],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', QUESTION_INBOX_DIR: cards, ...env } })
  return { once, cards, done: () => rmSync(root, { recursive: true, force: true }) }
}
const ORCA_ENV = { ORCA_TERMINAL_HANDLE: 'term_9', ORCA_WORKSPACE_ID: 'repo::/repo/x' }

test('a complete card passes', () => {
  assert.deepEqual(validate(good()), [])
})

test('a card is refused with every reason at once', () => {
  const errors = validate({
    summary: 'x'.repeat(201), detail: ' ',
    questions: [{ question: '', options: [{ label: 'Only one', effect: '' }], recommended: 1, why: 'w' }],
    media: ['relative.png', '/tmp/notes.txt', '/no/such/file.png']
  })
  assert.equal(errors.length, 7)
  assert.match(errors.join('\n'), /relative\.png must be an absolute path/)
  assert.match(errors.join('\n'), /notes\.txt must be an absolute path to a picture or video/)
  assert.match(errors.join('\n'), /summary: at most 200/)
  assert.match(errors.join('\n'), /detail: required/)
  assert.match(errors.join('\n'), /questions\[0\]\.question: required/)
  assert.match(errors.join('\n'), /questions\[0\]\.options: 2 to 4/)
  assert.match(errors.join('\n'), /does not exist/)
})

test('a summary of three lines, five options, a missing recommendation or why are refused', () => {
  const card = good()
  card.summary = 'one\ntwo\nthree'
  assert.match(validate(card).join(), /two lines/)
  const many = good()
  many.questions[0].options = Array.from({ length: 5 }, (_, i) => ({ label: `o${i}`, effect: 'e' }))
  assert.match(validate(many).join(), /options: 2 to 4/)
  const noPick = good()
  noPick.questions[0].recommended = 3
  assert.match(validate(noPick).join(), /recommended/)
  const noWhy = good()
  noWhy.questions[0].why = ''
  assert.match(validate(noWhy).join(), /why: required/)
  assert.match(validate({ ...good(), questions: [] }).join(), /questions: 1 to 4/)
})

test('the command writes numbered card files that carry the asking terminal', () => {
  const t = run(good(), ORCA_ENV)
  try {
    const first = t.once()
    assert.equal(first.status, 0)
    assert.match(first.stdout, /Card 1 filed\. End your turn now/)
    assert.match(t.once().stdout, /Card 2 filed/)
    const card = JSON.parse(readFileSync(join(t.cards, '2.qcard.json'), 'utf8'))
    assert.equal(card.state, 'open')
    assert.equal(card.terminalId, 'term_9')
    assert.equal(card.workspaceId, 'repo::/repo/x')
    assert.equal(card.questions[0].options[1].label, 'Wait')
  } finally {
    t.done()
  }
})

test('a refused card writes nothing and exits 1; outside Orca the command exits 2', () => {
  const bad = run({ ...good(), detail: '' }, ORCA_ENV)
  try {
    const result = bad.once()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Card refused:\n- detail: required/)
    assert.throws(() => readFileSync(join(bad.cards, '1.qcard.json')))
  } finally {
    bad.done()
  }
  const outside = run(good(), {})
  try {
    const result = outside.once()
    assert.equal(result.status, 2)
    assert.match(result.stderr, /Not in an Orca terminal/)
  } finally {
    outside.done()
  }
})

test('the skill folder files a card when it is run through a link to it', () => {
  const root = mkdtempSync(join(tmpdir(), 'ask-owner-link-'))
  try {
    const link = join(root, 'ask-owner')
    // A junction on Windows, which needs no extra rights; the type is ignored elsewhere.
    symlinkSync(join(import.meta.dirname, '..', 'skill', 'ask-owner'), link, 'junction')
    const result = spawnSync(process.execPath, [join(link, 'ask-owner.mjs')], {
      encoding: 'utf8', input: JSON.stringify(good()),
      env: { PATH: process.env.PATH ?? '', QUESTION_INBOX_DIR: join(root, 'cards'), ...ORCA_ENV }
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Card 1 filed/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--reply files an explanation beside the card it names, and refuses a card that is not there', () => {
  const t = run(good(), ORCA_ENV)
  try {
    assert.match(JSON.parse((t.once(), readFileSync(join(t.cards, '1.qcard.json'), 'utf8'))).replyWith, /^node ".*ask-owner\.mjs" --reply 1$/)
    const reply = (id: string, text: string) => spawnSync(process.execPath, [CLI, '--reply', id], { encoding: 'utf8', input: text, env: { PATH: process.env.PATH ?? '', QUESTION_INBOX_DIR: t.cards } })
    const filed = reply('1', 'Merging ships the fix today.\n')
    assert.equal(filed.status, 0, filed.stderr)
    assert.match(filed.stdout, /Explanation filed on card 1\. End your turn now/)
    const [name] = readdirSync(t.cards).filter((f) => f.endsWith('.reply.json'))
    assert.match(name, /^1\.\d+\.reply\.json$/)
    assert.equal(JSON.parse(readFileSync(join(t.cards, name), 'utf8')).text, 'Merging ships the fix today.')
    assert.equal(reply('7', 'x').status, 1)
    assert.equal(reply('1', '  ').status, 1)
    assert.match(t.once().stdout, /Card 2 filed/, 'an explanation file does not take a card number')
  } finally {
    t.done()
  }
})
