---
name: ask-owner
description: File a question for the owner as a card in Orca's Question Inbox instead of asking in the terminal. Use when you are blocked on a decision that is the owner's to make, inside an Orca terminal (ORCA_TERMINAL_HANDLE is set).
---

# Ask the owner

A question for the owner goes into a card, not into your last message and not into the question
dialog. The owner reads all cards in one list, so the card must stand on its own.

1. Write the card as JSON to a temporary file:

   ```json
   {
     "summary": "One or two lines, at most 200 characters: what you need decided.",
     "detail": "Everything needed to decide, in plain words: what happened, what you checked, what is at stake.",
     "questions": [
       {
         "question": "The decision, as a question.",
         "options": [
           { "label": "Short name", "effect": "What happens if the owner picks this." },
           { "label": "Short name", "effect": "What happens if the owner picks this." }
         ],
         "recommended": 1,
         "why": "One line on why you recommend that option."
       }
     ],
     "media": ["/absolute/path/to/screenshot.png"]
   }
   ```

   - Plain words a person outside the task understands: no ticket shorthand, file paths or
     symbols in `summary`, and only the ones the decision needs in `detail`.
   - 1 to 4 questions, 2 to 4 options each; `recommended` counts from 1.
   - Add `media` (png, jpg, webp, gif, mp4, mov, webm) when a picture or recording is what the
     owner has to judge, such as a before and after.

2. Run `node "${CLAUDE_SKILL_DIR}/ask-owner.mjs" <file>` (the script beside this file). If it refuses the card,
   fix what it lists and run it again.
3. End your turn. Do not repeat the question in the terminal and do not continue the blocked work.
4. The answer arrives as a message starting `Answer to card <id>:`, with one choice per question
   (`Q1 = b (label)`) and an optional note. `see note` means the owner answered that question in
   the note. Act on it.
5. Before answering, the owner may ask about the card: a message starting
   `Question about card <id>`. It is not the answer. Write the explanation to a text file, in plain
   words a person outside the task understands, and run
   `node "${CLAUDE_SKILL_DIR}/ask-owner.mjs" --reply <id> <file>`. It shows on the card. Then end your
   turn again without continuing the blocked work: the card is still open.

Outside an Orca terminal the command exits with code 2: ask the owner directly.
