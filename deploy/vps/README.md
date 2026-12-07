# VPS deployment

This directory contains the service and extensions for a Teleton user-mode agent.
The deployment uses a separate state directory at `/var/lib/teleton/data`.
Keep the live `config.yaml`, Telegram session, workspace, profile summaries,
SQLite databases, and Codex sign-in in the server's state directories.

The runner uses the repository build when `TELETON_PACKAGE_ROOT` points to a
built checkout. The included service defaults to the bundled deployment
directory at `/opt/teleton` and its pinned Teleton npm dependency.

1. Copy the contents of this directory to `/opt/teleton` and install the
   dependencies with `npm install --omit=dev`. To use a build from Git, run
   `npm ci`, `npm --prefix web ci`, and `npm run build` in the checkout and set
   `TELETON_PACKAGE_ROOT` to that checkout in the service environment.
2. Install both scripts from `plugins/` into the Teleton state directory's
   `plugins/` folder. Give the service account access to the state directory.
3. Set deployment-specific values in `/etc/teleton/vps.env` on the VPS.

   - `TELETON_MANAGED_GROUP_ID` is the chat ID of the group to check every
     minute. Add the same group to the Teleton allowlist and initialize the
     group cursor in `workspace/memory/group-conversation-state.json` before
     enabling autonomous replies. Profile summaries are stored in the state
     directory. Generate them only for a group authorized for this use.
     Set `TELETON_MANAGED_GROUP_TITLE` to validate the title before fetching
     history for profile updates.
     The minute-by-minute check can use a Telegram sticker or emoji reaction
     for a playful reply. It limits these responses to one every five minutes
     per group. Install `telegram-group-expressions.cjs` with the runner.
   - `TELETON_QUESTION_REQUESTER_ID` optionally allows a second Telegram
     account to use `/ask @username question` in a private chat with Teleton.
     The configured owner can use it when the owner is also a Teleton admin.
     Replies are delivered to the account that requested the question.
     The owner can ask in natural language and confirm the wording in the
     same private chat. A conversation is monitored until the first matching
     reply is delivered.
     The VPS stores outgoing Telegram messages in its local SQLite database
     and includes recent messages from the same chat in the agent's context.
     For tracked questions it also records the Telegram IDs and sources for
     the sent question, received reply, and report to the requester.
     On restart it checks Telegram for recent completed reports missing from
     that journal, without sending the reports again.

4. Install `teleton.service` in systemd and verify the service starts. For a
   Codex-backed deployment, sign in as the service user and install
   `teleton-codex-refresh.service` and `teleton-codex-refresh.timer`.
   The dashboard listens on the VPS loopback interface.

Before deploying a new Git revision, keep a copy of the active code and a
consistent backup of the state on the VPS. Verify startup, the dashboard,
and any enabled extensions after restarting the service.

## Chat isolation

Build the fork, set `TELETON_PACKAGE_ROOT` to that build, and set
`TELETON_ISOLATE_CHAT_CONTEXT=true`. The service rejects a runtime build that
does not support isolation. The first turn uses a clean transcript for each
chat, with recent messages and retrieval scoped to the same chat. Shared
workspace memory, account-wide searches and the built-in shared scheduler
are unavailable. The VPS group check and private, explicitly requested
question delivery use their own chat-scoped records.

The VPS runner applies the same Russian conversation guide to private messages,
direct group replies and the minute-by-minute group check. Edit `russianChatStyle`
in `teleton-30s.cjs` to change its six original dialogue examples. The workspace
`SOUL.md` still defines the agent's personality. The guide draws on observations
from [Russian Dialogues](https://huggingface.co/datasets/Den4ikAI/russian_dialogues)
and [Pikabushnik](https://huggingface.co/datasets/aiplatforms/Pikabushnik-RuDataset).
The runner uses only the bundled prompt at reply time.

The built fork attaches Telegram photos and image documents to ordinary turns
and to the group conversation check. It uses up to two images from the
current chat, including the image being replied to or a recent image under
discussion. Image bytes are sent to the configured vision-capable model for
that turn and are kept out of the conversation transcript.

For competitive chess, install Stockfish on the VPS and set
`TELETON_STOCKFISH_PATH=/usr/games/stockfish` in the service environment.
`chess_move` validates the moves and position before searching in Stockfish.
The agent publishes only the move calculated for its own side, or a short
status when a position needs clarification or the game is over.

The owner can create, list and cancel one-time reminders in the agent's
private Telegram chat. Calendar times default to the service's time zone.
Telegram stores and delivers each reminder through that chat's scheduled
message queue. In an enabled group, members can address the agent directly to
schedule a one-time reminder for that group.

## Group onboarding

Set `TELETON_GROUP_ONBOARDING=true` in the VPS service environment. In Telegram
user mode with the group allowlist policy, the configured owner can add the
agent account directly to a group to give it access. The owner must also be in
`admin_ids`. Teleton verifies the inviter and its own membership, then records
the group and starts normal replies and the minute-by-minute conversation check.
Membership updates revoke access if the agent is removed from the group.

Initial participant notes use up to 500 accessible messages from the last
30 days. Each group's notes live under `group-onboarding/` in Teleton's server
state, are inserted only into that group's context, and refresh every five days.
The existing managed group's settings and profile file remain separate.

## Development from Telegram

The optional `/dev` command works in the configured owner's private chat.
Set `TELETON_DEV_SOCKET=/run/teleton-dev.sock` in the Teleton service
environment. Install `telegram-dev.cjs` with the Teleton runner and
`teleton-dev-worker.cjs` under `/opt/teleton-dev`. Install the worker and socket
units, create the unprivileged `teleton-dev` service user, and set
`TELETON_DEV_REPOSITORY` and `TELETON_DEV_BRANCH` in `/etc/teleton/dev.env` to the
fork's read URL and development branch. Authorize Codex under the worker's own
`CODEX_HOME` and enable `teleton-dev.socket`.

On Ubuntu, load `teleton-dev.apparmor` as a named profile for this service.
It permits the namespaces needed by Codex's sandbox without changing the
host-wide AppArmor settings. The systemd unit blocks the production directories.

The worker checks out a fresh copy for each task. Use `/dev <task>` to start,
`/dev status [id]` to check the result, and `/dev patch <id>` to get its patch.
Completion is reported in the owner's private chat. The worker has no access to
Teleton's production files. Review the patch in Git before publishing or deploying.
