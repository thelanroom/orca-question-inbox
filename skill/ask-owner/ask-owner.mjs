#!/usr/bin/env node
// The skill's own entry to the card command. Node follows the link in an agent's skills folder to this
// file's real place before resolving the import, so the same line works wherever the repository is.
import { main } from '../../bin/ask-owner.mjs'

main()
