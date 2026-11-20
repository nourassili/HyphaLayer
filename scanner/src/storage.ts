import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

/** The few things the uploader, worker and server need from a bucket. */
export interface Storage {
  put(key: string, bytes: Uint8Array, contentType?: string): Promise<void>;
  /** Null when the key does not exist. */
  get(key: string): Promise<Uint8Array | null>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** Every key that starts with the prefix, in key order. */
  list(prefix: string): Promise<string[]>;
  /** A link that opens the file without credentials, for a limited time. */
  signedUrl(key: string, ttlSeconds: number): Promise<string>;
}

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

/** Reads R2_* variables. Returns null when any is missing, so callers can say what to set. */
export function r2ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): R2Config | null {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  const bucket = env.R2_BUCKET?.trim();
  return accountId && accessKeyId && secretAccessKey && bucket ? { accountId, accessKeyId, secretAccessKey, bucket } : null;
}

export const R2_ENV_HELP = "Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET.";

/** Cloudflare R2 through its S3-compatible API. */
export class R2Storage implements Storage {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: R2Config) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      region: "auto",
      endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    });
  }

  async put(key: string, bytes: Uint8Array, contentType = "application/octet-stream"): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentType: contentType }));
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return (await res.Body?.transformToByteArray()) ?? null;
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const o of res.Contents ?? []) if (o.Key) keys.push(o.Key);
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }

  signedUrl(key: string, ttlSeconds: number): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: ttlSeconds });
  }
}

function isMissing(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404;
}

/** In-memory bucket for tests and for trying the pipeline without credentials. */
export class MemoryStorage implements Storage {
  readonly objects = new Map<string, Uint8Array>();

  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.objects.set(key, new Uint8Array(bytes));
  }
  async get(key: string): Promise<Uint8Array | null> {
    return this.objects.get(key) ?? null;
  }
  async exists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async signedUrl(key: string, ttlSeconds: number): Promise<string> {
    return `memory://${key}?expires=${ttlSeconds}`;
  }
}

/** Files in a folder on this computer. Lets the whole pipeline run, and be re-run, without R2. */
export class LocalStorage implements Storage {
  private readonly root: string;

  constructor(dir: string) {
    this.root = resolve(dir);
  }

  /** The file for a key. Refuses any key that would land outside the folder. */
  private pathOf(key: string): string {
    const full = resolve(this.root, key);
    if (full !== this.root && !full.startsWith(this.root + sep)) throw new Error(`unsafe storage key: ${key}`);
    return full;
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const file = this.pathOf(key);
    await mkdir(dirname(file), { recursive: true });
    // Write to a temp name and rename, so a reader never sees half a file.
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, file);
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.pathOf(key)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await stat(this.pathOf(key));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathOf(key), { force: true });
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    const walk = async (dir: string) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else if (!e.name.endsWith(".tmp")) keys.push(relative(this.root, full).split(sep).join("/"));
      }
    };
    await walk(this.root);
    return keys.filter((k) => k.startsWith(prefix)).sort();
  }

  /** There is no signed link for a folder; the server serves the file itself at this path. */
  async signedUrl(key: string): Promise<string> {
    return `/api/stored/${key}`;
  }
}

/**
 * R2 as the source of truth with a local copy kept alongside.
 * Writes go to both. Reads try the local copy first, so re-running the same
 * site does not download everything from R2 again; a miss is filled from R2.
 */
export class MirroredStorage implements Storage {
  constructor(
    private readonly primary: Storage,
    private readonly local: Storage,
  ) {}

  async put(key: string, bytes: Uint8Array, contentType?: string): Promise<void> {
    await this.primary.put(key, bytes, contentType);
    await this.local.put(key, bytes, contentType);
  }
  async get(key: string): Promise<Uint8Array | null> {
    const near = await this.local.get(key);
    if (near) return near;
    const far = await this.primary.get(key);
    if (far) await this.local.put(key, far);
    return far;
  }
  async exists(key: string): Promise<boolean> {
    return (await this.local.exists(key)) || (await this.primary.exists(key));
  }
  async delete(key: string): Promise<void> {
    await this.primary.delete(key);
    await this.local.delete(key);
  }
  async list(prefix: string): Promise<string[]> {
    const [a, b] = await Promise.all([this.primary.list(prefix), this.local.list(prefix)]);
    return [...new Set([...a, ...b])].sort();
  }
  signedUrl(key: string, ttlSeconds: number): Promise<string> {
    return this.primary.signedUrl(key, ttlSeconds);
  }
}

export type StorageChoice = { storage: Storage; label: string } | { storage: null; problem: string };

/**
 * Pick storage from the environment.
 *   STORAGE_PROVIDER=r2     R2 only (the default when the R2_* variables are set)
 *   STORAGE_PROVIDER=local  a folder, STORAGE_LOCAL_DIR (default ./storage)
 *   STORAGE_PROVIDER=both   R2 plus a local copy
 */
export function storageFromEnv(env: NodeJS.ProcessEnv = process.env): StorageChoice {
  const r2 = r2ConfigFromEnv(env);
  const wanted = (env.STORAGE_PROVIDER?.trim().toLowerCase() || (r2 ? "r2" : "")) as string;
  const dir = env.STORAGE_LOCAL_DIR?.trim() || "storage";
  if (wanted === "local") return { storage: new LocalStorage(dir), label: `local folder ${dir}` };
  if (wanted === "r2" || wanted === "both") {
    if (!r2) return { storage: null, problem: `STORAGE_PROVIDER=${wanted} needs R2. ${R2_ENV_HELP}` };
    const remote = new R2Storage(r2);
    return wanted === "both"
      ? { storage: new MirroredStorage(remote, new LocalStorage(dir)), label: `R2 bucket ${r2.bucket} with a local copy in ${dir}` }
      : { storage: remote, label: `R2 bucket ${r2.bucket}` };
  }
  if (wanted === "") return { storage: null, problem: `No storage is set up. ${R2_ENV_HELP} Or set STORAGE_PROVIDER=local.` };
  return { storage: null, problem: `STORAGE_PROVIDER must be r2, local or both, not "${wanted}".` };
}

/**
 * Storage for the web app and the worker.
 * With nothing configured, scans and PDFs are kept in a local folder so a finished crawl survives a restart.
 * An explicit R2 setup is left as it is. A broken explicit setup is reported, not silently replaced.
 */
export function storageForApp(env: NodeJS.ProcessEnv = process.env): StorageChoice {
  const choice = storageFromEnv(env);
  if (choice.storage) return choice;
  if (!env.STORAGE_PROVIDER?.trim() && !r2ConfigFromEnv(env)) {
    const dir = env.STORAGE_LOCAL_DIR?.trim() || "storage";
    return { storage: new LocalStorage(dir), label: `local folder ${dir}` };
  }
  return choice;
}
