import "dotenv/config";
import express from "express";
import type { ErrorRequestHandler } from "express";
import multer from "multer";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./auth.ts";
import { healthRouter } from "./routes/health.ts";
import { documentsRouter } from "./routes/documents.ts";
import { env } from "./env.ts";

const app = express();

app.use(express.json());

// Better Auth handles all /api/auth/* routes (login, signup, session, org management)
app.all("/api/auth/*", toNodeHandler(auth));

app.use(healthRouter);
app.use("/api/documents", documentsRouter);

// Must be the last middleware — Express identifies error handlers by the 4-arg signature.
const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof multer.MulterError || (err instanceof Error && err.message === "Only PDF files are accepted")) {
    res.status(400).json({ error: err.message });
    return;
  }
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
};
app.use(errorHandler);

app.listen(env.PORT, () => {
  console.log(`API running on http://localhost:${env.PORT}`);
});
