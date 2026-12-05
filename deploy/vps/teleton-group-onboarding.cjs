const fs = require('node:fs');
const path = require('node:path');
const { Api, load, teletonHome } = require('./teleton-group-history.cjs');
const { observeMessages, refreshGroupProfiles } = require('./teleton-group-profiles.cjs');

const bigInt = load('big-integer');
const { Raw } = load('telegram/events');
const { getPeerId } = load('telegram/Utils');
const firstHistoryLimit = 500;
const firstHistorySeconds = 30 * 24 * 60 * 60;
const refreshSeconds = 5 * 24 * 60 * 60;
const retrySeconds = 30 * 60;
const nowSeconds = () => Math.floor(Date.now() / 1000);

function isMember(participant) {
  return !!participant && !(participant instanceof Api.ChannelParticipantLeft)
    && !(participant instanceof Api.ChannelParticipantBanned && participant.left);
}

function membershipChange(update, selfId, ownerId) {
  if (update instanceof Api.UpdateChannelParticipant && String(update.userId) === selfId) {
    const peer = new Api.PeerChannel({ channelId: update.channelId });
    if (!isMember(update.newParticipant)) return { peer, date: update.date, added: false };
    if (!isMember(update.prevParticipant) && String(update.actorId) === ownerId && !update.invite && !update.viaChatlist) {
      return { peer, date: update.date, added: true };
    }
    return null;
  }
  const message = update.message;
  if (!(message instanceof Api.MessageService) ||
      !(message.peerId instanceof Api.PeerChat || message.peerId instanceof Api.PeerChannel)) return null;
  const action = message.action;
  if (action instanceof Api.MessageActionChatDeleteUser && String(action.userId) === selfId) {
    return { peer: message.peerId, date: message.date, added: false };
  }
  if ((action instanceof Api.MessageActionChatAddUser || action instanceof Api.MessageActionChatCreate) &&
      message.fromId instanceof Api.PeerUser &&
      String(message.fromId.userId) === ownerId && action.users.some(userId => String(userId) === selfId)) {
    return { peer: message.peerId, date: message.date, id: message.id, added: true };
  }
  return null;
}

function groupPeer(entity) {
  if (entity instanceof Api.Chat && !entity.left && !entity.deactivated && !entity.migratedTo) {
    return { chatId: `-${entity.id}`, peerId: String(entity.id), accessHash: null };
  }
  if (entity instanceof Api.Channel && (entity.megagroup || entity.gigagroup) && !entity.left && entity.accessHash) {
    return { chatId: `-100${entity.id}`, peerId: String(entity.id), accessHash: String(entity.accessHash) };
  }
  return null;
}

function createGroupOnboarding({
  bridge, db, getConfig, legacyGroupId, selfId, base = path.join(teletonHome, 'group-onboarding'),
}) {
  const client = bridge.getClient().getClient();
  const signal = new AbortController();
  const raw = new Raw({});
  const recentChecks = new Map();
  let currentRefresh;
  let running;
  let membership = Promise.resolve();
  let nextRecovery = 0;
  let lastError;
  db.exec(`
    CREATE TABLE IF NOT EXISTS teleton_onboarding_settings (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1), started_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS teleton_onboarded_groups (
      chat_id TEXT PRIMARY KEY, peer_id TEXT NOT NULL, access_hash TEXT, approved_by TEXT NOT NULL,
      enabled_at INTEGER NOT NULL, last_membership_event INTEGER NOT NULL, active INTEGER NOT NULL,
      last_seen_id INTEGER NOT NULL, last_reply_at INTEGER NOT NULL, next_profiles_at INTEGER NOT NULL
    );
  `);
  db.prepare('INSERT OR IGNORE INTO teleton_onboarding_settings VALUES (1, ?)').run(nowSeconds());
  const { started_at: startedAt } = db.prepare('SELECT started_at FROM teleton_onboarding_settings').get();
  const find = db.prepare('SELECT * FROM teleton_onboarded_groups WHERE chat_id = ? AND active = 1 AND approved_by = ?');
  const active = db.prepare('SELECT * FROM teleton_onboarded_groups WHERE active = 1 AND approved_by = ?');
  const approve = db.prepare(`
    INSERT INTO teleton_onboarded_groups VALUES (?, ?, ?, ?, ?, ?, 1, ?, 0, 0)
    ON CONFLICT(chat_id) DO UPDATE SET peer_id = excluded.peer_id, access_hash = excluded.access_hash,
      approved_by = excluded.approved_by, enabled_at = excluded.enabled_at,
      last_membership_event = excluded.last_membership_event, active = 1, last_seen_id = excluded.last_seen_id,
      last_reply_at = 0, next_profiles_at = 0
    WHERE (teleton_onboarded_groups.active = 0 OR teleton_onboarded_groups.approved_by <> excluded.approved_by)
      AND excluded.last_membership_event > teleton_onboarded_groups.last_membership_event
  `);
  const revoke = db.prepare(`
    UPDATE teleton_onboarded_groups SET active = 0, last_membership_event = ?
    WHERE chat_id = ? AND last_membership_event <= ?
  `);
  const advance = db.prepare(`
    UPDATE teleton_onboarded_groups SET last_seen_id = MAX(last_seen_id, ?), last_reply_at = ?
    WHERE chat_id = ? AND active = 1 AND enabled_at = ?
  `);
  const setDue = db.prepare(`
    UPDATE teleton_onboarded_groups SET next_profiles_at = ? WHERE chat_id = ? AND active = 1 AND enabled_at = ?
  `);

  function owner() {
    const config = getConfig();
    const id = String(config.owner_id ?? '');
    return config.group_policy === 'allowlist' && (config.admin_ids ?? []).map(String).includes(id) ? id : '';
  }

  function activate(entity, inviter, date, messageId = 0) {
    const group = groupPeer(entity);
    if (!group || !inviter || !Number.isSafeInteger(date) || date < startedAt ||
        inviter !== owner() || group.chatId === String(legacyGroupId)) return;
    if (approve.run(group.chatId, group.peerId, group.accessHash, inviter, date, date, messageId).changes) {
      console.log('Teleton group onboarding: verified owner invitation.');
    }
  }

  function onUpdate(update) {
    const inviter = owner();
    const change = membershipChange(update, String(selfId), inviter);
    if (!change || !Number.isSafeInteger(change.date)) return;
    membership = membership.then(async () => {
      signal.signal.throwIfAborted();
      if (change.added) {
        const entity = await client.getEntity(change.peer);
        signal.signal.throwIfAborted();
        activate(entity, inviter, change.date, change.id);
        void tick();
      } else {
        const chatId = getPeerId(change.peer);
        revoke.run(change.date, chatId, change.date);
        if (currentRefresh?.group.chat_id === chatId && !find.get(chatId, owner())) currentRefresh.controller.abort();
      }
    }).catch(error => {
      if (!signal.signal.aborted) console.error('Teleton group membership update failed:', error.code || error.name);
    });
    return membership;
  }

  function inputPeer(group) {
    return group.access_hash
      ? new Api.InputPeerChannel({ channelId: bigInt(group.peer_id), accessHash: bigInt(group.access_hash) })
      : new Api.InputPeerChat({ chatId: bigInt(group.peer_id) });
  }

  async function recoverInvitations() {
    const inviter = owner();
    if (!inviter) return;
    for (const group of active.all(inviter)) {
      signal.signal.throwIfAborted();
      try {
        const entity = await client.getEntity(inputPeer(group));
        if (!groupPeer(entity)) revoke.run(nowSeconds(), group.chat_id, nowSeconds());
      } catch (error) {
        if (['CHANNEL_PRIVATE', 'USER_NOT_PARTICIPANT', 'CHAT_ID_INVALID'].includes(error.errorMessage)) {
          revoke.run(nowSeconds(), group.chat_id, nowSeconds());
        }
      }
    }
    for await (const dialog of client.iterDialogs({ limit: 75, ignoreMigrated: true })) {
      signal.signal.throwIfAborted();
      const entity = dialog.entity;
      const group = groupPeer(entity);
      if (!group || group.chatId === String(legacyGroupId) || find.get(group.chatId, inviter)) continue;
      if ((recentChecks.get(group.chatId) ?? 0) > nowSeconds()) continue;
      recentChecks.set(group.chatId, nowSeconds() + 30 * 60);
      try {
        let participant;
        if (entity instanceof Api.Channel) {
          const result = await client.invoke(new Api.channels.GetParticipant({
            channel: entity, participant: new Api.InputPeerSelf(),
          }));
          if (result.participant instanceof Api.ChannelParticipantSelf && !result.participant.viaRequest) {
            participant = result.participant;
          }
        } else {
          const result = await client.invoke(new Api.messages.GetFullChat({ chatId: entity.id }));
          participant = result.fullChat.participants?.participants?.find(person => String(person.userId) === String(selfId));
        }
        signal.signal.throwIfAborted();
        if (String(participant?.inviterId) === inviter) activate(entity, inviter, participant.date);
      } catch (error) {
        if (signal.signal.aborted) throw error;
      }
    }
  }

  function profilesPath(group) {
    return path.join(base, group.chat_id, String(group.enabled_at), 'profiles.json');
  }

  async function refresh(group) {
    const target = profilesPath(group);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const peer = inputPeer(group);
    const controller = new AbortController();
    currentRefresh = { group, controller };
    const refreshSignal = AbortSignal.any([signal.signal, controller.signal]);
    try {
      await refreshGroupProfiles({
        targetId: group.chat_id, profilesPath: target, initialSeconds: firstHistorySeconds, onboard: true, signal: refreshSignal,
        observe: (since, before, incremental, abort) => observeMessages(
          client.iterMessages(peer, { offsetDate: before, limit: firstHistoryLimit, waitTime: 0.4 }),
          since, before, incremental, abort, true,
        ),
      });
      setDue.run(nowSeconds() + refreshSeconds, group.chat_id, group.enabled_at);
      console.log('Teleton group onboarding: conversation profiles ready.');
    } catch (error) {
      if (!refreshSignal.aborted) {
        setDue.run(nowSeconds() + retrySeconds, group.chat_id, group.enabled_at);
        console.error('Teleton group profiles failed:', error.errorMessage || error.code || error.name);
      }
    } finally {
      currentRefresh = undefined;
    }
  }

  function tick() {
    if (running) return running;
    running = (async () => {
      if (Date.now() >= nextRecovery) {
        nextRecovery = Date.now() + 5 * 60_000;
        await recoverInvitations();
      }
      signal.signal.throwIfAborted();
      const due = active.all(owner()).find(group => group.next_profiles_at <= nowSeconds());
      if (due) await refresh(due);
    })().then(() => { lastError = undefined; }).catch(error => {
      const kind = error.code || error.name;
      if (!signal.signal.aborted && lastError !== kind) console.error('Teleton group onboarding failed:', kind);
      lastError = kind;
    }).finally(() => { running = undefined; });
    return running;
  }
  client.addEventHandler(onUpdate, raw);
  const timer = setInterval(tick, 60_000);
  timer.unref();
  void tick();

  return {
    has(chatId) {
      return !!find.get(String(chatId), owner());
    },
    groups() {
      return active.all(owner()).map(group => ({
        chatId: group.chat_id, epoch: group.enabled_at, enabledAtUnix: group.enabled_at,
        lastSeenId: group.last_seen_id, lastAutonomousReplyAtUnix: group.last_reply_at,
        save: (id, when) => advance.run(id, when ?? 0, group.chat_id, group.enabled_at),
        active: () => find.get(group.chat_id, owner())?.enabled_at === group.enabled_at,
        peer: inputPeer(group),
      }));
    },
    profiles(chatId) {
      const group = find.get(String(chatId), owner());
      if (!group) return null;
      try {
        const data = JSON.parse(fs.readFileSync(profilesPath(group), 'utf8'));
        return data.groupId === group.chat_id ? data : null;
      } catch (error) {
        if (error.code !== 'ENOENT') console.error('Teleton group profile read failed:', error.code || error.name);
        return null;
      }
    },
    async stop() {
      clearInterval(timer);
      signal.abort();
      client.removeEventHandler(onUpdate, raw);
      await Promise.all([running, membership]);
    },
  };
}

module.exports = { createGroupOnboarding, membershipChange };
