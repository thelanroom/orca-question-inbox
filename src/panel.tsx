// The sidebar list: open cards with their answers, dialog questions, stopped agents, history.
import {
  atom, Badge, Button, Callout, Card, Code, Collapsible, EmptyState, plugin, RadioGroup, read, RelativeTime,
  Row, set, shell, Stack, Tab, Tabs, Text, Textarea, update, type PanelContext
} from 'orca'
import type { CardRow, Inbox } from './protocol'

type Draft = { choices: (number | null)[]; note: string }

const inbox = atom<Inbox | null>(null)
const drafts = atom<Record<string, Draft>>({})
const errors = atom<Record<string, string>>({})
/** Why the inbox could not be loaded, such as an unreachable remote computer. */
const failure = atom('')
/** The one open card: null until you pick (a lone card then opens itself); '' once you close all. */
const expanded = atom<string | null>(null)

const LETTERS = 'abcd'
const draftOf = (card: CardRow): Draft => read(drafts)[card.id] ?? { choices: card.questions.map(() => null), note: '' }
const edit = (card: CardRow, change: (d: Draft) => Draft) =>
  update(drafts, (all) => ({ ...all, [card.id]: change(all[card.id] ?? { choices: card.questions.map(() => null), note: '' }) }))

async function send(card: CardRow): Promise<void> {
  const draft = draftOf(card)
  try {
    await plugin.request('card.send', { id: card.id, choices: draft.choices, note: draft.note })
    update(errors, ({ [card.id]: _, ...rest }) => rest)
  } catch (e) {
    update(errors, (all) => ({ ...all, [card.id]: e instanceof Error ? e.message : String(e) }))
  }
}

const focus = (terminalId: string) => void plugin.request('terminal.focus', { terminalId })
/** Here the card opens in a tab; from another computer, on the web page, where its media can play. */
const details = (id: string) => {
  const now = read(inbox)
  if (now?.remote && now.remoteUrl) void shell.openExternal(`${now.remoteUrl}#card-${id}`)
  else void plugin.request('card.open', { id })
}
const load = () =>
  plugin.request('inbox.get').then(
    (now) => {
      set(inbox, now)
      set(failure, '')
    },
    (e) => set(failure, e instanceof Error ? e.message : String(e))
  )

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('inbox.changed', (now) => set(inbox, now)))
  void load()
}

function Who({ row, at }: { row: { where: string; agent: string }; at: number }) {
  return (
    <Text muted size="xs">
      {row.where} · {row.agent} · <RelativeTime at={at} />
    </Text>
  )
}

/** A row per card so many fit on a screen; only the open one draws its questions. */
function OpenCard({ card, open }: { card: CardRow; open: boolean }) {
  const sent = card.state === 'sent'
  const count = card.questions.length
  const state = sent ? ' · sent, waiting to deliver' : card.resumed ? ' · agent has worked since asking' : ''
  return (
    <Collapsible
      title={card.summary}
      description={`${card.where} · ${card.agent} · ${count} question${count > 1 ? 's' : ''}${state}`}
      open={open}
      onChange={(now) => set(expanded, now ? card.id : '')}
    >
      {open ? <OpenCardBody card={card} /> : null}
    </Collapsible>
  )
}

function OpenCardBody({ card }: { card: CardRow }) {
  const draft = draftOf(card)
  const sent = card.state === 'sent'
  const error = read(errors)[card.id]
  return (
    <Card>
      <Stack gap="sm">
        <Who row={card} at={card.createdAt} />
        {card.questions.map((q, i) => (
          <RadioGroup
            label={card.questions.length > 1 ? `Q${i + 1}. ${q.question}` : q.question}
            disabled={sent}
            value={String((sent ? card.answer?.choices[i] : draft.choices[i]) ?? '')}
            options={q.options.map((o, j) => ({
              value: String(j),
              label: `${LETTERS[j]}. ${o.label}${j + 1 === q.recommended ? ' (recommended)' : ''}`,
              description: j + 1 === q.recommended ? `${o.effect} Why: ${q.why}` : o.effect
            }))}
            onChange={(value) => edit(card, (d) => ({ ...d, choices: d.choices.map((c, k) => (k === i ? Number(value) : c)) }))}
          />
        ))}
        {sent ? (
          <Badge tone="warning">Sent, waiting to deliver: the agent is busy</Badge>
        ) : (
          <Textarea label="Note" labelHidden rows={2} placeholder="A note, or a different answer" value={draft.note}
            onChange={(note) => edit(card, (d) => ({ ...d, note }))} />
        )}
        {card.resumed && !sent ? <Callout tone="warning">The agent has worked since asking. If you already answered in its terminal, dismiss this card.</Callout> : null}
        {error ? <Callout tone="danger">{error}</Callout> : null}
        <Row gap="xs" wrap>
          {sent ? null : <Button onPress={() => send(card)}>Send</Button>}
          <Button variant="outline" icon="file-text" onPress={() => details(card.id)}>Details</Button>
          {read(inbox)?.remote ? null : <Button variant="ghost" icon="terminal" onPress={() => focus(card.terminalId)}>Go to terminal</Button>}
          {card.resumed && !sent ? <Button variant="ghost" icon="close" onPress={() => void plugin.request('card.dismiss', { id: card.id })}>Dismiss</Button> : null}
        </Row>
      </Stack>
    </Card>
  )
}

function History({ cards }: { cards: CardRow[] }) {
  if (!cards.length) return <EmptyState title="No answered questions yet" icon="check" />
  return (
    <Stack gap="sm">
      {cards.map((card) => (
        <Card>
          <Stack gap="xs">
            <Who row={card} at={card.closedAt ?? card.answer?.sentAt ?? card.createdAt} />
            <Text>{card.summary}</Text>
            {card.state === 'closed' ? <Text muted size="sm">{card.closedReason}</Text> : null}
            {card.answer
              ? card.questions.map((q, i) => {
                  const choice = card.answer!.choices[i]
                  return <Text size="sm">{choice == null ? 'See note' : `${LETTERS[choice]}. ${q.options[choice].label}`}</Text>
                })
              : null}
            {card.answer?.note ? <Text size="sm">Note: {card.answer.note}</Text> : null}
            <Row>
              <Button variant="ghost" size="sm" icon="file-text" onPress={() => details(card.id)}>Details</Button>
            </Row>
          </Stack>
        </Card>
      ))}
    </Stack>
  )
}

export default function Panel() {
  const now = read(inbox)
  const failed = read(failure)
  if (failed) {
    return (
      <Stack gap="sm">
        <Callout tone="danger">{failed}</Callout>
        <Row>
          <Button variant="outline" icon="refresh" onPress={load}>Try again</Button>
        </Row>
      </Stack>
    )
  }
  if (!now) return <Text muted>Loading</Text>
  const nothing = !now.open.length && !now.dialogs.length
  const picked = read(expanded)
  // Several cards start closed so the whole list fits on a screen; a lone card opens itself.
  const openId = now.open.some((c) => c.id === picked) ? picked : picked === null && now.open.length === 1 ? now.open[0].id : ''
  return (
    <Tabs label="Questions" defaultValue="open">
      <Tab value="open" label={`Open (${now.open.length + now.dialogs.length})`}>
        <Stack gap="md">
          {nothing ? <EmptyState title="No questions waiting" icon="check" /> : null}
          {now.open.map((card) => <OpenCard card={card} open={card.id === openId} />)}
          {now.dialogs.map((row) => (
            <Card>
              <Stack gap="xs">
                <Who row={row} at={row.since} />
                {row.questions.map((q) => (
                  <Stack gap="xs">
                    <Text weight="medium">{q.question}</Text>
                    <Text muted size="sm">{q.options.join(' / ')}</Text>
                  </Stack>
                ))}
                <Text muted size="xs">Asked in the terminal's own dialog: answer it there.</Text>
                {now.remote ? null : (
                  <Row>
                    <Button variant="outline" icon="terminal" onPress={() => focus(row.terminalId)}>Go to terminal</Button>
                  </Row>
                )}
              </Stack>
            </Card>
          ))}
          {now.waiting.length ? (
            <Collapsible title={`Stopped, no question filed (${now.waiting.length})`} defaultOpen={nothing}>
              <Stack gap="xs">
                {now.waiting.map((row) => (
                  <Row justify="between" align="center">
                    <Text muted size="sm" truncate>
                      {row.needsYou ? 'Needs you' : 'Stopped'} · {row.where} · {row.agent} · <RelativeTime at={row.since} />
                    </Text>
                    {now.remote ? null : <Button variant="ghost" size="sm" icon="terminal" onPress={() => focus(row.terminalId)}>Go</Button>}
                  </Row>
                ))}
              </Stack>
            </Collapsible>
          ) : null}
        </Stack>
      </Tab>
      <Tab value="history" label="History">
        <History cards={now.history} />
      </Tab>
      <Tab value="remote" label="Remote">
        {now.remote ? (
          <Text size="sm">These cards come from another computer, through the remote link in this plugin's settings. Details open on its web page.</Text>
        ) : now.remoteUrl ? (
          <Stack gap="sm">
            <Text size="sm">Open this link in a browser on another computer on your Tailscale network. Anyone with the link can read cards and answer them: do not share it.</Text>
            <Code block>{now.remoteUrl}</Code>
          </Stack>
        ) : (
          <EmptyState title="The web page is off" description="Start Tailscale on this Mac, then restart the plugin." icon="globe" />
        )}
      </Tab>
    </Tabs>
  )
}
