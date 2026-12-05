const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const teletonPackageRoot = process.env.TELETON_PACKAGE_ROOT || '/opt/teleton/node_modules/teleton';
const load = createRequire(path.join(teletonPackageRoot, 'package.json'));
const { TelegramClient, Api } = load('telegram');
const { StringSession } = load('telegram/sessions');
const { Logger, LogLevel } = load('telegram/extensions/Logger');
const yaml = load('yaml');

const teletonHome = process.env.TELETON_HOME || path.join(__dirname, 'teleton-data');
const teletonEntry = path.join(teletonPackageRoot, 'dist', 'index.js');
const configuredGroup = Number(process.env.TELETON_MANAGED_GROUP_ID);
const groupId = Number.isSafeInteger(configuredGroup) && configuredGroup < 0 ? configuredGroup : null;

async function loadTeleton() {
  const entry = await import(pathToFileURL(teletonEntry).href);
  if (typeof entry.chatWithContext === 'function') return entry;
  const publishedModule = path.join(teletonPackageRoot, 'dist', 'chunk-BMCIJTEE.js');
  const { chatWithContext } = await import(pathToFileURL(publishedModule).href);
  return { ...entry, chatWithContext };
}

function readConfig() {
  return yaml.parse(fs.readFileSync(path.join(teletonHome, 'config.yaml'), 'utf8'));
}

async function withTelegramClient(action) {
  const { telegram } = readConfig();
  const sessionPath = fs.realpathSync(telegram.session_path);
  if (!sessionPath.startsWith(fs.realpathSync(teletonHome) + path.sep)) throw new Error('Unexpected Teleton session path');

  const client = new TelegramClient(
    new StringSession(fs.readFileSync(sessionPath, 'utf8').trim()),
    telegram.api_id,
    telegram.api_hash,
    {
      baseLogger: new Logger(LogLevel.NONE),
      connectionRetries: 1,
      requestRetries: 1,
      autoReconnect: false,
      floodSleepThreshold: 0,
    },
  );

  try {
    await client.connect();
    return await action(client);
  } finally {
    await client.disconnect();
  }
}

async function withGroupClient(action) {
  const { telegram } = readConfig();
  if (groupId === null || telegram.group_policy !== 'allowlist' || !telegram.group_allow_from?.includes(groupId)) {
    throw new Error('The group is not allowed in Teleton');
  }
  return withTelegramClient(async client => action(client, await client.getInputEntity(groupId)));
}

module.exports = { Api, groupId, load, loadTeleton, readConfig, teletonHome, teletonPackageRoot, withGroupClient, withTelegramClient };
