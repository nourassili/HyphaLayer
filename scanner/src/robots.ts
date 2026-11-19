import type { APIRequestContext } from "playwright";

/** Sent with every request, so a site owner can tell who is visiting and why. */
export const USER_AGENT = "MyceliaCheckScanner/0.1 (+https://github.com/nourassili/MyceliaCheck)";

/** The name robots.txt files address us by. */
export const ROBOT_NAME = "MyceliaCheckScanner";

/** A site's crawl-delay is honored up to this long, so one odd value cannot stall a scan for hours. */
const MAX_CRAWL_DELAY_MS = 30_000;

export interface Robots {
  /** True when robots.txt lets us request this URL. */
  allows(url: string): boolean;
  /** Pause between requests the site asked for, in milliseconds. 0 when unspecified. */
  crawlDelayMs: number;
  /** Set when robots.txt could not be read and the site is left alone to be safe. */
  unavailable?: string;
}

export const ALLOW_ALL: Robots = { allows: () => true, crawlDelayMs: 0 };

interface Rule {
  allow: boolean;
  pattern: string;
  regex: RegExp;
}

interface Group {
  agents: string[];
  rules: Rule[];
  crawlDelaySeconds?: number;
}

function toRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}${anchored ? "$" : ""}`);
}

function parseGroups(text: string): Group[] {
  const groups: Group[] = [];
  let current: Group | null = null;
  let collectingAgents = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "user-agent") {
      // Consecutive user-agent lines share one set of rules.
      if (!current || !collectingAgents) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      collectingAgents = true;
      continue;
    }
    collectingAgents = false;
    if (!current) continue;
    if (field === "allow" || field === "disallow") {
      if (value) current.rules.push({ allow: field === "allow", pattern: value, regex: toRegex(value) });
    } else if (field === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.crawlDelaySeconds = n;
    }
  }
  return groups;
}

/** The group that names us, or else the "*" group. Rules from several matching groups are merged. */
function pickGroups(groups: Group[], agent: string): Group[] {
  const name = agent.toLowerCase();
  const named = groups.filter((g) => g.agents.some((a) => a !== "*" && name.includes(a)));
  if (named.length) return named;
  return groups.filter((g) => g.agents.includes("*"));
}

/**
 * Read robots.txt the way RFC 9309 describes: the longest matching rule wins, and
 * Allow beats Disallow when two rules are equally specific. `*` and a trailing `$` work in paths.
 */
export function parseRobots(text: string, agent: string = ROBOT_NAME): Robots {
  const groups = pickGroups(parseGroups(text), agent);
  const rules = groups.flatMap((g) => g.rules);
  const delays = groups.map((g) => g.crawlDelaySeconds).filter((d): d is number => d !== undefined);
  const crawlDelayMs = Math.min(MAX_CRAWL_DELAY_MS, Math.max(0, ...delays) * 1000);

  return {
    crawlDelayMs,
    allows(url: string): boolean {
      let path: string;
      try {
        const u = new URL(url);
        path = u.pathname + u.search;
      } catch {
        return true;
      }
      // robots.txt itself is always readable.
      if (path === "/robots.txt") return true;
      let best: Rule | null = null;
      for (const rule of rules) {
        if (!rule.regex.test(path)) continue;
        if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) {
          best = rule;
        }
      }
      return best ? best.allow : true;
    },
  };
}

/**
 * Fetch and parse robots.txt for an origin. A missing file (any 4xx) means everything is allowed.
 * A server error or no answer means the site is left alone, as RFC 9309 asks.
 */
export async function loadRobots(request: APIRequestContext, origin: string, timeout: number): Promise<Robots> {
  try {
    const res = await request.get(`${origin}/robots.txt`, { timeout, failOnStatusCode: false });
    if (res.ok()) return parseRobots(await res.text());
    if (res.status() >= 400 && res.status() < 500) return ALLOW_ALL;
    return unavailable(`HTTP ${res.status()}`);
  } catch (err) {
    return unavailable(err instanceof Error ? err.message.split("\n")[0] : String(err));
  }
}

function unavailable(why: string): Robots {
  return { allows: (url) => new URL(url).pathname === "/robots.txt", crawlDelayMs: 0, unavailable: why };
}

/** Why a URL was not requested. */
export function blockedReason(robots: Robots): string {
  return robots.unavailable
    ? `robots.txt could not be read (${robots.unavailable}), so this was left alone`
    : "blocked by robots.txt";
}
