const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');

process.env.TELETON_PACKAGE_ROOT ??= path.resolve(__dirname, '../..');
const { installTelegramDev, workerRequest } = require('./telegram-dev.cjs');
const { createDevWorker } = require('./teleton-dev-worker.cjs');

test('only the owner can submit a development job and receives its result', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'teleton-dev-'));
  const socketPath = path.join(directory, 'worker.sock');
  let authorized = false;
  const executions = [];
  const notifications = [];
  const worker = createDevWorker({
    directory,
    hasLogin: () => authorized,
    async executeJob(job) {
      executions.push(job);
      return { summary: 'Test passed.', patch: 'diff --git a/test b/test' };
    },
  });
  worker.server.listen(socketPath);
  await once(worker.server, 'listening');
  const ordinary = [];
  const replies = [];
  const pipeline = { handleSingleMessage: message => ordinary.push(message) };
  const admin = { async handleCommand() { return 'Available commands'; } };
  const client = {
    async getInputEntity() { return {}; },
    async invoke(request) { notifications.push(request.message); },
  };
  const restore = installTelegramDev({
    bridge: { getClient: () => ({ getClient: () => client }), sendMessage: message => replies.push(message.text) },
    pipeline, admin, getConfig: () => ({ owner_id: 10001, admin_ids: [10001, 10002] }), socketPath, pollMs: 20,
  });
  const message = { id: 21, senderId: 10001, chatId: '10001', text: '/dev Add a test' };
  try {
    await pipeline.handleSingleMessage({ ...message, senderId: 10002, chatId: '10002' });
    await pipeline.handleSingleMessage({ ...message, chatId: '-1001', isGroup: true });
    assert.deepEqual(replies, []);
    assert.deepEqual(executions, []);
    await pipeline.handleSingleMessage({ ...message, text: '/ping' });
    assert.equal(ordinary.length, 1);
    await pipeline.handleSingleMessage({ ...message, text: '/dev' });
    assert.match(replies.pop(), /\/dev статус/);
    assert.match(await admin.handleCommand({ command: 'help' }, '10001', 10001, false), /\/dev/);
    assert.doesNotMatch(await admin.handleCommand({ command: 'help' }, '-1001', 10001, true), /\/dev/);
    await pipeline.handleSingleMessage(message);
    assert.match(replies.pop(), /не авторизован/);
    authorized = true;
    await pipeline.handleSingleMessage(message);
    await pipeline.handleSingleMessage(message);
    assert.equal(executions.length, 1);
    assert.equal(executions[0].prompt, 'Add a test');
    await pipeline.handleSingleMessage({ ...message, text: '/dev статус 21' });
    assert.match(replies.pop(), /Test passed/);
    const otherOwner = await workerRequest(socketPath, '10002', 'GET', '/jobs/21');
    assert.equal(otherOwner, null);
    const otherPatch = await workerRequest(socketPath, '10002', 'GET', '/jobs/21/patch');
    assert.deepEqual(otherPatch, { patch: null });
    const ownerPatch = await workerRequest(socketPath, '10001', 'GET', '/jobs/21/patch');
    assert.match(ownerPatch.patch, /diff --git/);
    for (let attempt = 0; attempt < 20; attempt++) {
      if (await workerRequest(socketPath, '10001', 'GET', '/notifications') === null) break;
      await delay(25);
    }
    assert.equal(notifications.length, 1);
    assert.match(notifications[0], /Test passed/);
    assert.equal(await workerRequest(socketPath, '10001', 'GET', '/notifications'), null);
  } finally {
    await restore();
    await new Promise(resolve => worker.server.close(resolve));
    await worker.stop();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
