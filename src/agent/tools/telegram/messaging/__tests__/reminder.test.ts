import { Api } from "telegram";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCall } from "@earendil-works/pi-ai";
import { toLong } from "../../../../../utils/gramjs-bigint.js";
import { registerAllTools } from "../../../register-all.js";
import { ToolRegistry } from "../../../registry.js";
import type { ToolContext } from "../../../types.js";
import { telegramReminderTool } from "../reminder.js";

const clock = new Date("2026-12-06T09:00:00Z");
const peerId = new Api.PeerUser({ userId: toLong(42) });
const getInputEntity = vi.fn();
const invoke = vi.fn();

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    bridge: {
      getMode: () => "user",
      getClient: () => ({ getClient: () => ({ getInputEntity, invoke }) }),
    },
    chatId: "42",
    senderId: 42,
    isGroup: false,
    ...overrides,
  } as unknown as ToolContext;
}

function scheduledMessage(id: number, message: string, date = 1796551200) {
  return new Api.Message({ id, message, date, out: true, peerId });
}

function registry() {
  const tools = new ToolRegistry("user");
  tools.setAdminIds([42]);
  registerAllTools(tools);
  return tools;
}

function execute(args: ToolCall["arguments"], toolContext = context()) {
  return registry().execute(
    { type: "toolCall", id: "reminder-test", name: telegramReminderTool.name, arguments: args },
    toolContext
  );
}

describe("private Telegram reminders", () => {
  beforeEach(() => {
    vi.stubEnv("TELETON_ISOLATE_CHAT_CONTEXT", "true");
    vi.spyOn(Date, "now").mockReturnValue(clock.getTime());
    getInputEntity
      .mockReset()
      .mockResolvedValue(new Api.InputPeerUser({ userId: toLong(42), accessHash: toLong(1) }));
    invoke.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("exposes the core tool only to a private Telegram admin and rejects another peer", async () => {
    const tools = registry();
    const names = (isGroup: boolean, admin: boolean) =>
      tools.getCoreTools(isGroup, "42", admin, admin ? 42 : 43).map((tool) => tool.name);
    expect(names(false, true)).toContain(telegramReminderTool.name);
    expect(names(false, false)).not.toContain(telegramReminderTool.name);
    expect(names(true, true)).not.toContain(telegramReminderTool.name);
    expect(await execute({ action: "list" }, context({ chatId: "43" }))).toMatchObject({
      success: false,
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("queues a relative reminder and confirms the real schedule ID", async () => {
    const date = clock.getTime() / 1000 + 600;
    invoke.mockResolvedValue({
      updates: [
        new Api.UpdateNewScheduledMessage({
          message: scheduledMessage(55, "🔔 Напоминание: чай", date),
        }),
      ],
    });
    expect(await execute({ action: "create", text: "чай", delaySeconds: 600 })).toEqual({
      success: true,
      data: { reminderId: 55, text: "чай", scheduledFor: "2026-12-06T09:10:00.000Z" },
    });
    expect(getInputEntity).toHaveBeenCalledWith(peerId);
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        className: "messages.SendMessage",
        scheduleDate: date,
        message: "🔔 Напоминание: чай",
      })
    );
  });

  it("checks calendar time with an explicit offset and requires a queue confirmation", async () => {
    invoke.mockResolvedValue({ updates: [] });
    expect(
      await execute({ action: "create", text: "чай", scheduledFor: "2026-12-06T10:00:05+01:00" })
    ).toMatchObject({ success: false });
    expect(
      await execute({ action: "create", text: "чай", scheduledFor: "2026-12-06T10:01:00" })
    ).toMatchObject({ success: false });
    expect(
      await execute({ action: "create", text: "чай", scheduledFor: "2027-02-29T10:01:00+01:00" })
    ).toMatchObject({ success: false });
    expect(invoke).not.toHaveBeenCalled();
    expect(
      await execute({ action: "create", text: "чай", scheduledFor: "2026-12-06T10:01:00+01:00" })
    ).toMatchObject({ success: false });
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleDate: clock.getTime() / 1000 + 60,
      })
    );
  });

  it("lists and cancels reminders without exposing or deleting other scheduled messages", async () => {
    const reminder = scheduledMessage(55, "🔔 Напоминание: чай");
    const scheduledDraft = scheduledMessage(56, "ordinary scheduled message");
    invoke.mockResolvedValueOnce({ messages: [reminder, scheduledDraft] });
    expect(await execute({ action: "list" })).toMatchObject({
      success: true,
      data: { reminders: [{ reminderId: 55, text: "чай" }] },
    });
    invoke.mockResolvedValueOnce({ messages: [scheduledDraft] });
    expect(await execute({ action: "cancel", reminderId: 56 })).toMatchObject({ success: false });
    expect(invoke).toHaveBeenCalledTimes(2);
    invoke.mockResolvedValueOnce({ messages: [reminder] }).mockResolvedValueOnce({
      updates: [new Api.UpdateDeleteScheduledMessages({ peer: peerId, messages: [55] })],
    });
    expect(await execute({ action: "cancel", reminderId: 55 })).toEqual({
      success: true,
      data: { cancelledReminderId: 55 },
    });
  });
});
