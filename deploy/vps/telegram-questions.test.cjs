const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

process.env.TELETON_PACKAGE_ROOT ??= path.resolve(__dirname, '../..');
const { Api, load } = require('./teleton-group-history.cjs');
const { createQuestionForwarder } = require('./telegram-questions.cjs');
const { createTelegramOutbox } = require('./telegram-outbox.cjs');
const { generateGroupReply, includeTelegramHistory, prepareGroupReplyLookup } = require('./teleton-30s.cjs');
const { deliverGroupExpression, parseGroupExpression } = require('./telegram-group-expressions.cjs');

const bigInt = load('big-integer');
const SQLite = load('better-sqlite3');
const ownerId = 10001;
const recipientId = 10002;
const owner = { owner_id: ownerId, admin_ids: [ownerId] };
const message = (id, senderId, text) => ({ id, senderId, chatId: String(senderId), text });

test('a confirmation preserves the request until the non-allowlisted recipient replies', async () => {
  const db = new SQLite(':memory:');
  const deliveries = [];
  const date = Math.floor(Date.now() / 1000);
  const outbox = createTelegramOutbox(db);
  const client = {
    async getEntity() {
      return new Api.User({ id: bigInt(recipientId), accessHash: bigInt(111), username: 'test_recipient' });
    },
    async getInputEntity() {
      return new Api.InputPeerUser({ userId: bigInt(ownerId), accessHash: bigInt(222) });
    },
    async *iterMessages() {},
    async getMessages() {
      return [{ id: 20, date, out: true, replyToMsgId: 2, message: deliveries[0].message }];
    },
    async invoke(request) {
      deliveries.push(request);
      return new Api.UpdateShortSentMessage({ id: 20, date, out: true, pts: 1, ptsCount: 1 });
    },
  };
  const restore = outbox.install(client, '10000');
  const bridge = { getClient: () => ({ getClient: () => client }) };
  let forwarder = createQuestionForwarder(bridge, db, owner, outbox);
  try {
    const request = message(1, ownerId, 'Узнай у брата, во сколько встреча, и пришли ответ');
    assert.equal(await forwarder.handle(request), false);
    assert.equal(forwarder.trackingRequest(request), request);

    await forwarder.stop();
    forwarder = createQuestionForwarder(bridge, db, owner, outbox);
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
    const readStatus = db.prepare(`
      SELECT state, sent_id, sent_source, answer_id, answer_source, reported_id, reported_source
      FROM teleton_question_requests WHERE request_id = 2
    `);
    assert.deepEqual(readStatus.get(), {
      state: 'done', sent_id: 10, sent_source: 'telegram_tool', answer_id: 13,
      answer_source: 'telegram_update', reported_id: 20, reported_source: 'telegram_send',
    });

    await forwarder.stop();
    db.exec("UPDATE teleton_question_requests SET state = 'ready', reported_id = NULL, reported_source = NULL");
    forwarder = createQuestionForwarder(bridge, db, owner, outbox);
    await forwarder.resume();
    assert.equal(readStatus.get().reported_id, 20);
    assert.equal(deliveries.length, 1);
    await forwarder.stop();
    db.exec('UPDATE teleton_question_requests SET reported_id = NULL, reported_source = NULL');
    db.exec('DELETE FROM teleton_outgoing_messages');
    forwarder = createQuestionForwarder(bridge, db, owner, outbox);
    await forwarder.resume();
    assert.equal(readStatus.get().reported_source, 'telegram_history');
    assert.equal(deliveries.length, 1);
    assert.match(outbox.context(ownerId, 21), /В 19:00/);
    assert.equal(outbox.context(recipientId, 21), '');
    assert.equal(outbox.context(ownerId, 20), '');

    const hooks = { async runModifyingHook(_name, event) { event.additionalContext = 'Существующий контекст'; } };
    const restoreHook = includeTelegramHistory(hooks, outbox, forwarder);
    try {
      const event = { ...message(21, ownerId, 'Он ответил?'), messageId: 21 };
      await hooks.runModifyingHook('message:receive', event);
      assert.match(event.additionalContext, /Существующий контекст/);
      assert.match(event.additionalContext, /передано в этот чат/);
      assert.match(event.additionalContext, /"reportId":20/);
      assert.match(event.additionalContext, /В 19:00/);
      const unrelated = { ...message(22, recipientId, 'Он ответил?'), messageId: 22 };
      await hooks.runModifyingHook('message:receive', unrelated);
      assert.match(unrelated.additionalContext, /^Существующий контекст/);
      assert.match(unrelated.additionalContext, /В игре в ассоциации/);
      assert.match(unrelated.additionalContext, /играй за свою сторону на победу/);
      assert.match(unrelated.additionalContext, /только сделанный ход, без подсказок/);
      assert.doesNotMatch(unrelated.additionalContext, /В 19:00|reportId/);
    } finally {
      restoreHook();
    }

    assert.equal(forwarder.trackingRequest(request), request);
    assert.equal(forwarder.trackingRequest(message(15, ownerId, 'Какая погода?')), null);
    assert.equal(forwarder.trackingRequest(message(16, ownerId, 'Да')), null);
  } finally {
    await forwarder.stop();
    restore();
    db.close();
  }
});

test('ordinary Telegram turns and autonomous group replies share the Russian style examples', async () => {
  const hooks = { async runModifyingHook() {} };
  const restore = includeTelegramHistory(hooks, { context: chatId => 'history-' + chatId }, { statusContext: async () => '' });
  try {
    let groupPrompt;
    await generateGroupReply(async (_agent, request) => {
      groupPrompt = request.systemPrompt;
      return { message: { stopReason: 'stop' }, text: 'NO_ACTION' };
    }, {}, { conversation: [], profiles: 'profile-of-autonomous-group' });
    for (const isGroup of [false, true]) {
      const event = { isGroup, messageId: 1, chatId: isGroup ? '-123' : '456' };
      await hooks.runModifyingHook('message:receive', event);
      const block = event.additionalContext.split('\n\n').find(part => part.startsWith('Когда отвечаешь по-русски'));
      assert.ok(block);
      assert.equal(block.split('\n— ').length - 1, 6);
      assert.ok(groupPrompt.includes(block));
      assert.ok(event.additionalContext.includes('history-' + event.chatId));
      assert.ok(!event.additionalContext.includes(isGroup ? 'history-456' : 'history--123'));
      assert.ok(!event.additionalContext.includes('profile-of-autonomous-group'));
      assert.doesNotMatch(groupPrompt, /history-(456|-123)/);
    }
  } finally {
    restore();
  }
});

test('group reply generation can vary the style of associations', async () => {
  const expected = {
    text: 'Холодильник на ногах. Всё время на холоде, а ещё и ходит.',
    message: { stopReason: 'stop' },
  };
  const result = await generateGroupReply(async (_agent, request) => {
    assert.match(request.systemPrompt, /В игре в ассоциации/);
    assert.match(request.systemPrompt, /затем одним предложением объясни/);
    assert.match(request.systemPrompt, /Чередуй такие ответы с простыми/);
    assert.match(request.systemPrompt, /В шахматах пиши ход за свой цвет/);
    assert.equal(request.chatImages[0].messageId, 17);
    return expected;
  }, {}, { conversation: [{ text: 'пингвин' }], chatImages: [{ messageId: 17 }] });
  assert.equal(result, expected);
});

test('a group chess move is published directly from the engine', async () => {
  let calls = 0;
  const reply = await generateGroupReply(async (_agent, request) => {
    calls++;
    assert.ok(request.tools.some(tool => tool.name === 'chess_move'));
    return {
      text: 'I can explain the position',
      message: { stopReason: 'toolUse', content: [{ type: 'toolCall', name: 'chess_move', arguments: { color: 'black' } }] },
    };
  }, {}, {
    conversation: [{ text: '2. g4' }],
    chess: {
      tool: { name: 'chess_move' },
      async execute() { return { success: true, data: { text: 'Qh4#' } }; },
      reply(result) { return result.data.text; },
    },
  });
  assert.equal(calls, 1);
  assert.equal(reply.text, 'Qh4#');
});

test('a group expression replaces text when available', async () => {
  const response = {
    text: 'лишний комментарий',
    message: { stopReason: 'toolUse', content: [
      { type: 'toolCall', name: 'group_expression', arguments: { format: 'sticker', mood: 'side_eye' } },
    ] },
  };
  const options = { conversation: [{ text: 'ну да, так и поверил' }] };
  const result = await generateGroupReply(async (_agent, request) => {
    assert.ok(request.tools.some(tool => tool.name === 'group_expression'));
    return response;
  }, {}, { ...options, expressions: true });
  assert.deepEqual(result.expression, { format: 'sticker', mood: 'side_eye' });
  assert.equal(result.text, '');
  await generateGroupReply(async (_agent, request) => {
    assert.ok(!request.tools.some(tool => tool.name === 'group_expression'));
    return response;
  }, {}, options);
  assert.equal(parseGroupExpression({ format: 'sticker', mood: 'unknown' }), undefined);
});

test('a native sticker replies to the exact message without a text follow-up', async () => {
  const peer = new Api.InputPeerChat({ chatId: bigInt(43) });
  const sticker = new Api.Document({
    id: bigInt(123), accessHash: bigInt(456), fileReference: Buffer.from('mock'), date: 1,
    mimeType: 'image/webp', size: bigInt(100), dcId: 1, attributes: [
      new Api.DocumentAttributeSticker({ alt: '🙄', stickerset: new Api.InputStickerSetEmpty() }),
    ],
  });
  const sent = { id: 8, date: 100 };
  const client = {
    async invoke(request) {
      assert.ok(request instanceof Api.messages.GetStickers);
      assert.equal(request.emoticon, '🙄');
      return { stickers: [sticker] };
    },
    async sendFile(target, { file, replyTo }) {
      assert.equal(target, peer);
      assert.equal(replyTo, 7);
      assert.equal(String(file.id.id), '123');
      return sent;
    },
  };
  assert.deepEqual(await deliverGroupExpression(client, peer, 7, { format: 'sticker', mood: 'side_eye' }), {
    message: sent, mediaType: 'sticker',
  });
});

test('reactions use a native emoji and can fall back to an emoji-only reply', async () => {
  const peer = new Api.InputPeerChat({ chatId: bigInt(43) });
  const expression = { format: 'reaction', mood: 'deadpan' };
  const validate = request => {
    assert.ok(request instanceof Api.messages.SendReaction);
    assert.equal(request.msgId, 7);
    assert.equal(request.peer, peer);
    assert.equal(request.reaction[0].emoticon, '🗿');
  };
  assert.deepEqual(await deliverGroupExpression({ invoke: validate }, peer, 7, expression), {});
  const sent = { id: 8, date: 100 };
  const client = {
    async invoke(request) {
      validate(request);
      throw { errorMessage: 'REACTION_INVALID' };
    },
    async sendMessage(target, options) {
      assert.equal(target, peer);
      assert.deepEqual(options, { message: '🗿', replyTo: 7 });
      return sent;
    },
  };
  assert.deepEqual(await deliverGroupExpression(client, peer, 7, expression), { message: sent, text: '🗿' });
});

test('a later answer to another message does not suppress a new image', () => {
  const db = new SQLite(':memory:');
  try {
    db.exec(`
      CREATE TABLE tg_messages (chat_id TEXT, id TEXT, is_from_agent INTEGER, reply_to_id TEXT, timestamp INTEGER);
      INSERT INTO tg_messages VALUES ('-10', '21', 1, '19', 100), ('-20', '21', 1, '20', 101);
    `);
    const findReply = prepareGroupReplyLookup(db);
    assert.equal(findReply('-10', 20, true), undefined);
    assert.equal(findReply('-10', 20, false).timestamp, 100);
    db.exec("INSERT INTO tg_messages VALUES ('-10', '22', 1, '20', 102)");
    assert.equal(findReply('-10', 20, true).timestamp, 102);
  } finally {
    db.close();
  }
});

test('only confirmed outgoing updates enter the journal', async () => {
  const db = new SQLite(':memory:');
  const outbox = createTelegramOutbox(db);
  const peer = new Api.PeerUser({ userId: bigInt(ownerId) });
  const destination = new Api.InputPeerUser({ userId: bigInt(ownerId), accessHash: bigInt(222) });
  const update = (id, out) => new Api.UpdateNewMessage({
    message: new Api.Message({ id, out, peerId: peer, message: `Test ${id}`, date: 50 }),
  });
  const client = { async invoke() { return { updates: [update(8, true), update(9, false)] }; } };
  const restore = outbox.install(client, '10000');
  try {
    await client.invoke(new Api.messages.ForwardMessages({ toPeer: destination, id: [4], randomId: [bigInt(1)] }));
    assert.match(outbox.context(ownerId, 10), /Test 8/);
    assert.doesNotMatch(outbox.context(ownerId, 10), /Test 9/);
    await client.invoke(new Api.messages.SendMessage({ peer: destination, message: 'Scheduled', scheduleDate: 60 }));
    assert.equal(db.prepare('SELECT count(*) AS total FROM teleton_outgoing_messages').get().total, 1);
  } finally {
    restore();
    db.close();
  }
});
