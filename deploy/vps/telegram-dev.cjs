const http = require('node:http');
const { createHash } = require('node:crypto');
const { Api, load } = require('./teleton-group-history.cjs');

const bigInt = load('big-integer');
const { CustomFile } = load('telegram/client/uploads');
const usage = [
  '/dev <задача> — запустить Codex на отдельной копии форка.',
  '/dev статус [номер] — посмотреть результат.',
  '/dev патч <номер> — получить файл с правками.',
].join('\n');
const states = { queued: 'в очереди', running: 'в работе', done: 'выполнена', failed: 'завершилась ошибкой' };

function workerRequest(socketPath, owner, method, path, text) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath, path, method, headers: { 'X-Teleton-Owner': owner },
      signal: AbortSignal.timeout(15_000),
    }, response => {
      response.setEncoding('utf8');
      let raw = '';
      response.on('data', chunk => { raw += chunk; });
      response.once('error', reject);
      response.once('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.once('error', reject);
    request.end(text);
  });
}

function render(job) {
  return [
    `Задача #${job.id} — ${states[job.state]}.`,
    job.summary,
    job.hasPatch ? `Получить изменения — /dev патч ${job.id}` : null,
  ].filter(Boolean).join('\n\n');
}

function installTelegramDev({ bridge, pipeline, admin, getConfig, socketPath, request = workerRequest, pollMs = 5_000 }) {
  const original = pipeline.handleSingleMessage;
  const client = bridge.getClient().getClient();
  const call = (owner, method, path, text) => request(socketPath, owner, method, path, text);
  function getOwner() {
    const config = getConfig();
    const owner = String(config.owner_id ?? '');
    return /^\d+$/.test(owner) && (config.admin_ids ?? []).map(String).includes(owner) ? owner : '';
  }

  const handleAdmin = admin.handleCommand;
  admin.handleCommand = async function (command, chatId, senderId, isGroup) {
    const result = await handleAdmin.call(this, command, chatId, senderId, isGroup);
    const owner = getOwner();
    return command.command === 'help' && owner && !isGroup && String(chatId) === owner && String(senderId) === owner
      ? `${result}\n\n/dev — разработка в форке Teleton. Напиши /dev для примеров.`
      : result;
  };

  pipeline.handleSingleMessage = async function (message) {
    const match = /^\/dev(?:\s+([\s\S]+))?$/i.exec((message.text ?? '').trim());
    if (!match) return original.call(this, message);
    const owner = getOwner();
    if (!owner || message.isGroup || message.isChannel || String(message.senderId) !== owner ||
      String(message.chatId) !== owner) return;
    const reply = text => bridge.sendMessage({ chatId: owner, replyToId: message.id, text });
    const prompt = match[1]?.trim();
    if (!prompt || /^(?:help|помощь)$/iu.test(prompt)) return reply(usage);
    if (!Number.isSafeInteger(message.id) || message.id < 1) return;
    try {
      const patchCommand = /^(?:патч|patch)\s+(\d{1,15})$/iu.exec(prompt);
      if (patchCommand) {
        const { patch } = await call(owner, 'GET', `/jobs/${patchCommand[1]}/patch`);
        if (!patch) return reply('У этой задачи пока нет файла с правками.');
        const contents = Buffer.from(patch);
        const file = new CustomFile(`teleton-${patchCommand[1]}.patch`, contents.length, '', contents);
        await client.sendFile(bigInt(owner), { file, forceDocument: true, replyTo: message.id });
        return;
      }
      const status = /^(?:статус|status)(?:\s+(\d{1,15}))?$/iu.exec(prompt);
      if (status) {
        const job = await call(owner, 'GET', status[1] ? `/jobs/${status[1]}` : '/jobs');
        return reply(job ? render(job) : 'Задача не найдена.');
      }
      if (/^(?:статус|status|патч|patch)(?:\s|$)/iu.test(prompt)) return reply(usage);
      const job = await call(owner, 'POST', `/jobs/${message.id}`, prompt);
      return reply(job?.error ?? (job ? render(job) : 'Не удалось запустить задачу.'));
    } catch (error) {
      console.error('Teleton dev request failed:', error.code || error.name);
      return reply('Служба разработки пока недоступна.');
    }
  };

  async function notify() {
    const owner = getOwner();
    if (!owner) return;
    const job = await call(owner, 'GET', '/notifications');
    if (!job) return;
    const peer = await client.getInputEntity(bigInt(owner));
    const randomId = bigInt(createHash('sha256').update(`teleton-dev:${owner}:${job.id}`).digest().readBigInt64BE().toString());
    try {
      await client.invoke(new Api.messages.SendMessage({ peer, message: render(job), randomId, noWebpage: true }));
    } catch (error) {
      if (error.errorMessage !== 'RANDOM_ID_DUPLICATE') throw error;
    }
    await call(owner, 'POST', `/jobs/${job.id}/notified`);
  }
  let running;
  let lastError;
  const timer = setInterval(() => {
    if (running) return;
    running = notify().then(() => { lastError = undefined; }).catch(error => {
      const kind = error.code || error.name;
      if (lastError !== kind) console.error('Teleton dev notification failed:', kind);
      lastError = kind;
    }).finally(() => { running = undefined; });
  }, pollMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    pipeline.handleSingleMessage = original;
    admin.handleCommand = handleAdmin;
    await running;
  };
}

module.exports = { installTelegramDev, workerRequest };
