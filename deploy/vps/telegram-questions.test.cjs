const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

process.env.TELETON_PACKAGE_ROOT ??= path.resolve(__dirname, '../..');
const { Api, load } = require('./teleton-group-history.cjs');
const { createQuestionForwarder } = require('./telegram-questions.cjs');

const bigInt = load('big-integer');
const SQLite = load('better-sqlite3');
const ownerId = 10001;
const recipientId = 10002;
const owner = { owner_id: ownerId, admin_ids: [ownerId] };
const message = (id, senderId, text) => ({ id, senderId, chatId: String(senderId), text });

test('a confirmation preserves the request until the non-allowlisted recipient replies', async () => {
  const db = new SQLite(':memory:');
  const deliveries = [];
  const client = {
    async getEntity() {
      return new Api.User({ id: bigInt(recipientId), accessHash: bigInt(111), username: 'test_recipient' });
    },
    async getInputEntity() {
      return new Api.InputPeerUser({ userId: bigInt(ownerId), accessHash: bigInt(222) });
    },
    async *iterMessages() {},
    async invoke(request) {
      deliveries.push(request);
    },
  };
  const bridge = { getClient: () => ({ getClient: () => client }) };
  let forwarder = createQuestionForwarder(bridge, db, owner);
  try {
    const request = message(1, ownerId, 'Узнай у брата, во сколько встреча, и пришли ответ');
    assert.equal(await forwarder.handle(request), false);
    assert.equal(forwarder.trackingRequest(request), request);

    await forwarder.stop();
    forwarder = createQuestionForwarder(bridge, db, owner);
    const confirm = message(2, ownerId, 'Да');
    assert.equal(forwarder.trackingRequest(confirm), confirm);
    assert.equal(await forwarder.trackSent(confirm, { chatId: '@test_recipient', messageId: 10 }), 'waiting');
    assert.equal(forwarder.trackingRequest(message(3, ownerId, 'Да')), null);

    assert.equal(await forwarder.handle(message(11, 10003, 'В 18:00')), false);
    assert.equal(await forwarder.handle(message(12, recipientId, 'Секунду')), false);
    assert.equal(await forwarder.handle(message(13, recipientId, 'В 19:00')), true);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].peer.userId.toString(), String(ownerId));
    assert.match(deliveries[0].message, /В 19:00/);
    assert.equal(await forwarder.handle(message(14, recipientId, 'Ты на месте?')), false);
    assert.equal(deliveries.length, 1);

    assert.equal(forwarder.trackingRequest(request), request);
    assert.equal(forwarder.trackingRequest(message(15, ownerId, 'Какая погода?')), null);
    assert.equal(forwarder.trackingRequest(message(16, ownerId, 'Да')), null);
  } finally {
    await forwarder.stop();
    db.close();
  }
});
