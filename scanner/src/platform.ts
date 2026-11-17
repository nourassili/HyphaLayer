interface Signature {
  name: string;
  /** Markers that only appear on that platform's own pages. */
  strong: RegExp[];
}

const SIGNATURES: Signature[] = [
  { name: "CivicPlus", strong: [/\/DocumentCenter\//i, /\/Home\/Components\//i, /CivicEngage/i, /civicplus/i] },
  { name: "Revize", strong: [/revize\.com/i, /<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*revize/i] },
  {
    name: "Drupal",
    strong: [
      /<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*drupal/i,
      /drupal-settings-json/i,
      /\/sites\/default\/files\//i,
      /Drupal\.settings/,
    ],
  },
  {
    name: "WordPress",
    strong: [/wp-content/i, /wp-includes/i, /wp-json/i, /<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*wordpress/i],
  },
  { name: "Squarespace", strong: [/static1\.squarespace\.com/i, /squarespace-cdn\.com/i, /<!--\s*This is Squarespace/i] },
  { name: "Wix", strong: [/static\.wixstatic\.com/i, /<meta[^>]+name=["']generator["'][^>]+content=["']Wix/i] },
];

/**
 * Markers that only suggest a platform. Government sites on other platforms
 * often embed Granicus video or govDelivery sign-ups, so these are checked
 * only when nothing stronger matched and are reported as "possible".
 */
const WEAK: Signature[] = [{ name: "Granicus", strong: [/granicus\.com/i, /govdelivery\.com/i, /govaccess/i] }];

/**
 * Guess the content management system or vendor from a page's HTML. Returns
 * null when nothing matches. The result is a lead for the first agency call
 * ("who maintains your templates?"), not a certainty.
 */
export function detectPlatform(html: string): string | null {
  for (const sig of SIGNATURES) if (sig.strong.some((re) => re.test(html))) return sig.name;
  for (const sig of WEAK) if (sig.strong.some((re) => re.test(html))) return `${sig.name} (possible)`;
  return null;
}

/** The platform most pages agree on, or null when none was detected. */
export function pickPlatform(perPage: (string | null)[]): string | null {
  const counts = new Map<string, number>();
  for (const p of perPage) if (p) counts.set(p, (counts.get(p) ?? 0) + 1);
  let best: string | null = null;
  let bestCount = 0;
  for (const [name, n] of counts) {
    if (n > bestCount) {
      best = name;
      bestCount = n;
    }
  }
  return best;
}
