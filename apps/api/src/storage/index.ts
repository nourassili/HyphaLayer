import type { StorageProviderType } from "@hyphalayer/types";
import { LocalStorageProvider } from "./local.ts";
import { S3StorageProvider } from "./s3-stub.ts";
import { env } from "../env.ts";

export interface StorageProvider {
  /** Store a file. key is a relative path like "uploads/org-id/doc-id.pdf" */
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** Returns an absolute local path for pdf-lib/pdf.js to open directly.
   *  Returns null for remote providers — callers must use get() instead. */
  localPath(key: string): string | null;
}

export function createStorage(provider: StorageProviderType = env.STORAGE_PROVIDER): StorageProvider {
  if (provider === "s3") return new S3StorageProvider();
  return new LocalStorageProvider(env.STORAGE_LOCAL_DIR);
}

export const storage = createStorage();
