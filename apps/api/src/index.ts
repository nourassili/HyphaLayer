import "dotenv/config";
import express from "express";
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

app.listen(env.PORT, () => {
  console.log(`API running on http://localhost:${env.PORT}`);
});
