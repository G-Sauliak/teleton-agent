import { createRequire } from "node:module";
import { join } from "node:path";

const load = createRequire(join(process.env.TELETON_PACKAGE_ROOT || process.cwd(), "package.json"));
const { decodeHTML } = load("entities");
const failed = (error) => ({ success: false, error });

async function getText(url, accept, limit, signal) {
  const timeout = AbortSignal.timeout(12_000);
  const response = await fetch(url, {
    headers: { accept, "user-agent": "Teleton/0.11.9 (public lookup)" },
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok || !response.body) throw new Error("HTTP " + response.status);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new Error("Response exceeded the size limit");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function rssField(item, name) {
  const match = item.match(new RegExp("<" + name + ">([\\s\\S]*?)</" + name + ">", "i"));
  return decodeHTML((match?.[1] ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")).trim();
}

export async function search({ query }, signal) {
  if (typeof query !== "string" || !query.trim() || query.length > 200)
    return failed("Give a short web search query.");
  const url = new URL("https://www.bing.com/search");
  url.searchParams.set("format", "rss");
  url.searchParams.set("q", query.trim());
  const xml = await getText(url, "application/rss+xml, text/xml;q=0.9", 240_000, signal);
  if (!/<rss\b/i.test(xml)) return failed("Bing did not return a search feed.");

  const results = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)]
    .map(([, item]) => ({
      title: rssField(item, "title").slice(0, 240),
      url: rssField(item, "link"),
      snippet: rssField(item, "description")
        .replace(/<[^<>]+>/g, " ")
        .replace(/\s+/g, " ")
        .slice(0, 600),
    }))
    .filter((result) => result.title && /^https?:\/\//i.test(result.url))
    .slice(0, 5);
  return results.length
    ? { success: true, data: { provider: "Bing", results } }
    : failed("No public results found.");
}
