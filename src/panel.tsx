// The sidebar list: open cards with their answers, dialog questions, stopped agents, history.
import {
  atom, Badge, Button, Callout, Card, Code, Collapsible, EmptyState, Input, plugin, RadioGroup, read, RelativeTime,
  Row, Select, set, shell, Stack, Tab, Tabs, Text, Textarea, update, type PanelContext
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

/** Filters: ALL means no filter (a Select refuses an empty value). They narrow what is drawn, never what the tab title counts. */
const ALL = 'all'
const byProject = atom(ALL)
const byDevice = atom(ALL)
const byStatus = atom<typeof ALL | 'new' | 'overdue' | 'flagged' | 'sent'>(ALL)
const search = atom('')

const STATUS = {
  new: { label: 'New', test: (c: CardRow) => c.unread },
  overdue: { label: 'Waiting long', test: (c: CardRow) => c.overdue },
  flagged: { label: 'Maybe answered', test: (c: CardRow) => c.state === 'open' && !!c.resumed },
  sent: { label: 'Sent, not delivered', test: (c: CardRow) => c.state === 'sent' }
}
/** The project and device filters, which every kind of row follows. */
const inProject = (row: { project: string; device: string }) =>
  (read(byProject) === ALL || row.project === read(byProject)) && (read(byDevice) === ALL || row.device === read(byDevice))
const found = (...texts: string[]) => texts.join('\n').toLowerCase().includes(read(search).trim().toLowerCase())
const shows = (card: CardRow) =>
  inProject(card) && (read(byStatus) === ALL || STATUS[read(byStatus) as keyof typeof STATUS].test(card)) &&
  found(card.summary, card.agent, card.where, ...card.questions.map((q) => q.question))
const clear = () => {
  set(byProject, ALL)
  set(byDevice, ALL)
  set(byStatus, ALL)
  set(search, '')
}
/** Opening a card is what makes it no longer new. */
const expand = (card: CardRow | undefined, open: boolean) => {
  set(expanded, open && card ? card.id : '')
  if (open && card?.unread) void plugin.request('card.seen', { id: card.id })
}
const accept = (now: Inbox) => {
  set(inbox, now)
  // A lone card opens itself, so it is seen as soon as it is drawn.
  if (now.open.length === 1 && now.open[0].unread && read(expanded) === null) void plugin.request('card.seen', { id: now.open[0].id })
}

/** With one device a device tag on every row would only be noise. */
const several = () => (read(inbox)?.devices.length ?? 1) > 1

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

/** The note box holds the question; empty, the agent is asked to explain the whole card in simpler words. */
async function ask(card: CardRow): Promise<void> {
  try {
    await plugin.request('card.ask', { id: card.id, text: draftOf(card).note })
    edit(card, (d) => ({ ...d, note: '' }))
    update(errors, ({ [card.id]: _, ...rest }) => rest)
  } catch (e) {
    update(errors, (all) => ({ ...all, [card.id]: e instanceof Error ? e.message : String(e) }))
  }
}
const asking = (card: CardRow) => !!card.asks?.some((a) => a.reply === undefined)

/** A failure is said in a notification by the worker. */
const focus = (row: { terminalId: string; peer?: string }) => void plugin.request('terminal.focus', { terminalId: row.terminalId, elsewhere: !!row.peer }).catch(() => {})
/** A card of this device opens in a tab; one of another device on that device's page, where its media can play. */
const details = (card: CardRow) => {
  if (card.peer) void shell.openExternal(`${card.peer}#card-${card.localId}`)
  else void plugin.request('card.open', { id: card.id })
}
const load = () =>
  plugin.request('inbox.get').then(
    (now) => {
      accept(now)
      set(failure, '')
    },
    (e) => set(failure, e instanceof Error ? e.message : String(e))
  )

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('inbox.changed', accept))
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
  const count = card.questions.length
  return (
    <Stack gap="xs">
      <Row gap="xs" wrap>
        {several() ? <Badge tone="success">{card.device}</Badge> : null}
        <Badge>{card.project}</Badge>
        {card.unread ? <Badge tone="accent">New</Badge> : null}
        {card.overdue ? <Badge tone="danger">Waiting long</Badge> : null}
        {card.state === 'sent' ? <Badge tone="warning">Sent, not delivered</Badge> : card.resumed ? <Badge tone="warning">Maybe answered</Badge> : null}
        {asking(card) ? <Badge tone="warning">Asked the agent</Badge> : card.asks?.length ? <Badge tone="accent">Explained</Badge> : null}
      </Row>
      <Collapsible
        title={card.summary}
        description={`${card.where} · ${card.agent} · ${count} question${count > 1 ? 's' : ''}`}
        open={open}
        onChange={(now) => expand(card, now)}
      >
        {open ? <OpenCardBody card={card} /> : null}
      </Collapsible>
    </Stack>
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
        {card.asks?.map((a) => (
          <Callout tone="neutral">
            <Stack gap="xs">
              {a.text ? <Text size="sm" weight="medium">You asked: {a.text}</Text> : a.reply === undefined ? <Text size="sm" weight="medium">You asked the agent to explain this card.</Text> : null}
              {a.reply === undefined
                ? <Text muted size="sm">{a.deliveredAt ? 'Waiting for the agent to explain.' : 'The agent is busy: it gets your question when it stops.'}</Text>
                : a.reply.split('\n').filter((line) => line.trim()).map((line) => <Text size="sm">{line}</Text>)}
            </Stack>
          </Callout>
        ))}
        {sent ? (
          <Badge tone="warning">Sent, waiting to deliver: the agent is busy</Badge>
        ) : (
          <Textarea label="Note" labelHidden rows={2} placeholder="A note, a different answer, or a question for the agent" value={draft.note}
            onChange={(note) => edit(card, (d) => ({ ...d, note }))} />
        )}
        {card.resumed && !sent ? <Callout tone="warning">The agent has worked since asking. If you already answered in its terminal, dismiss this card.</Callout> : null}
        {error ? <Callout tone="danger">{error}</Callout> : null}
        <Row gap="xs" wrap>
          {sent ? null : <Button onPress={() => send(card)}>Send</Button>}
          {sent || asking(card) ? null : <Button variant="outline" icon="bot" onPress={() => ask(card)}>{draft.note.trim() ? 'Ask agent' : 'Explain'}</Button>}
          <Button variant="outline" icon="file-text" onPress={() => details(card)}>Details</Button>
          <Button variant="ghost" icon="terminal" onPress={() => focus(card)}>Go to terminal</Button>
          {card.resumed && !sent ? <Button variant="ghost" icon="close" onPress={() => void plugin.request('card.dismiss', { id: card.id })}>Dismiss</Button> : null}
        </Row>
      </Stack>
    </Card>
  )
}

function History({ cards }: { cards: CardRow[] }) {
  if (!cards.length) return <EmptyState title="No answered questions here" icon="check" />
  return (
    <Stack gap="sm">
      {cards.map((card) => (
        <Card>
          <Stack gap="xs">
            <Row gap="xs" wrap>
              {several() ? <Badge tone="success">{card.device}</Badge> : null}
              <Badge>{card.project}</Badge>
            </Row>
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
              <Button variant="ghost" size="sm" icon="file-text" onPress={() => details(card)}>Details</Button>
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
  const filtering = read(byProject) !== ALL || read(byDevice) !== ALL || read(byStatus) !== ALL || !!read(search).trim()
  const cards = now.open.filter(shows)
  // A status or a search is about cards; dialog questions and stopped agents only follow the project.
  const cardsOnly = read(byStatus) !== ALL || !!read(search).trim()
  const dialogs = cardsOnly ? [] : now.dialogs.filter(inProject)
  const waiting = cardsOnly ? [] : now.waiting.filter(inProject)
  const history = now.history.filter((c) => inProject(c) && found(c.summary, c.agent, c.where))
  const projects = [...new Set([...now.open, ...now.history, ...now.dialogs, ...now.waiting].map((r) => r.project))].sort()
  const inScope = now.open.filter(inProject)
  const filters = (
    <Stack gap="xs">
      <Row gap="xs" wrap>
        {now.devices.length > 1 ? (
          <Select label="Device" labelHidden value={read(byDevice)} onChange={(v) => set(byDevice, v)}
            options={[{ value: ALL, label: 'All devices' }, ...now.devices.map((d) => ({ value: d, label: `${d} (${now.open.filter((c) => c.device === d).length})` }))]} />
        ) : null}
        <Select label="Project" labelHidden value={read(byProject)} onChange={(v) => set(byProject, v)}
          options={[{ value: ALL, label: 'All projects' }, ...projects.map((p) => ({ value: p, label: `${p} (${now.open.filter((c) => c.project === p).length})` }))]} />
        <Select label="Status" labelHidden value={read(byStatus)} onChange={(v) => set(byStatus, v as keyof typeof STATUS | typeof ALL)}
          options={[{ value: ALL, label: 'Any status' }, ...Object.entries(STATUS).map(([value, s]) => ({ value, label: `${s.label} (${inScope.filter(s.test).length})` }))]} />
      </Row>
      <Input label="Search" labelHidden type="search" placeholder="Search questions" value={read(search)} onChange={(v) => set(search, v)} />
      {filtering ? (
        <Row gap="xs" align="center">
          <Text muted size="xs">Showing {cards.length} of {now.open.length} open cards</Text>
          <Button variant="ghost" size="sm" icon="close" onPress={clear}>Clear filters</Button>
        </Row>
      ) : null}
    </Stack>
  )
  return (
    <Tabs label="Questions" defaultValue="open">
      <Tab value="open" label={`Open (${now.open.length + now.dialogs.length})`}>
        <Stack gap="md">
          {now.unreachable.map((why) => <Callout tone="warning">{why}</Callout>)}
          {nothing ? <EmptyState title="No questions waiting" icon="check" /> : filters}
          {!nothing && filtering && !cards.length && !dialogs.length ? <EmptyState title="No cards match these filters" icon="filter" /> : null}
          {cards.map((card) => <OpenCard card={card} open={card.id === openId} />)}
          {dialogs.map((row) => (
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
                <Row>
                  <Button variant="outline" icon="terminal" onPress={() => focus(row)}>Go to terminal</Button>
                </Row>
              </Stack>
            </Card>
          ))}
          {waiting.length ? (
            <Collapsible title={`Stopped, no question filed (${waiting.length})`} defaultOpen={nothing}>
              <Stack gap="xs">
                {waiting.map((row) => (
                  <Row justify="between" align="center">
                    <Text muted size="sm" truncate>
                      {row.needsYou ? 'Needs you' : 'Stopped'} · {row.where} · {row.agent} · <RelativeTime at={row.since} />
                    </Text>
                    <Button variant="ghost" size="sm" icon="terminal" onPress={() => focus(row)}>Go</Button>
                  </Row>
                ))}
              </Stack>
            </Collapsible>
          ) : null}
        </Stack>
      </Tab>
      <Tab value="history" label="History">
        <Stack gap="md">
          {now.history.length ? filters : null}
          <History cards={history} />
        </Stack>
      </Tab>
      <Tab value="remote" label="Remote">
        <Stack gap="sm">
          <Text size="sm">Devices in this inbox: {now.devices.join(', ')}</Text>
          {now.unreachable.map((why) => <Callout tone="warning">{why}</Callout>)}
          {now.remoteUrl ? (
            <Stack gap="sm">
              <Text size="sm">This device's link. Open it in a browser on your Tailscale network, or paste it into this plugin's "Other devices" setting on another computer to see these cards there. Anyone with the link can read cards and answer them: do not share it.</Text>
              <Code block>{now.remoteUrl}</Code>
            </Stack>
          ) : (
            <EmptyState title="This device's page is off" description="Start Tailscale on this computer, then restart the plugin." icon="globe" />
          )}
        </Stack>
      </Tab>
    </Tabs>
  )
}
