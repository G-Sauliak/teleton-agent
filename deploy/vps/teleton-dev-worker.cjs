const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');

const exec = promisify(execFile);
const git = '/usr/bin/git';
const codex = '/usr/local/bin/codex';
const npm = '/usr/local/bin/npm';
const missingLogin = 'Codex для разработки ещё не авторизован. Нужен отдельный вход на VPS.';
const maxPatchBytes = 2 * 1024 * 1024;
const instructions = `Работай в текущей копии репозитория Teleton. Выполни задачу владельца,
запусти подходящие тесты и перечисли их результаты. Если ничего менять не нужно, объясни почему.
Оставь правки в рабочей копии для проверки. Публикация, деплой и доступ к переписке не входят в эту задачу.

Задача владельца:
`;

function runCodex(cwd, summaryPath, prompt) {
  return new Promise((resolve, reject) => {
    const child = spawn(codex, [
      '-a', 'never', 'exec', '--sandbox', 'workspace-write', '--ephemeral', '--ignore-user-config',
      '--output-last-message', summaryPath, '-',
    ], { cwd, stdio: ['pipe', 'ignore', 'ignore'], signal: AbortSignal.timeout(20 * 60_000) });
    child.stdin.on('error', () => {});
    child.stdin.end(instructions + prompt);
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('CODEX_FAILED')));
  });
}

async function develop({ directory, repository, branch }, job) {
  const temporary = await fs.mkdtemp(path.join(directory, 'checkout-'));
  const checkout = path.join(temporary, 'repo');
  const summaryPath = path.join(temporary, 'summary.txt');
  const gitOptions = { cwd: checkout, timeout: 60_000, maxBuffer: maxPatchBytes };
  try {
    await exec(git, ['clone', '--quiet', '--depth=1', '--branch', branch, '--', repository, checkout], { timeout: 120_000 });
    await exec(git, ['switch', '--quiet', '-c', `telegram-dev/${job.id}`], gitOptions);
    const { stdout: base } = await exec(git, ['rev-parse', 'HEAD'], gitOptions);
    const dependencyOptions = { timeout: 5 * 60_000, maxBuffer: maxPatchBytes };
    const dependencyStatus = await Promise.all([
      exec(npm, ['ci', '--no-audit', '--no-fund'], { ...dependencyOptions, cwd: checkout }),
      exec(npm, ['ci', '--no-audit', '--no-fund'], { ...dependencyOptions, cwd: path.join(checkout, 'web') }),
    ].map(result => result.then(() => true, () => false)));
    await runCodex(checkout, summaryPath, job.prompt);
    const summary = (await fs.readFile(summaryPath, 'utf8')).trim().slice(0, 3_200);
    await exec(git, ['add', '--all'], gitOptions);
    const diffArgs = ['diff', '--cached', base.trim()];
    const check = await exec(git, [...diffArgs, '--check'], gitOptions).then(() => true, () => false);
    const { stdout: patch } = await exec(git, [...diffArgs, '--binary', '--no-ext-diff', '--no-textconv'], gitOptions);
    const notes = [
      dependencyStatus.every(Boolean) ? null : 'Установка части зависимостей завершилась ошибкой.',
      check ? 'git diff --check прошёл.' : 'git diff --check нашёл замечания.',
    ].filter(Boolean);
    return { summary: [...notes, summary].filter(Boolean).join('\n\n'), patch };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

function createDevWorker(options) {
  const db = new DatabaseSync(path.join(options.directory, 'jobs.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS jobs (
      owner TEXT NOT NULL, id INTEGER NOT NULL, prompt TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', notified INTEGER NOT NULL DEFAULT 0,
      summary TEXT, patch TEXT, PRIMARY KEY(owner, id)
    );
    UPDATE jobs SET state = 'failed', summary = 'Выполнение прервалось при перезапуске. Можно повторить задачу.'
    WHERE state = 'running';
  `);
  const find = db.prepare('SELECT * FROM jobs WHERE owner = ? AND id = ?');
  const latest = db.prepare('SELECT * FROM jobs WHERE owner = ? ORDER BY id DESC LIMIT 1');
  const next = db.prepare("SELECT * FROM jobs WHERE state = 'queued' ORDER BY id LIMIT 1");
  const insert = db.prepare('INSERT OR IGNORE INTO jobs(owner, id, prompt) VALUES (?, ?, ?)');
  const finish = db.prepare('UPDATE jobs SET state = ?, summary = ?, patch = ? WHERE owner = ? AND id = ?');
  const markRunning = db.prepare("UPDATE jobs SET state = 'running' WHERE owner = ? AND id = ?");
  const pendingNotification = db.prepare(`SELECT * FROM jobs WHERE owner = ? AND notified = 0
    AND state IN ('done', 'failed') ORDER BY id LIMIT 1`);
  const markNotified = db.prepare('UPDATE jobs SET notified = 1 WHERE owner = ? AND id = ?');
  const hasLogin = options.hasLogin ?? (() => exec(codex, ['login', 'status'], { timeout: 10_000 }).then(() => true, () => false));
  const executeJob = options.executeJob ?? (job => develop(options, job));
  let running;

  function start() {
    if (running) return;
    running = (async () => {
      for (let job; (job = next.get());) {
        markRunning.run(job.owner, job.id);
        try {
          const result = await executeJob(job);
          finish.run('done', result.summary, result.patch || null, job.owner, job.id);
        } catch (error) {
          console.error('Teleton dev job failed:', error.code || error.name);
          finish.run('failed', 'Codex не завершил задачу. Можно повторить запрос.', null, job.owner, job.id);
        }
      }
    })().finally(() => { running = undefined; if (next.get()) start(); });
  }

  function status(job) {
    return job ? { id: job.id, state: job.state, summary: job.summary, hasPatch: !!job.patch } : null;
  }

  async function route(request, response) {
    const send = (code, payload) => {
      response.writeHead(code, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(payload));
    };
    const owner = request.headers['x-teleton-owner'];
    if (typeof owner !== 'string' || !/^\d{1,20}$/.test(owner)) return send(403, {});
    const method = request.method;
    const url = request.url;
    if (method === 'GET' && url === '/jobs') return send(200, status(latest.get(owner)));
    if (method === 'GET' && url === '/notifications') return send(200, status(pendingNotification.get(owner)));
    const match = /^\/jobs\/(\d{1,15})(?:\/(patch|notified))?$/.exec(url);
    if (!match) return send(404, {});
    const id = Number(match[1]);
    const operation = match[2];
    const existing = find.get(owner, id);
    if (method === 'GET' && !operation) return send(200, status(existing));
    if (method === 'GET' && operation === 'patch') return send(200, { patch: existing?.patch ?? null });
    if (method === 'POST' && operation === 'notified') {
      markNotified.run(owner, id);
      return send(200, {});
    }
    if (method !== 'POST' || operation) return send(404, {});
    if (existing) return send(200, status(existing));
    let prompt = '';
    request.setEncoding('utf8');
    for await (const chunk of request) {
      prompt += chunk;
      if (prompt.length > 4_096) return send(413, { error: 'Сократи задачу до 4096 символов.' });
    }
    if (!prompt.trim()) return send(400, { error: 'Укажи задачу для Codex.' });
    if (!await hasLogin()) return send(503, { error: missingLogin });
    insert.run(owner, id, prompt);
    start();
    return send(200, status(find.get(owner, id)));
  }

  const server = http.createServer((request, response) => {
    void route(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  start();
  return { server, async stop() { await running; db.close(); } };
}

if (require.main === module) {
  const worker = createDevWorker({
    directory: process.env.STATE_DIRECTORY,
    repository: process.env.TELETON_DEV_REPOSITORY,
    branch: process.env.TELETON_DEV_BRANCH,
  });
  worker.server.listen({ fd: 3 });
}

module.exports = { createDevWorker };
