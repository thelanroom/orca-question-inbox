#!/usr/bin/env node
// Files a question card for the owner. Usage: ask-owner.mjs <card.json>   (or JSON on stdin)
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

export function main() {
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
  const numbers = readdirSync(DIR).map((f) => Number.parseInt(f, 10)).filter(Number.isFinite)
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
    media: input.media ?? []
  }
  writeFileSync(join(DIR, `${id}.qcard.json`), `${JSON.stringify(card, null, 2)}\n`, { flag: 'wx' })
  console.log(
    `Card ${id} filed. End your turn now without asking again. ` +
      `The owner's answer arrives as a message starting "Answer to card ${id}:".`
  )
}

// pathToFileURL, not string joining: on Windows the script path is C:\\..., not a URL path.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
