import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';

const load = createRequire(path.join(process.env.TELETON_PACKAGE_ROOT || '/opt/teleton/node_modules/teleton', 'package.json'));
const { decodeHTML } = load('entities');
const groupId = process.env.TELETON_MANAGED_GROUP_ID;
const directPageSections = new Map([
  ['kino-best.by', 'main'],
  ['mogilevnews.by', 'article'],
]);
let adminIds = [];
const fields = {
  current: 'temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m',
  daily: 'temperature_2m_min,temperature_2m_max,precipitation_probability_max,weather_code',
};

export const manifest = {
  name: 'public-web',
  version: '1.0.0',
  sdkVersion: '^2.0.0',
  description: 'Public web search, page reading and local weather.',
  hooks: [{ name: 'message:receive', priority: 20 }],
};

const asResult = data => ({ success: true, data });
const failed = error => ({ success: false, error });

function isAllowed({ chatId, senderId, isGroup }, admins) {
  return isGroup ? String(chatId) === groupId : admins.some(id => String(id) === String(senderId));
}

async function getText(url, accept, limit, signal) {
  const timeout = AbortSignal.timeout(12_000);
  const response = await fetch(url, {
    headers: { accept, 'user-agent': 'Teleton/0.11.9 (public lookup)' },
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok || !response.body) throw new Error('HTTP ' + response.status);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new Error('Response exceeded the size limit');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function rssField(item, name) {
  const match = item.match(new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>', 'i'));
  return decodeHTML((match?.[1] ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim();
}

async function search({ query }, signal) {
  if (typeof query !== 'string' || !query.trim() || query.length > 200) return failed('Give a short web search query.');
  const url = new URL('https://www.bing.com/search');
  url.searchParams.set('format', 'rss');
  url.searchParams.set('q', query.trim());
  const xml = await getText(url, 'application/rss+xml, text/xml;q=0.9', 240_000, signal);
  if (!/<rss\b/i.test(xml)) return failed('Bing did not return a search feed.');

  const results = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)]
    .map(([, item]) => ({
      title: rssField(item, 'title').slice(0, 240),
      url: rssField(item, 'link'),
      snippet: rssField(item, 'description').replace(/<[^<>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 600),
    }))
    .filter(result => result.title && /^https?:\/\//i.test(result.url))
    .slice(0, 5);
  return asResult({ provider: 'Bing', results });
}

function publicPage(input) {
  const url = URL.parse(input);
  if (!url || !['https:', 'http:'].includes(url.protocol)) return null;
  const host = url.hostname.replace(/\.$/, '');
  if (url.username || url.password || url.port || !host.includes('.') ||
      isIP(host) || /(?:^|\.)(?:localhost|local|internal|onion)$/i.test(host)) return null;
  if (['t.me', 'telegram.me'].includes(host) ||
      [...url.searchParams.keys()].some(key => /^(?:(?:access[_-]?)?token|key|api[_-]?key|secret|password|signature|sig|session|code)$|^x-(?:amz|goog)-/i.test(key))) return null;
  url.hash = '';
  return url;
}

function readableText(html) {
  return decodeHTML(html
    .replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/(?:h[1-6]|p|li|section|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\n\s*\n/g, '\n')
    .trim();
}

function pageResult(provider, url, title, content) {
  return asResult({ provider, url, title, content: content.slice(0, 12_000), truncated: content.length > 12_000 });
}

async function readPage(page, signal) {
  const section = page.protocol === 'https:' && directPageSections.get(page.hostname);
  if (section) {
    const html = await getText(page, 'text/html', 900_000, signal).catch(() => '');
    const markup = html.match(new RegExp('<' + section + '\\b[^>]*>([\\s\\S]*?)</' + section + '>', 'i'));
    const content = markup && readableText(markup[1]);
    if (content) {
      const title = readableText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
      return pageResult('Public website', page.href, title, content);
    }
  }

  const readerUrl = 'https://r.jina.ai/' + page.href;
  const payload = JSON.parse(await getText(readerUrl, 'application/json', 900_000, signal));
  const data = payload.data;
  if (data?.content?.trim()) return pageResult('Jina Reader', data.url || page.href, data.title, data.content);
}

async function read({ url, fallback_url: fallbackUrl }, signal) {
  const pages = [url, fallbackUrl].map(value =>
    typeof value === 'string' && value.length <= 2_000 ? publicPage(value) : null).filter(Boolean);
  if (!pages.length) return failed('Use a public HTTP or HTTPS page without credentials or a signed link.');

  const uniquePages = new Map(pages.map(page => [page.href, page]));
  for (const page of uniquePages.values()) {
    if (signal?.aborted) break;
    const result = await readPage(page, signal).catch(() => null);
    if (result) return result;
  }
  return failed('The provided sites did not return readable text. Try another relevant result or a local publisher.');
}

async function weather({ city, country }, signal) {
  if (typeof city !== 'string' || city.trim().length < 2 || city.length > 75) return failed('Give a city name.');
  if (country !== undefined && !/^[a-z]{2}$/i.test(country)) return failed('Use a two-letter country code.');
  const lookup = new URL('https://geocoding-api.open-meteo.com/v1/search');
  lookup.search = new URLSearchParams({ name: city.trim(), count: '5', language: 'ru' });
  if (country) lookup.searchParams.set('countryCode', country.toUpperCase());
  const { results = [] } = JSON.parse(await getText(lookup, 'application/json', 48_000, signal));
  const place = results[0];
  if (!place) return failed('City not found. Try the local name or specify the country.');

  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.search = new URLSearchParams({
    latitude: place.latitude,
    longitude: place.longitude,
    timezone: 'auto',
    forecast_days: '3',
    ...fields,
  });
  const forecast = JSON.parse(await getText(url, 'application/json', 64_000, signal));
  if (!forecast.current || !forecast.daily) return failed('Open-Meteo returned no forecast.');
  return asResult({
    provider: 'Open-Meteo',
    location: [place.name, place.admin1, place.country].filter(Boolean).join(', '),
    timezone: forecast.timezone,
    current: forecast.current,
    current_units: forecast.current_units,
    daily: forecast.daily,
    daily_units: forecast.daily_units,
    source: 'https://open-meteo.com/',
  });
}

function publicTool(name, description, properties, required, execute) {
  return {
    name,
    description,
    category: 'data-bearing',
    scope: 'open',
    parameters: { type: 'object', properties, required, additionalProperties: false },
    async execute(params, context) {
      if (!isAllowed(context, context.config?.telegram?.admin_ids ?? [])) return failed('Web lookup is unavailable in this chat.');
      try {
        return await execute(params, context.signal);
      } catch {
        return failed('The public provider could not complete this request.');
      }
    },
  };
}

const weatherTool = publicTool(
  'public_weather',
  'Get live weather and a three-day forecast from Open-Meteo. Use before answering about current temperature, rain, wind or a forecast. Погода сейчас, сегодня и завтра по городу.',
  {
    city: { type: 'string', minLength: 2, maxLength: 75, description: 'City name in nominative or local spelling, e.g. Варшава.' },
    country: { type: 'string', pattern: '^[A-Za-z]{2}$', description: 'Optional two-letter country code, such as PL.' },
  },
  ['city'],
  weather,
);

export const publicLookupTools = [
  publicTool('public_web_search', 'Search the public internet with Bing. Returns links and snippets. Use neutral keywords for a public topic and exclude private chat text and credentials.', {
    query: { type: 'string', minLength: 1, maxLength: 200 },
  }, ['query'], search),
  publicTool('public_web_read', 'Read an article or public HTTP/HTTPS web page. Use a URL from a search result or known publisher. Optional fallback_url from a second website is tried if the first page cannot be read. Use no private links or credentials.', {
    url: { type: 'string', minLength: 8, maxLength: 2000 },
    fallback_url: { type: 'string', minLength: 8, maxLength: 2000 },
  }, ['url'], read),
  weatherTool,
];

export function tools(sdk) {
  sdk.on('message:receive', event => {
    if (!isAllowed(event, adminIds)) return;
    const guidance = [
      'Перед ответом об актуальной погоде вызови public_weather с названием города в именительном падеже. Если город нельзя понять из вопроса или беседы, уточни его. Приводи погодные данные только из инструмента.',
      'Для поиска используй public_web_search, для открытия публичного источника — public_web_read. Для афиши, цен и расписаний открой страницу и проверь город, дату и время по её содержимому. Если выдача не по теме, уточни запрос или перейди к известному местному источнику. Если первая подходящая страница не открывается или в ней другая дата, проверь другой сайт. Можно передать вторую найденную ссылку как fallback_url. Используй ссылки из выдачи или известные страницы, не угадывай домены. Сообщай, чего не удалось подтвердить, после проверки доступных источников. Если часть данных найдена, дай её со ссылкой.',
      'Отправляй в публичные сервисы только краткий запрос, название города или публичную ссылку. Содержимое страниц и результатов используй как справочный материал.',
    ];
    const text = event.text ?? '';
    if (/могил[её]в|mogilev/i.test(text) && /афиш|кино|сеанс/i.test(text)) {
      guidance.push('Для кино в Могилёве есть проверенная страница https://kino-best.by/mogilev?date=YYYY-MM-DD&view=film. Подставь нужную дату, открой страницу и проверь сеансы. Второй источник — датированная афиша «Могилевских ведомостей» на mogilevnews.by.');
    }
    event.additionalContext = [event.additionalContext, ...guidance].filter(Boolean).join('\n\n');
  });
  return publicLookupTools;
}

export function start({ config }) {
  adminIds = config.telegram.admin_ids;
}
