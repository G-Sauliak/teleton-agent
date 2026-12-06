import { describe, expect, it, vi } from "vitest";
import { Api } from "telegram";
import { toLong } from "../../utils/gramjs-bigint.js";
import type { ITelegramBridge } from "../bridge-interface.js";
import { loadChatImages, selectChatImageIds } from "../chat-images.js";

describe("Telegram images", () => {
  it("uses a current photo, a replied-to photo, or a nearby photo being discussed", () => {
    const history = [
      { id: 1, media: "photo" },
      { id: 2, text: "caption" },
      { id: 3, media: "document" },
    ];
    expect(selectChatImageIds([...history, { id: 4, fresh: true, replyTo: 1 }])).toEqual([1]);
    expect(selectChatImageIds([...history, { id: 4, fresh: true, text: "Что на фото?" }])).toEqual([
      3,
    ]);
    expect(selectChatImageIds([...history, { id: 4, fresh: true, media: "photo" }])).toEqual([4]);
    expect(selectChatImageIds([...history, { id: 4, fresh: true, text: "Доброе утро" }])).toEqual(
      []
    );
  });

  it("finds the photo when a follow-up quotes the agent's previous reply", () => {
    const photo = { id: 1, media: "photo", timestamp: 1000 };
    const earlierReply = { id: 2, text: "Не вижу фото", timestamp: 1001 };
    expect(
      selectChatImageIds([
        photo,
        earlierReply,
        { id: 3, text: "А?", replyTo: 2, fresh: true, timestamp: 1015 },
      ])
    ).toEqual([1]);
    expect(
      selectChatImageIds([photo, { id: 3, text: "@agent что тут?", fresh: true, timestamp: 1015 }])
    ).toEqual([1]);
    expect(
      selectChatImageIds([photo, { id: 3, text: "Что тут?", fresh: true, timestamp: 2000 }])
    ).toEqual([]);
    expect(
      selectChatImageIds([
        photo,
        { id: 2, replyTo: 1 },
        { id: 3, replyTo: 2, fresh: true, timestamp: 2000 },
      ])
    ).toEqual([1]);
  });

  it("downloads only attached image files from the exact current chat", async () => {
    const photo = new Api.Photo({
      id: toLong(1),
      accessHash: toLong(1),
      fileReference: Buffer.from("file"),
      date: 1,
      sizes: [],
      dcId: 1,
    });
    const imageMessage = (id: number, chatId: number) =>
      new Api.Message({
        id,
        peerId: new Api.PeerChat({ chatId: toLong(chatId) }),
        date: 1,
        message: "",
        media: new Api.MessageMediaPhoto({ photo }),
      });
    const foreign = imageMessage(1, 200);
    const own = imageMessage(2, 100);
    const document = new Api.Message({
      id: 3,
      peerId: new Api.PeerChat({ chatId: toLong(100) }),
      date: 1,
      message: "",
      media: new Api.MessageMediaDocument({
        document: new Api.Document({
          id: toLong(2),
          accessHash: toLong(2),
          fileReference: Buffer.from("file"),
          date: 1,
          mimeType: "image/png",
          size: toLong(1),
          dcId: 1,
          attributes: [],
        }),
      }),
    });
    const getMessages = vi.fn().mockResolvedValue([foreign, own, document]);
    const downloadMedia = vi.fn().mockResolvedValue(Buffer.from("image bytes"));
    const bridge = {
      getMode: () => "user",
      getPeer: () => undefined,
      getClient: () => ({ getClient: () => ({ getMessages, downloadMedia }) }),
    } as unknown as ITelegramBridge;
    const images = await loadChatImages(bridge, "-100", [1, 2, 3]);
    expect(getMessages).toHaveBeenCalledWith("-100", { ids: [1, 2, 3] });
    expect(downloadMedia).toHaveBeenCalledTimes(2);
    expect(downloadMedia).not.toHaveBeenCalledWith(foreign, expect.anything());
    expect(images.map(({ messageId, image }) => [messageId, image.mimeType])).toEqual([
      [2, "image/jpeg"],
      [3, "image/png"],
    ]);
  });
});
