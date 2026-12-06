import type { ToolContext } from "./tools/types.js";

const currentChatTools = new Set([
  "telegram_get_history",
  "telegram_search_messages",
  "telegram_get_chat_info",
  "telegram_get_participants",
  "telegram_mark_as_read",
  "telegram_send_message",
  "telegram_edit_message",
  "telegram_quote_reply",
  "telegram_react",
  "telegram_send_dice",
  "telegram_create_poll",
  "telegram_create_quiz",
  "telegram_transcribe_audio",
  "vision_analyze",
]);

const publicOrSessionTools = new Set([
  "public_weather",
  "public_web_search",
  "public_web_read",
  "web_search",
  "tool_search",
  "tool_result_read",
  "chess_move",
  "telegram_reminder",
  "telegram_group_reminder",
]);

export function chatIsolationEnabled(): boolean {
  return process.env.TELETON_ISOLATE_CHAT_CONTEXT === "true";
}

export function chatSessionKey(chatId: string, sessionKey?: string): string {
  if (!chatIsolationEnabled()) return sessionKey ?? chatId;
  return `chat-isolated-v1:${JSON.stringify([chatId, sessionKey ?? chatId])}`;
}

export function chatToolAvailable(name: string): boolean {
  return currentChatTools.has(name) || publicOrSessionTools.has(name);
}

export function chatToolDenial(name: string, value: unknown, context: ToolContext): string | null {
  if (!currentChatTools.has(name)) return null;
  if (!value || typeof value !== "object") return "Current chat is required.";
  const args = value as { chatId?: string; filePath?: string; rich?: { attachments?: unknown[] } };
  if (args.filePath || args.rich?.attachments?.length) {
    return "Shared workspace files are unavailable in this chat.";
  }
  if (
    args.chatId === context.chatId ||
    (args.chatId === undefined && name === "telegram_send_message")
  ) {
    return null;
  }
  if (
    name === "telegram_send_message" &&
    !context.isGroup &&
    args.chatId &&
    args.chatId === context.authorizedQuestionRecipient
  ) {
    return null;
  }
  return "Telegram tools can only use the current chat.";
}
