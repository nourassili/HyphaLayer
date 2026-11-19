import { Queue } from "bullmq";
import IORedis from "ioredis";
import type { PdfAnalysisJobData } from "@hyphalayer/types";
import { env } from "../env.ts";

export const connection = new IORedis(env.REDIS_URL, {
  maxRetriesPerRequest: null, // required by BullMQ
});

export const pdfAnalysisQueue = new Queue<PdfAnalysisJobData>("pdf-analysis", {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 500 },
  },
});
