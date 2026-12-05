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
