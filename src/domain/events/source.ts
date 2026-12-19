// Fetching an event listing page and turning it into plain text the extractor can read.
// Source URLs are typed in by hotel owners, so the fetch refuses internal addresses and caps size.

export class SourceError extends Error {}

const MAX_BYTES = 3 * 1024 * 1024;
const MAX_TEXT_CHARS = 120_000;
const MAX_REDIRECTS = 3;

export function assertPublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SourceError('Not a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new SourceError('Only http(s) URLs are allowed');
  if (url.username || url.password) throw new SourceError('URLs with credentials are not allowed');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    !host.includes('.') ||
    isPrivateIp(host)
  ) {
    throw new SourceError('Internal addresses are not allowed');
  }
  return url;
}

function isPrivateIp(host: string) {
  if (host.includes(':')) {
    // Any IPv6 literal: refuse (public event sites are reached by name).
    return true;
  }
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

export type FetchedPage = { url: string; text: string; truncated: boolean };
export type PageFetcher = (url: string) => Promise<FetchedPage>;

export const fetchPage: PageFetcher = async (raw) => {
  let url = assertPublicUrl(raw);
  let res: Response | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
      headers: { 'user-agent': 'ThehroEventsBot/1.0', accept: 'text/html,application/xhtml+xml,text/plain;q=0.8' },
    }).catch((err) => {
      throw new SourceError(`Fetch failed: ${err?.message ?? err}`);
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = assertPublicUrl(new URL(res.headers.get('location')!, url).toString());
      continue;
    }
    break;
  }
  if (!res || (res.status >= 300 && res.status < 400)) throw new SourceError('Too many redirects');
  if (!res.ok) throw new SourceError(`Source answered HTTP ${res.status}`);
  const type = res.headers.get('content-type') ?? '';
  if (!/text\/html|application\/xhtml|text\/plain/.test(type)) throw new SourceError(`Unsupported content type: ${type || 'none'}`);

  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new SourceError('Page is larger than 3 MB');
      }
      chunks.push(value);
    }
  }
  const body = new TextDecoder().decode(concat(chunks, size));
  return htmlToText(body, url.toString());
};

function concat(chunks: Uint8Array[], size: number) {
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', hellip: '…' };

function decodeEntities(s: string) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Keeps the page's schema.org JSON-LD (often a ready-made event list) and readable text with link targets. */
export function htmlToText(html: string, baseUrl: string): FetchedPage {
  const jsonLd: string[] = [];
  html.replace(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi, (_, body: string) => {
    jsonLd.push(body.trim());
    return '';
  });
  let s = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<a\b[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, inner: string) => {
      let abs = href;
      try {
        abs = new URL(decodeEntities(href), baseUrl).toString();
      } catch {
        /* keep as written */
      }
      return /^https?:/i.test(abs) ? `${inner} [${abs}]` : inner;
    })
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|dt|dd|time)>/gi, '\n')
    .replace(/<(td|th)\b[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s)
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  let text = jsonLd.length ? `STRUCTURED DATA (JSON-LD):\n${jsonLd.join('\n')}\n\nPAGE TEXT:\n${s}` : s;
  const truncated = text.length > MAX_TEXT_CHARS;
  if (truncated) text = text.slice(0, MAX_TEXT_CHARS);
  return { url: baseUrl, text, truncated };
}
