# Question Inbox

An Orca plugin that collects the questions your working agents have for you in one sidebar list.
You pick answers there; each answer is typed into the asking agent's terminal.

## How it works

- An agent files a card with `bin/ask-owner.mjs <card.json>` and ends its turn. The command
  refuses a card without a short summary, a detail text, 2 to 4 options with their effects, and a
  recommendation. The rules for agents are in `skill/ask-owner/SKILL.md`.
- Cards are plain files in `~/.orca-question-inbox/cards/<id>.qcard.json`; answered and closed
  cards stay there as the history.
- The worker (`src/worker.ts`) watches that folder, notifies you, updates the status bar count and
  delivers your answer with `orca terminal send`. A busy agent gets the answer when it stops.
- The panel (`src/panel.tsx`) lists open cards as one row each (longest waiting first; one opens
  at a time, and a lone card opens itself), questions asked through
  Claude's own dialog (answered in the terminal) and agents that stopped without a card.
- The detail tab (`editor/main.ts`) opens a card file and shows the full text, every option and
  the pictures and videos the card lists.

Each card is tagged with its project (the repository its workspace belongs to; kept in the card
file, so history shows it after the workspace is removed) and marked New until you open it in any
list, Waiting long after 30 minutes open (`OVERDUE_MS`), Maybe answered when its agent has worked
since asking, and Sent, not delivered. The panel and the web page filter by project, by one of
those four marks, and by a search over the summary, questions, agent and workspace. Filters
narrow what is drawn, never what the tab or the status bar counts.

A card closes on its own when its terminal has been gone for a minute. When the agent works again
before you answer from the list, the card stays open with a Dismiss button: you may have answered
in the terminal, or typed something unrelated.

## From another computer

The worker also serves the inbox as a web page (`src/web.ts`, `src/web-page.ts`): the same cards,
Send and Dismiss, with pictures and videos playing in the page. It listens only on this Mac's
Tailscale address, port 47821, and every path starts with a secret kept in
`~/.orca-question-inbox/web.json`. The full link is in the panel's Remote tab. Anyone with the
link can read cards and answer them. To get a new secret, delete `web.json` and restart the
plugin (`orca plugin restart local.question-inbox`). With Tailscale off, the page is off.

### The same panel on the second computer

Install the plugin in Orca on the second computer too and paste the link into its setting
"Remote link" (Settings, Plugins, Question Inbox). Its worker then runs in remote mode
(`src/remote.ts`): it fetches the cards from the first computer's web page every five seconds,
notifies you of new ones and passes Send and Dismiss back. The panel is the same; Details opens
the card on the web page, and there are no "Go to terminal" buttons. With the setting empty the
plugin runs in local mode (`src/local.ts`).

## Install

1. `orca plugin dev load ~/Amanotes/orca-question-inbox` and approve what it prints.
2. `orca repo add ~/.orca-question-inbox/cards` once: the Details button opens a card through
   that folder.
3. Link `skill/ask-owner` into your agent's skills folder.

## Tests

`orca plugin test .` runs the card lifecycle over the real worker (card files in a temporary
folder, a stand-in Orca host and a stand-in `orca` CLI) and the card command's refusals. The
panel is tested for drawing many cards; the detail tab and the web page's looks have no tests.

## Limits

- Claude Code agents in local Orca terminals only.
- Answers are delivered through the Orca CLI in `/Applications/Orca.app`, because the plugin
  host's own `terminal.sendText` reaches only the focused worktree.
- An agent whose terminal closed stays under "Stopped" until the plugin restarts, unless it had
  an open card.
