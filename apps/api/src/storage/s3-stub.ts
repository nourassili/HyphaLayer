import type { StorageProvider } from "./index.ts";

/** Stub — replace with @aws-sdk/client-s3 implementation in Sprint 5. */
export class S3StorageProvider implements StorageProvider {
  async put(_key: string, _data: Buffer): Promise<void> {
    throw new Error("S3 storage not yet implemented — set STORAGE_PROVIDER=local");
  }
  async get(_key: string): Promise<Buffer> {
    throw new Error("S3 storage not yet implemented");
  }
  async exists(_key: string): Promise<boolean> {
    throw new Error("S3 storage not yet implemented");
  }
  async delete(_key: string): Promise<void> {
    throw new Error("S3 storage not yet implemented");
  }
  localPath(_key: string): null {
    return null;
  }
}
