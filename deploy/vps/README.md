# Original Teleton with the «Банька» extension

Build with the repository's normal `npm run build`. Install the contents of
`banka/` as an owner-only plugin directory at `$TELETON_HOME/plugins/banka/`.
Start the built `dist/index.js` with `TELETON_PACKAGE_ROOT` pointing to the release,
`TELETON_HOME` pointing to the existing state and `TELETON_MANAGED_GROUP_ID`
set to the numeric Telegram peer ID. The user-mode group must be in the Telegram
allowlist. Keep a single Teleton process for the account.

The plugin uses the Telegram SDK and stores the group's last handled ID in its
SQLite plugin storage. The first run starts at the latest message. Later runs
poll every 240 seconds. An ordinary reply takes precedence, a quiet group stays
silent and an ambiguous send is reserved to prevent duplicate posts. Check the
journal for `banka.ready` and `banka.scan`. The plugin reads the active SOUL
from the workspace. Its six original style examples draw on Russian Dialogues
(Den4ikAI/russian_dialogues) and Pikabushnik (aiplatforms/Pikabushnik-RuDataset).
The Bing RSS search tool is available to admin DMs and the configured group.

Run `node --test deploy/vps/banka.test.mjs` in addition to the upstream tests.
