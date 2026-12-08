export const intervalMs = 240_000;

// Telegram history may also contain a recent reply sent by the ordinary agent.
export function createScanner({
  groupId,
  self,
  storage,
  history,
  enabled,
  generate,
  send,
  log,
  now = Date.now,
}) {
  const key = "cursor:" + groupId;
  let running;
  let timer;
  const controller = new AbortController();
  const cursor = () => storage.get(key);
  function advance(id) {
    if (Number.isSafeInteger(id) && id > (cursor() ?? -1)) storage.set(key, id);
  }
  async function latest() {
    const rows = await history();
    // The SDK can return [] on Telegram errors. Never advance on an empty read.
    if (!rows.length) throw new Error("Empty group history");
    return rows.filter((row) => Number.isSafeInteger(row.id)).sort((a, b) => a.id - b.id);
  }
  async function scan() {
    if (!enabled()) return "disabled";
    const rows = await latest();
    const last = rows.at(-1);
    if (!last) return "unavailable";
    if (cursor() == null) {
      advance(last.id);
      return "initialized";
    }
    if (last.id <= cursor()) return "idle";
    if (
      last.senderId === self.id ||
      !last.text?.trim() ||
      last.text.startsWith("/") ||
      (self.username && last.text.toLowerCase().includes("@" + self.username.toLowerCase()))
    ) {
      advance(last.id);
      return "skipped";
    }
    if (now() - last.timestamp.getTime() < 8_000) return "deferred";
    const conversation = rows.map((row) => ({
      id: row.id,
      speaker: row.senderId === self.id ? "agent" : String(row.senderId),
      text: row.text.slice(0, 900),
      fresh: row.id > cursor(),
    }));
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
    const reply = (await generate(conversation, signal))?.trim();
    signal.throwIfAborted();
    if (!reply || /^(NO_ACTION|__SILENT__)$/i.test(reply)) {
      advance(last.id);
      return "silent";
    }
    if (last.id <= cursor() || (await latest()).at(-1)?.id !== last.id) return "superseded";
    signal.throwIfAborted();
    if (!enabled() || last.id <= cursor()) return "superseded";
    // Reserve before dispatch: an ambiguous Telegram acknowledgment must not
    // cause a second unsolicited reply after a restart.
    advance(last.id);
    await send(reply.slice(0, 1200), last.id);
    return "sent";
  }
  function tick() {
    if (!running && !controller.signal.aborted) {
      running = scan()
        .then((status) => log("banka.scan " + status))
        .catch((error) => log("banka.scan error " + error.name))
        .finally(() => {
          running = undefined;
        });
    }
    return running;
  }
  return {
    direct(id) {
      advance(id);
    },
    tick,
    async start() {
      if (cursor() == null && enabled()) {
        const last = (await latest()).at(-1);
        if (!last) throw new Error("Cannot initialize group cursor");
        advance(last.id);
      }
      timer = setInterval(tick, intervalMs);
      timer.unref();
      log("banka.ready interval=240s");
    },
    async stop() {
      clearInterval(timer);
      controller.abort();
      await running;
    },
  };
}
