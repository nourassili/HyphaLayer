import type { Storage } from "./storage.ts";

/**
 * Page screenshots in the bucket:
 *   shots/<siteId>/<file>   one full-page JPEG per scanned page
 * The app loads them through /api/shots/<siteId>/<file>, so the key is all a page has to carry.
 */
export const shotStorageKey = (key: string) => `shots/${key}`;

/** "<siteId>/<file>" with a plain file name. Anything else is refused, so a key can never leave shots/. */
const SHOT_KEY = /^[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(?:jpe?g|png)$/;

export function isShotKey(key: string): boolean {
  return SHOT_KEY.test(key) && !key.includes("..");
}

/** The URL the app loads a saved screenshot from. */
export const shotUrl = (key: string) => `/api/shots/${key}`;

/**
 * A crawl `onScreenshot` callback that saves each screenshot under shots/<siteId>/ and returns its key.
 * A storage error loses that one screenshot, never the scan.
 */
export function screenshotSaver(storage: Storage, siteId: string) {
  return async (name: string, bytes: Uint8Array): Promise<string | undefined> => {
    const key = `${siteId}/${name}`;
    if (!isShotKey(key)) return undefined;
    try {
      await storage.put(shotStorageKey(key), bytes, name.endsWith(".png") ? "image/png" : "image/jpeg");
      return key;
    } catch (err) {
      console.error("Could not save a screenshot:", err instanceof Error ? err.message : err);
      return undefined;
    }
  };
}

/** A saved screenshot and its content type, or null when the key is bad or nothing is stored there. */
export async function readShot(storage: Storage, key: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  if (!isShotKey(key)) return null;
  const bytes = await storage.get(shotStorageKey(key));
  if (!bytes) return null;
  return { bytes, contentType: key.endsWith(".png") ? "image/png" : "image/jpeg" };
}
