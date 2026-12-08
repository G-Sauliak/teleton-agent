import assert from "node:assert/strict";
import test from "node:test";
import { createScanner, intervalMs } from "./banka/scanner.mjs";
import { search } from "./banka/search.mjs";

function fixture() {
  const values = new Map(),
    sent = [],
    logs = [],
    rows = [];
  let generations = 0;
  const add = (id, senderId = 2, text = "Сообщение") =>
    rows.unshift({ id, senderId, text, timestamp: new Date(0) });
  const deps = {
    groupId: "-1",
    self: { id: 1, username: "test_agent" },
    enabled: () => true,
    storage: { get: (key) => values.get(key), set: (key, value) => values.set(key, value) },
    history: async () => rows.slice(),
    generate: async () => {
      generations++;
      return "Ответ";
    },
    send: async (...args) => sent.push(args),
    log: (message) => logs.push(message),
  };
  return { deps, add, sent, logs, calls: () => generations };
}

test("four-minute checks skip prior history, idle turns, direct handling and agent replies", async (t) => {
  assert.equal(intervalMs, 240_000);
  const f = fixture();
  f.add(10);
  const scan = createScanner(f.deps);
  await scan.start();
  t.after(() => scan.stop());
  await scan.tick();
  f.add(11);
  scan.direct(11);
  await scan.tick();
  f.add(12, 1);
  await scan.tick();
  f.add(13, 2, "@test_agent привет");
  await scan.tick();
  assert.equal(f.calls(), 0);
  f.add(14);
  await Promise.all([scan.tick(), scan.tick()]);
  assert.deepEqual(f.sent, [["Ответ", 14]]);
  assert.equal(f.calls(), 1);
  await scan.stop();
  const resumed = createScanner(f.deps);
  await resumed.start();
  try {
    await resumed.tick();
    assert.equal(f.calls(), 1);
  } finally {
    await resumed.stop();
  }
});

test("direct handling during inference supersedes a pending reply", async () => {
  const f = fixture();
  let scan;
  f.deps.generate = async () => {
    scan.direct(2);
    return "Ответ";
  };
  scan = createScanner(f.deps);
  f.add(1);
  await scan.tick();
  f.add(2);
  await scan.tick();
  assert.deepEqual(f.sent, []);
});

test("newer Telegram messages supersede a pending reply and silence advances the cursor", async () => {
  const f = fixture();
  let calls = 0;
  f.deps.generate = async () => {
    if (!calls++) {
      f.add(3);
      return "Ответ";
    }
    return "NO_ACTION";
  };
  const scan = createScanner(f.deps);
  f.add(1);
  await scan.tick();
  f.add(2);
  await scan.tick();
  await scan.tick();
  await scan.tick();
  assert.equal(calls, 2);
  assert.deepEqual(f.sent, []);
});

test("policy revocation prevents delivery and ambiguous sends do not duplicate on restart", async () => {
  const f = fixture();
  let allowed = true,
    attempts = 0;
  f.deps.enabled = () => allowed;
  f.deps.generate = async () => {
    allowed = false;
    return "Ответ";
  };
  const scan = createScanner(f.deps);
  f.add(1);
  await scan.tick();
  f.add(2);
  await scan.tick();
  assert.deepEqual(f.sent, []);
  allowed = true;
  f.deps.generate = async () => "Ответ";
  f.deps.send = async () => {
    attempts++;
    throw new Error("Unconfirmed");
  };
  const retry = createScanner(f.deps);
  await retry.tick();
  await createScanner(f.deps).tick();
  assert.equal(attempts, 1);
});

test("web lookup returns a usable HTTPS source and rejects empty queries", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url.hostname, "www.bing.com");
    assert.equal(url.searchParams.get("q"), "Node.js");
    return new Response(
      "<rss><item><title>Node.js</title><link>https://nodejs.org/</link><description>Runtime</description></item></rss>"
    );
  });
  assert.equal((await search({ query: "Node.js" })).data.results[0].url, "https://nodejs.org/");
  assert.equal((await search({ query: "  " })).success, false);
});
