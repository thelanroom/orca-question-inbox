// The card format and the panel/editor <-> worker contract, declared once.

export type Option = { label: string; effect: string }
export type Question = { question: string; options: Option[]; recommended: number; why: string }
/** Something you asked the agent about its card before answering, and what it said. An agent may also add an explanation unasked: then `text` is empty. */
export type Ask = { text: string; askedAt: number; deliveredAt?: number; reply?: string; repliedAt?: number }
export type Answer = { choices: (number | null)[]; note: string; sentAt: number; deliveredAt?: number }

/** One file in the cards folder, written by bin/ask-owner.mjs and updated by the worker. */
export type Card = {
  id: string
  state: 'open' | 'sent' | 'answered' | 'closed'
  createdAt: number
  terminalId: string
  workspaceId: string
  cwd: string
  summary: string
  detail: string
  questions: Question[]
  media: string[]
  notified?: boolean
  /** The project (repository) the asking workspace belongs to, kept so history still shows it. */
  project?: string
  /** When you first opened the card in a list: until then it is new. */
  seenAt?: number
  /** The agent was seen stopped after filing, so a later "working" means it got an answer. */
  seenIdle?: boolean
  /** The agent worked again before an answer was sent from the list: it may have its answer. */
  resumed?: boolean
  answer?: Answer
  /** The questions you asked the agent about this card, oldest first. */
  asks?: Ask[]
  /** The command that files an explanation for this card, written by the script that filed it. */
  replyWith?: string
  closedReason?: string
  closedAt?: number
}

/** A card with the names the list shows. */
export type CardRow = Card & {
  where: string
  agent: string
  project: string
  /** The computer whose agent asked, such as Mac or PC. */
  device: string
  /** Set when the card lives on another device: that device's link, and the card's id there. */
  peer?: string
  localId?: string
  /** Open and never opened by you. */
  unread: boolean
  /** Open and waiting longer than OVERDUE_MS. */
  overdue: boolean
}
/** How long an open card may wait before it counts as waiting long. */
export const OVERDUE_MS = 30 * 60_000
/** A question an agent asked through Claude's own dialog: answered in the terminal. */
export type DialogRow = {
  terminalId: string
  where: string
  project: string
  device: string
  peer?: string
  agent: string
  since: number
  questions: { question: string; options: string[] }[]
}
/** An agent that stopped without filing a card. */
export type WaitingRow = { terminalId: string; where: string; project: string; device: string; peer?: string; agent: string; since: number; needsYou: boolean }

export type Inbox = {
  open: CardRow[]
  history: CardRow[]
  dialogs: DialogRow[]
  waiting: WaitingRow[]
  /** The link that opens the inbox in a browser on another computer; absent when the page is off. */
  remoteUrl?: string
  /** This device first, then the linked ones that answered. */
  devices: string[]
  /** Linked devices that could not be reached, each with the reason. */
  unreachable: string[]
}

declare module 'orca' {
  interface PluginRequests {
    'inbox.get': { output: Inbox }
    'card.send': { input: { id: string; choices: (number | null)[]; note: string }; output: { state: Card['state'] } }
    /** Asks the card's agent to explain, in its terminal; the card stays open and its explanation shows on the card. Empty text asks for the whole card in simpler words. */
    'card.ask': { input: { id: string; text: string }; output: { ok: true } }
    'card.dismiss': { input: { id: string }; output: { ok: true } }
    /** You opened the card in a list: it is no longer new, on every screen. */
    'card.seen': { input: { id: string }; output: { ok: true } }
    'card.open': { input: { id: string }; output: { ok: true } }
    /** `elsewhere`: the terminal is on another device, shown here through Orca's own pairing with it. */
    'terminal.focus': { input: { terminalId: string; elsewhere?: boolean }; output: { ok: true } }
    /** One chunk of a media file a card lists, base64; `size` is the whole file's length. */
    'media.read': { input: { path: string; offset: number }; output: { base64: string; size: number } }
  }
  interface PluginPanelEvents {
    'inbox.changed': Inbox
  }
}
