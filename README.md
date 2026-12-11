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

### Several devices in one inbox

Every device that runs agents has the plugin, keeps its own cards in its own
`~/.orca-question-inbox/cards` and serves its own page. To see another device's cards here, paste
that device's link (its panel's Remote tab) into this device's setting "Other devices" (Settings,
Plugins, Question Inbox), one link per line, and restart the plugin. Link both ways to see
everything on both.

`src/hub.ts` asks each linked device for its own cards every five seconds (`api/inbox?own`, so
two devices linked both ways do not hand each other's cards back) and merges them with this
device's (`src/local.ts`). Each row carries its device, named by the setting "This device's
name" (default Mac, PC or Linux). With more than one device the lists show a device tag and a
device filter. A card of another device has the id `<link number>~<its id there>`: Send, Dismiss
and "seen" go to the device where the card lives, which types the answer into its own terminal;
Details opens that device's page, and there is no "Go to terminal".

A list never waits for another device. One that misses three checks in a row is named above the
list and its cards leave the list until it answers again.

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
- Off macOS there is no CLI the worker can run safely (on Windows it is a `.cmd`, which Node only
  runs through a shell), so the answer goes through the host's `terminal.sendText`. The host only
  types into the worktree in view: when it refuses, the worker shows the terminal's workspace
  (`workspace.open`) and tries again, so the view can jump when an answer is delivered. A refused
  answer leaves the card open. Checked on the Mac with the CLI switched off; not run on Windows.
- Answers are delivered through the Orca CLI in `/Applications/Orca.app`, because the plugin
  host's own `terminal.sendText` reaches only the focused worktree.
- An agent whose terminal closed stays under "Stopped" until the plugin restarts, unless it had
  an open card.
