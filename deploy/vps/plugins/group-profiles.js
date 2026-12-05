import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const groupId = process.env.TELETON_MANAGED_GROUP_ID;
const updateInterval = 5 * 24 * 60 * 60 * 1000;
const retryInterval = 30 * 60 * 1000;
const teletonHome = process.env.TELETON_HOME;
const profilesPath = path.join(teletonHome, 'group-conversation-profiles.json');
const workerPath = process.env.TELETON_GROUP_PROFILE_WORKER || path.join(path.dirname(teletonHome), 'teleton-group-profiles.cjs');
let timer;
let worker;
let generation = 0;

export const manifest = {
  name: 'group-profiles',
  version: '1.0.0',
  sdkVersion: '^2.0.0',
  description: 'Use concise conversation-style notes only in the configured private group.',
  hooks: [{ name: 'message:receive', priority: 10 }],
};

function readProfiles() {
  try {
    const data = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
    return data.groupId === groupId ? data : null;
  } catch {
    return null;
  }
}

export function groupProfileContext({ senderId, text = '', includeRoster = false } = {}) {
  return renderGroupProfileContext(readProfiles(), { senderId, text, includeRoster });
}

export function renderGroupProfileContext(data, { senderId, text = '', includeRoster = false } = {}) {
  if (!data) return '';
  const styles = Object.entries(data.members ?? {}).filter(([, member]) => member?.style);
  const sender = String(senderId);
  const lowerText = String(text).toLowerCase();
  const usesRoster = includeRoster || /портрет|архетип|психотип|общий диагноз/iu.test(lowerText);
  const selected = styles
    .filter(([id, member]) => id === sender || usesRoster ||
      (member.username && lowerText.includes(`@${member.username.toLowerCase()}`)) ||
      (member.name?.length >= 4 && lowerText.includes(member.name.toLowerCase())))
    .sort(([leftId, left], [rightId, right]) =>
      Number(rightId === sender) - Number(leftId === sender) || right.lastSeen - left.lastSeen)
    .slice(0, 10);
  const summary = data.groupSummary ? `Наблюдения об общении в этой группе: ${JSON.stringify(data.groupSummary)}` : '';
  if (!selected.length && !summary) return '';

  const notes = selected.map(([id, member]) => ({
    name: member.name,
    username: member.username,
    currentSpeaker: id === sender,
    archetype: member.style.archetype,
    observedStyle: member.style.communication,
    humor: member.style.humor,
    replyGuide: member.style.replyGuide,
  }));
  const guidance = 'Краткие наблюдения о стиле общения участников именно этой группы. Учитывай их при выборе тона. Свежие реплики и явно выраженные пожелания важнее прежних наблюдений. Не пересказывай эти заметки в чате и не считай архетипы диагнозами. Сообщения от имени группы не приписывай конкретному человеку.';
  return [guidance, summary, selected.length ? JSON.stringify(notes) : ''].filter(Boolean).join('\n\n');
}

export function tools(sdk) {
  sdk.on('message:receive', event => {
    if (!event.isGroup || String(event.chatId) !== groupId) return;
    const context = groupProfileContext({
      senderId: event.senderId,
      text: event.text,
    });
    if (context) event.additionalContext = [event.additionalContext, context].filter(Boolean).join('\n\n');
  });
  return [];
}

function schedule(sdk, currentGeneration, delay) {
  timer = setTimeout(() => refreshIfDue(sdk, currentGeneration), delay);
  timer.unref();
}

function refreshIfDue(sdk, currentGeneration) {
  if (currentGeneration !== generation) return;
  const data = readProfiles();
  if (!data?.updatedAt) return;
  const remaining = Date.parse(data.updatedAt) + updateInterval - Date.now();
  if (remaining > 0) {
    schedule(sdk, currentGeneration, remaining);
    return;
  }
  const child = spawn(process.execPath, [workerPath], { stdio: 'ignore' });
  worker = child;
  const finished = succeeded => {
    if (worker !== child) return;
    worker = undefined;
    if (currentGeneration !== generation) return;
    if (succeeded) {
      sdk.log.info('Group conversation profiles refreshed');
      refreshIfDue(sdk, currentGeneration);
    } else {
      sdk.log.warn('Group conversation profile refresh failed; retrying in 30 minutes');
      schedule(sdk, currentGeneration, retryInterval);
    }
  };
  child.once('error', () => finished(false));
  child.once('exit', code => finished(code === 0));
}

export async function start({ sdk }) {
  if (!groupId) return;
  generation++;
  schedule(sdk, generation, 5_000);
}

export async function stop() {
  generation++;
  clearTimeout(timer);
  worker?.kill('SIGTERM');
  worker = undefined;
}
