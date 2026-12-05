const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

process.env.TELETON_PACKAGE_ROOT ??= path.resolve(__dirname, '../..');
const { Api, load } = require('./teleton-group-history.cjs');
const { createGroupOnboarding, membershipChange } = require('./teleton-group-onboarding.cjs');
const { includeManagedGroupAccess } = require('./teleton-30s.cjs');
const SQLite = load('better-sqlite3');
const bigInt = load('big-integer');
const owner = 10001;
const self = 10002;
const groupId = 303;
const peerId = new Api.PeerChat({ chatId: bigInt(groupId) });
const userPeer = id => new Api.PeerUser({ userId: bigInt(id) });
const add = id => new Api.MessageActionChatAddUser({ users: [bigInt(id)] });
const update = (senderId, action, date) => new Api.UpdateNewMessage({
  message: new Api.MessageService({ id: 12, fromId: userPeer(senderId), peerId, action, date }),
  pts: 1, ptsCount: 1,
});

test('only the configured owner can activate a group for the Teleton account', async () => {
  const date = Math.floor(Date.now() / 1000) + 1;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'teleton-groups-'));
  const db = new SQLite(':memory:');
  const group = new Api.Chat({ id: bigInt(groupId), title: 'Test group', photo: new Api.ChatPhotoEmpty(),
    participantsCount: 3, date, version: 1 });
  let onUpdate;
  let historyRequests = 0;
  const client = {
    addEventHandler(handler) { onUpdate = handler; },
    removeEventHandler(handler) { assert.equal(handler, onUpdate); },
    async getEntity(peer) { assert.equal(peer.chatId.toString(), String(groupId)); return group; },
    async *iterDialogs() {},
    async *iterMessages(peer, options) {
      assert.equal(peer.chatId.toString(), String(groupId));
      assert.equal(options.limit, 500);
      historyRequests++;
    },
  };
  const config = { owner_id: owner, admin_ids: [owner, 10003], group_policy: 'allowlist', group_allow_from: [-12] };
  const managed = createGroupOnboarding({
    bridge: { getClient: () => ({ getClient: () => client }) }, db, getConfig: () => config,
    selfId: self, legacyGroupId: -12, base: directory,
  });
  const handler = { config, analyzeMessage(message) { return this.config.group_allow_from.includes(Number(message.chatId)); } };
  const restore = includeManagedGroupAccess(handler, managed);
  const message = { chatId: '-303', isGroup: true };
  try {
    await onUpdate(update(10003, add(self), date));
    await onUpdate(update(owner, add(10003), date));
    await onUpdate(update(owner, new Api.MessageActionChatJoinedByLink({ inviterId: bigInt(owner) }), date));
    assert.equal(managed.has(message.chatId), false);
    assert.equal(handler.analyzeMessage(message), false);
    assert.equal(historyRequests, 0);

    await onUpdate(update(owner, add(self), date));
    assert.equal(managed.has(message.chatId), true);
    assert.equal(handler.analyzeMessage(message), true);
    assert.equal(handler.analyzeMessage({ ...message, chatId: '-304' }), false);
    assert.deepEqual(config.group_allow_from, [-12]);
    const [cursor] = managed.groups();
    assert.equal(cursor.lastSeenId, 12);
    cursor.save(20, date);
    await onUpdate(update(owner, add(self), date));
    assert.equal(managed.groups()[0].lastSeenId, 20);
    assert.equal(historyRequests, 1);
    const data = managed.profiles(message.chatId);
    assert.equal(data.groupId, '-303');
    assert.equal(managed.profiles('-304'), null);

    await onUpdate(update(10003, new Api.MessageActionChatDeleteUser({ userId: bigInt(self) }), date + 1));
    assert.equal(cursor.active(), false);
    assert.equal(handler.analyzeMessage(message), false);
    assert.equal(managed.profiles(message.chatId), null);
    await onUpdate(update(owner, add(self), date));
    assert.equal(managed.has(message.chatId), false);
  } finally {
    restore();
    await managed.stop();
    db.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('a supergroup participant update requires the owner and an actual join', () => {
  const participant = new Api.ChannelParticipant({ userId: bigInt(self), date: 20 });
  const makeUpdate = (actorId, previous) => new Api.UpdateChannelParticipant({
    actorId: bigInt(actorId), userId: bigInt(self), channelId: bigInt(groupId), date: 20,
    prevParticipant: previous, newParticipant: participant, qts: 1,
  });
  assert.equal(membershipChange(makeUpdate(999), String(self), String(owner)), null);
  assert.equal(membershipChange(makeUpdate(owner, participant), String(self), String(owner)), null);
  assert.equal(membershipChange(makeUpdate(owner), String(self), String(owner)).added, true);
});
