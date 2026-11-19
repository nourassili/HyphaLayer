import { mkdir, readFile, writeFile, unlink, access } from "node:fs/promises";
import { join, dirname } from "node:path";
import { constants } from "node:fs";
import type { StorageProvider } from "./index.ts";

export class LocalStorageProvider implements StorageProvider {
  constructor(private readonly baseDir: string) {}

  private abs(key: string): string {
    return join(this.baseDir, key);
  }

  async put(key: string, data: Buffer): Promise<void> {
    const path = this.abs(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }

  async get(key: string): Promise<Buffer> {
    return readFile(this.abs(key));
  }

  async exists(key: string): Promise<boolean> {
    try {
      await access(this.abs(key), constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    await unlink(this.abs(key));
  }

  localPath(key: string): string {
    return this.abs(key);
  }
}
