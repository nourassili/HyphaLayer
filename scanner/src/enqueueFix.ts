import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type EnqueueFix = (bytes: Uint8Array) => Promise<string | undefined>;

const REMEDIATION_ROOT = resolve(fileURLToPath(new URL("../../remediation", import.meta.url)));

/** Enqueue stored PDF bytes when DATABASE_URL is set. Otherwise leave the decision alone. */
export function enqueueFixFromEnv(env: NodeJS.ProcessEnv = process.env): EnqueueFix | undefined {
  if (!env.DATABASE_URL?.trim()) return undefined;
  return (bytes) => enqueuePdfBytes(bytes, env);
}

export async function enqueuePdfBytes(bytes: Uint8Array, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mycelia-fix-"));
  const pdfPath = join(dir, "source.pdf");
  try {
    await writeFile(pdfPath, bytes);
    const python = pythonBin(env);
    const output = await runPython(python, pdfPath, env);
    const parsed = JSON.parse(output) as { jobId?: string; error?: string };
    if (!parsed.jobId) throw new Error(parsed.error || "enqueue did not return a job id");
    return parsed.jobId;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function pythonBin(env: NodeJS.ProcessEnv): string {
  const explicit = env.REMEDIATION_PYTHON?.trim();
  if (explicit) return explicit;
  const venv = join(REMEDIATION_ROOT, ".venv/bin/python");
  if (existsSync(venv)) return venv;
  return "python3";
}

function runPython(python: string, pdfPath: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(python, ["-m", "remediation.enqueue_fix", "--pdf", pdfPath], {
      cwd: REMEDIATION_ROOT,
      env: {
        ...env,
        PYTHONPATH: [join(REMEDIATION_ROOT, "src"), env.PYTHONPATH].filter(Boolean).join(":"),
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolvePromise(stdout.trim());
      else reject(new Error((stderr || stdout || `enqueue exited ${code}`).split("\n")[0]));
    });
  });
}
