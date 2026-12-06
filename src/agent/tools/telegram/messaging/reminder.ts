import { Type, type Static } from "@sinclair/typebox";
import { Api, utils } from "telegram";
import { TELEGRAM_MAX_MESSAGE_LENGTH } from "../../../../constants/limits.js";
import { getClient, mapTelegramError } from "../../../../sdk/telegram-utils.js";
import { toLong } from "../../../../utils/gramjs-bigint.js";
import type { Tool, ToolExecutor, ToolResult } from "../../types.js";
import { sendTelegramScheduledText } from "./schedule-message.js";

const reminderPrefix = "🔔 Напоминание: ";
// Telegram sends immediately when schedule_date is less than ten seconds away.
const minimumDelay = 10;
const sendWhenOnline = 0x7ffffffe;
const explicitDate = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/;
const reminderFields = {
  text: Type.Optional(
    Type.String({ maxLength: TELEGRAM_MAX_MESSAGE_LENGTH - reminderPrefix.length })
  ),
  delaySeconds: Type.Optional(
    Type.Integer({
      minimum: minimumDelay,
      description: "For 'in N minutes/hours', use the relative delay in seconds.",
    })
  ),
  scheduledFor: Type.Optional(
    Type.String({
      description:
        "For a calendar time, use an ISO 8601 date with a UTC offset or Z. Use either this or delaySeconds.",
    })
  ),
};
const groupParameters = Type.Object(reminderFields);
const parameters = Type.Object({
  action: Type.Union([Type.Literal("create"), Type.Literal("list"), Type.Literal("cancel")]),
  ...reminderFields,
  reminderId: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: "ID from a previous list or create result. Required for cancel.",
    })
  ),
});

export const telegramReminderTool: Tool<typeof parameters> = {
  name: "telegram_reminder",
  description:
    "Create, list, or cancel one-time reminders for the person in this private Telegram chat. " +
    "Use this for explicit reminder requests (e.g. «напомни завтра в 9», «покажи напоминания», «отмени напоминание»). " +
    "Ask for the time or reminder text if missing. List before cancelling by text and clarify ambiguous matches. " +
    "Confirm creation or cancellation only on success. Telegram delivers the reminder even if the agent is offline.",
  parameters,
};

export const telegramGroupReminderTool: Tool<typeof groupParameters> = {
  name: "telegram_group_reminder",
  description:
    "Schedule a one-time reminder as a message in this Telegram group. Use only when the current " +
    "speaker directly asks you to remind them or the group. Ask what and when if either is missing. " +
    "The reminder is posted here for the group. Confirm only after the tool succeeds.",
  parameters: groupParameters,
};

function isReminder(message: Api.TypeMessage): message is Api.Message {
  return (
    message instanceof Api.Message && !!message.out && message.message.startsWith(reminderPrefix)
  );
}

function describeReminder(message: Api.Message) {
  return {
    reminderId: message.id,
    text: message.message.slice(reminderPrefix.length),
    scheduledFor: new Date(message.date * 1000).toISOString(),
  };
}

function parseCalendarTime(value: string): number {
  const timestamp = explicitDate.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp)) return NaN;
  const day = value.slice(0, 10);
  const roundTripDay = new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10);
  return day === roundTripDay ? Math.floor(timestamp / 1000) : NaN;
}

async function queueReminder(
  client: ReturnType<typeof getClient>,
  peer: Api.TypeInputPeer,
  params: Static<typeof groupParameters>
): Promise<ToolResult> {
  const text = params.text?.trim();
  if (!text) return { success: false, error: "Specify what to be reminded about." };
  const { scheduledFor, delaySeconds } = params;
  if ((scheduledFor === undefined) === (delaySeconds === undefined)) {
    return { success: false, error: "Specify either a time or a relative delay." };
  }
  const now = Math.ceil(Date.now() / 1000);
  const scheduleDate =
    delaySeconds === undefined ? parseCalendarTime(scheduledFor ?? "") : now + delaySeconds;
  if (
    !Number.isFinite(scheduleDate) ||
    scheduleDate < now + minimumDelay ||
    scheduleDate >= sendWhenOnline
  ) {
    return { success: false, error: "Specify a valid time at least ten seconds in the future." };
  }
  const result = await sendTelegramScheduledText(client, peer, reminderPrefix + text, scheduleDate);
  const update =
    "updates" in result &&
    result.updates.find((item) => item instanceof Api.UpdateNewScheduledMessage);
  if (!update || !(update.message instanceof Api.Message)) {
    return {
      success: false,
      error: "Telegram did not confirm the reminder. Do not retry automatically.",
    };
  }
  return { success: true, data: describeReminder(update.message) };
}

export const telegramGroupReminderExecutor: ToolExecutor<Static<typeof groupParameters>> = async (
  params,
  context
) => {
  const peer = context.groupReminderPeer;
  if (
    !context.isGroup ||
    context.isGuest ||
    (!(peer instanceof Api.PeerChat) && !(peer instanceof Api.PeerChannel)) ||
    utils.getPeerId(peer) !== context.chatId
  ) {
    return {
      success: false,
      error: "Address the agent directly in the group that should receive the reminder.",
    };
  }
  try {
    const client = getClient(context.bridge);
    return await queueReminder(client, await client.getInputEntity(peer), params);
  } catch (error) {
    return mapTelegramError(error);
  }
};

export const telegramReminderExecutor: ToolExecutor<Static<typeof parameters>> = async (
  params,
  context
) => {
  if (
    context.isGroup ||
    context.isGuest ||
    context.senderId <= 0 ||
    context.chatId !== String(context.senderId)
  ) {
    return { success: false, error: "Reminders are available in the requester's private chat." };
  }

  try {
    const client = getClient(context.bridge);
    const peer = await client.getInputEntity(
      new Api.PeerUser({ userId: toLong(context.senderId) })
    );
    switch (params.action) {
      case "create":
        return await queueReminder(client, peer, params);
      case "list": {
        const result = await client.invoke(
          new Api.messages.GetScheduledHistory({ peer, hash: toLong(0) })
        );
        const messages = "messages" in result ? result.messages.filter(isReminder) : [];
        return {
          success: true,
          data: { reminders: messages.sort((a, b) => a.date - b.date).map(describeReminder) },
        };
      }
      case "cancel": {
        const id = params.reminderId;
        if (id === undefined)
          return { success: false, error: "Specify the reminder ID from the list." };
        const pending = await client.invoke(
          new Api.messages.GetScheduledMessages({ peer, id: [id] })
        );
        if (
          !("messages" in pending) ||
          !pending.messages.some((message) => message.id === id && isReminder(message))
        ) {
          return { success: false, error: "That reminder is no longer pending in this chat." };
        }
        const result = await client.invoke(
          new Api.messages.DeleteScheduledMessages({ peer, id: [id] })
        );
        const cancelled =
          "updates" in result &&
          result.updates.some(
            (update) =>
              update instanceof Api.UpdateDeleteScheduledMessages &&
              update.messages.includes(id) &&
              !update.sentMessages?.length
          );
        if (!cancelled)
          return { success: false, error: "Telegram did not confirm the cancellation." };
        return { success: true, data: { cancelledReminderId: id } };
      }
    }
  } catch (error) {
    return mapTelegramError(error);
  }
};
