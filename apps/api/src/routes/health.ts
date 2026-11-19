import { Router } from "express";
import { db } from "../db/index.ts";
import { sql } from "drizzle-orm";

export const healthRouter = Router();

healthRouter.get("/health", async (_req, res) => {
  try {
    await db.execute(sql`SELECT 1`);
    res.json({ status: "ok" });
  } catch {
    res.status(503).json({ status: "error", detail: "database unreachable" });
  }
});
