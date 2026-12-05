import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const authPath = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json');
const refreshWindowSeconds = 48 * 60 * 60;

async function refreshThroughCodex() {
  const child = spawn('/usr/local/bin/codex', [
    '-c', 'cli_auth_credentials_store=file',
    'app-server', '--listen', 'stdio://',
  ], { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const send = request => child.stdin.write(JSON.stringify(request) + '\n');

  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.stdin.once('error', reject);
      lines.once('close', () => reject(new Error('Codex ended before refreshing its credentials.')));
      lines.on('line', line => {
        try {
          const message = JSON.parse(line);
          if (message.id !== 1 && message.id !== 2) return;
          if (message.error) throw new Error('Codex rejected the credential refresh.');
          if (message.id === 1) {
            send({ method: 'initialized' });
            send({ id: 2, method: 'account/read', params: { refreshToken: true } });
          } else if (message.result?.account?.type === 'chatgpt') {
            resolve();
          } else {
            throw new Error('The Teleton Codex account requires sign-in.');
          }
        } catch (error) {
          reject(error);
        }
      });
      send({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'teleton', title: 'Teleton', version: '1.0.0' },
          capabilities: null,
        },
      });
    });
  } finally {
    lines.close();
    child.kill();
  }
}

const { tokens } = JSON.parse(await readFile(authPath, 'utf8'));
if (!tokens?.refresh_token) throw new Error('Managed Codex sign-in is required.');
const { exp } = JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url'));
if (!Number.isFinite(exp)) throw new Error('Codex access token has no expiration time.');
if (process.argv.includes('--now') || exp - Date.now() / 1000 < refreshWindowSeconds) {
  await refreshThroughCodex();
  console.log('Codex credentials refreshed.');
}
