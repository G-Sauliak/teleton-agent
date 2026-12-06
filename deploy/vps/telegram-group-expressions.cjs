const { Api } = require('./teleton-group-history.cjs');

const moods = Object.freeze({
  deadpan: { reaction: '🗿', sticker: '😑' },
  side_eye: { reaction: '👀', sticker: '🙄' },
  cheeky: { reaction: '👀', sticker: '😏' },
  absurd: { reaction: '🤡', sticker: '🤡' },
  amused: { reaction: '🤣', sticker: '🤣' },
});

const groupExpressionTool = {
  name: 'group_expression',
  description: 'Вместо текстовой реплики выбери один стикер или эмодзи-реакцию на последнюю свежую шутку. ' +
    'Подходит для лёгкой иронии, абсурда, дружеского подкола. ' +
    'deadpan — невозмутимое лицо, side_eye — скептический взгляд, cheeky — ухмылка, ' +
    'absurd — абсурд, amused — смех. Обращай иронию на шутку или ситуацию.',
  parameters: {
    type: 'object',
    properties: {
      format: { type: 'string', enum: ['sticker', 'reaction'] },
      mood: { type: 'string', enum: Object.keys(moods) },
    },
    required: ['format', 'mood'],
    additionalProperties: false,
  },
};

function parseGroupExpression(args) {
  if (!args || !['sticker', 'reaction'].includes(args.format) || !Object.hasOwn(moods, args.mood)) return;
  return { format: args.format, mood: args.mood };
}

async function findSticker(client, emoji) {
  const found = await client.invoke(new Api.messages.GetStickers({ emoticon: emoji, hash: 0n }));
  const matches = (found.stickers ?? []).filter(document => document instanceof Api.Document &&
    document.attributes.some(attribute => attribute instanceof Api.DocumentAttributeSticker &&
      !attribute.mask && attribute.alt === emoji));
  const candidates = matches.slice(0, 5);
  return candidates[Math.floor(Math.random() * candidates.length)];
}

function errorCode(error) {
  return error.errorMessage ?? error.code;
}

const stickerUnavailable = new Set([
  'CHAT_SEND_STICKERS_FORBIDDEN', 'CHAT_SEND_MEDIA_FORBIDDEN',
  'STICKERSET_INVALID', 'STICKER_INVALID', 'FILE_REFERENCE_EXPIRED', 'FILE_REFERENCE_INVALID',
]);
const reactionUnavailable = new Set([
  'REACTION_INVALID', 'REACTIONS_DISABLED', 'REACTIONS_TOO_MANY', 'PREMIUM_ACCOUNT_REQUIRED',
]);

async function deliverGroupExpression(client, peer, replyTo, expression) {
  const mood = moods[expression.mood];
  if (expression.format === 'sticker') {
    const sticker = await findSticker(client, mood.sticker).catch(() => undefined);
    if (sticker) {
      const file = new Api.InputMediaDocument({ id: new Api.InputDocument({
        id: sticker.id, accessHash: sticker.accessHash, fileReference: sticker.fileReference,
      }) });
      try {
        const message = await client.sendFile(peer, { file, replyTo });
        return { message, mediaType: 'sticker' };
      } catch (error) {
        if (!stickerUnavailable.has(errorCode(error))) throw error;
      }
    }
  }
  try {
    await client.invoke(new Api.messages.SendReaction({
      peer, msgId: replyTo, reaction: [new Api.ReactionEmoji({ emoticon: mood.reaction })],
    }));
    return {};
  } catch (error) {
    if (!reactionUnavailable.has(errorCode(error))) throw error;
  }
  const message = await client.sendMessage(peer, { message: mood.reaction, replyTo });
  return { message, text: mood.reaction };
}

module.exports = { groupExpressionTool, parseGroupExpression, deliverGroupExpression };
