import type { APIRequestContext } from "playwright";

const MAX_SITEMAP_FILES = 10;
const MAX_URLS = 5000;

/** Pages residents use most. Sitemap URLs matching these are crawled before everything else. */
const KEY_PAGE = /pay|bill|permit|licen[sc]e|meeting|agenda|minutes|contact|utilit|court|citation|service|form|apply|report|calendar|trash|recycl|job|employ|vote|elect|tax/i;

export function isKeyPage(url: string): boolean {
  try {
    return KEY_PAGE.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

/**
 * Pull URLs out of a sitemap. A sitemap index lists other sitemaps
 * ("sitemaps"); a normal one lists pages ("urls").
 */
export function parseSitemap(xml: string): { urls: string[]; sitemaps: string[] } {
  const urls: string[] = [];
  const sitemaps: string[] = [];
  for (const block of xml.matchAll(/<(url|sitemap)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const loc = /<loc>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/loc>/i.exec(block[2]);
    if (!loc) continue;
    (block[1].toLowerCase() === "sitemap" ? sitemaps : urls).push(decodeXml(loc[1]));
  }
  return { urls, sitemaps };
}

/** Sitemap locations listed in robots.txt, in order. */
export function sitemapsFromRobots(robots: string): string[] {
  return [...robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]);
}

async function fetchText(request: APIRequestContext, url: string, timeout: number): Promise<string | null> {
  try {
    const res = await request.get(url, { timeout, failOnStatusCode: false });
    return res.ok() ? await res.text() : null;
  } catch {
    return null;
  }
}

/** Collect page URLs from the site's sitemap(s). Returns an empty list when there is none. */
export async function loadSitemapUrls(request: APIRequestContext, origin: string, timeout: number): Promise<string[]> {
  const robots = await fetchText(request, `${origin}/robots.txt`, timeout);
  const queue = robots ? sitemapsFromRobots(robots) : [];
  if (queue.length === 0) queue.push(`${origin}/sitemap.xml`);

  const urls: string[] = [];
  const done = new Set<string>();
  while (queue.length > 0 && done.size < MAX_SITEMAP_FILES && urls.length < MAX_URLS) {
    const sitemapUrl = queue.shift()!;
    if (done.has(sitemapUrl)) continue;
    done.add(sitemapUrl);
    const xml = await fetchText(request, sitemapUrl, timeout);
    if (!xml) continue;
    const parsed = parseSitemap(xml);
    urls.push(...parsed.urls);
    queue.push(...parsed.sitemaps);
  }
  return urls.slice(0, MAX_URLS);
}
