#!/usr/bin/env node
// Files a question card for the owner. Usage: ask-owner.mjs <card.json>   (or JSON on stdin)
// Explains a card the owner asked about:      ask-owner.mjs --reply <card id> <text file>   (or text on stdin)
// Input: { summary, detail, questions: [{ question, options: [{ label, effect }], recommended, why }], media?: [] }
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DIR = process.env.QUESTION_INBOX_DIR ?? join(homedir(), '.orca-question-inbox', 'cards')
const MEDIA = /\.(png|jpe?g|webp|gif|mp4|mov|webm)$/i
const MAX_SUMMARY = 200

const text = (v) => typeof v === 'string' && v.trim().length > 0

export function validate(card) {
  const errors = []
  if (!text(card.summary)) errors.push('summary: required, plain words, what you need decided')
  else if (card.summary.length > MAX_SUMMARY || card.summary.split('\n').length > 2)
    errors.push(`summary: at most ${MAX_SUMMARY} characters and two lines; move the rest to detail`)
  if (!text(card.detail)) errors.push('detail: required, everything the owner needs to decide, in plain words')
  if (!Array.isArray(card.questions) || card.questions.length < 1 || card.questions.length > 4)
    errors.push('questions: 1 to 4')
  else
    card.questions.forEach((q, i) => {
      const at = `questions[${i}]`
      if (!text(q.question)) errors.push(`${at}.question: required`)
      if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) {
        errors.push(`${at}.options: 2 to 4`)
        return
      }
      q.options.forEach((o, j) => {
        if (!text(o.label)) errors.push(`${at}.options[${j}].label: required`)
        if (!text(o.effect)) errors.push(`${at}.options[${j}].effect: required, what happens if chosen`)
      })
      if (!Number.isInteger(q.recommended) || q.recommended < 1 || q.recommended > q.options.length)
        errors.push(`${at}.recommended: the number of the option you recommend, from 1`)
      if (!text(q.why)) errors.push(`${at}.why: required, one line on why you recommend it`)
    })
  for (const path of card.media ?? []) {
    if (!isAbsolute(path) || !MEDIA.test(path)) errors.push(`media: ${path} must be an absolute path to a picture or video`)
    else if (!existsSync(path)) errors.push(`media: ${path} does not exist`)
  }
  return errors
}

/** The owner asked about a card: the explanation goes beside it as its own file, which the inbox adds to the card. */
function reply(id, file) {
  let said
  try {
    said = readFileSync(file ?? 0, 'utf8').trim()
  } catch (e) {
    console.error(`Could not read the explanation: ${e.message}`)
    process.exit(2)
  }
  if (!/^\d+$/.test(id ?? '') || !existsSync(join(DIR, `${id}.qcard.json`))) {
    console.error(`No card ${id}: give the number from the owner's question.`)
    process.exit(1)
  }
  if (!said || said.length > 4000) {
    console.error('Explanation refused: plain words, at most 4000 characters.')
    process.exit(1)
  }
  writeFileSync(join(DIR, `${id}.${Date.now()}.reply.json`), `${JSON.stringify({ text: said, at: Date.now() })}\n`, { flag: 'wx' })
  console.log(`Explanation filed on card ${id}. End your turn now: the card is still open, and the owner's answer arrives as a message starting "Answer to card ${id}:".`)
}

export function main() {
  if (process.argv[2] === '--reply') return reply(process.argv[3], process.argv[4])
  const terminalId = process.env.ORCA_TERMINAL_HANDLE
  const workspaceId = process.env.ORCA_WORKSPACE_ID
  if (!terminalId || !workspaceId) {
    console.error('Not in an Orca terminal (ORCA_TERMINAL_HANDLE is not set): ask the owner directly instead.')
    process.exit(2)
  }
  let input
  try {
    input = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'))
  } catch (e) {
    console.error(`Could not read the card JSON: ${e.message}`)
    process.exit(2)
  }
  const errors = validate(input)
  if (errors.length) {
    console.error(`Card refused:\n- ${errors.join('\n- ')}`)
    process.exit(1)
  }
  mkdirSync(DIR, { recursive: true })
  const numbers = readdirSync(DIR).filter((f) => f.endsWith('.qcard.json')).map((f) => Number.parseInt(f, 10)).filter(Number.isFinite)
  const id = String(Math.max(0, ...numbers) + 1)
  const card = {
    id,
    state: 'open',
    createdAt: Date.now(),
    terminalId,
    workspaceId,
    cwd: process.cwd(),
    summary: input.summary.trim(),
    detail: input.detail.trim(),
    questions: input.questions.map((q) => ({
      question: q.question.trim(),
      options: q.options.map((o) => ({ label: o.label.trim(), effect: o.effect.trim() })),
      recommended: q.recommended,
      why: q.why.trim()
    })),
    media: input.media ?? [],
    replyWith: `node "${process.argv[1].replace(/\\/g, "/")}" --reply ${id}`
  }
  writeFileSync(join(DIR, `${id}.qcard.json`), `${JSON.stringify(card, null, 2)}\n`, { flag: 'wx' })
  console.log(
    `Card ${id} filed. End your turn now without asking again. ` +
      `The owner's answer arrives as a message starting "Answer to card ${id}:".`
  )
}

// pathToFileURL, not string joining: on Windows the script path is C:\\..., not a URL path.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
