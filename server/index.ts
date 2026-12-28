import { createServer } from "http";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import { app } from "./app";
import { ENV } from "./_core/env";
import { ensureDatabaseSchema } from "./migrate";
import { configureTelegramWebhook } from "./telegram";
import { drainSchedulerWork, startScheduler } from "./scheduler";
import { closeDatabase, ensureChainSyncCaptureReady, startChainSync, stopChainSync } from "./db/core";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function registerDefaultTelegramWebhook() {
  if (!ENV.defaultTelegramBotToken || !ENV.publicBaseUrl.startsWith("https://")) return;
  try {
    await configureTelegramWebhook(ENV.defaultTelegramBotToken, ENV.publicBaseUrl);
    console.log("[Telegram] Webhook registered for the default bot.");
  } catch (error) {
    console.error("[Telegram] Failed to register the default bot webhook", error instanceof Error ? error.message : error);
  }
}

async function startServer() {
  // Create every table before serving: the deploy build already migrates on
  // Vercel, but a self-hosted `pnpm start` has no build-time migration step.
  // This is best-effort and never blocks the server on a database outage.
  await ensureDatabaseSchema();
  // Journal capture must exist BEFORE the first application write is
  // accepted: migration 0080 creates the journal tables but no triggers,
  // and a write committed before its table's trigger exists leaves no
  // journal entry for replay (or deletion proof for a later sweep).
  // Best-effort per hop inside, so a database outage cannot block boot.
  await ensureChainSyncCaptureReady();
  // The built-in scheduler: while this process lives it ticks the enabled
  // automation rows on an interval (and any request can kick it too), so no
  // external scheduling service is required. The stop function is kept so
  // shutdown can halt new ticks before draining the in-flight ones.
  const stopScheduler = startScheduler();
  // Chain-wide runtime sync: the serving database's change journal is
  // replayed to every other reachable hop on an interval, so each fallback
  // always holds a serving-capable copy (and failback waits for catch-up).
  const stopChainSyncLoop = startChainSync();
  const server = createServer(app);
  let shutdownStarted = false;
  const shutdown = (signal: string) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    stopScheduler();
    stopChainSyncLoop();
    stopChainSync();
    console.log(`[Nova] ${signal} received; closing HTTP server and database pool.`);
    server.close(error => {
      if (error) {
        console.error("[Nova] HTTP server shutdown failed", error);
        process.exitCode = 1;
      }
      // Wait for scheduler work (inline runs, dispatches) to settle before
      // the pool closes, so a tick cannot reopen a pool nothing will close.
      // .finally keeps the pool closing even if draining itself reports a
      // failure.
      void drainSchedulerWork().finally(() => closeDatabase());
    });
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));

  // API and scheduled routes are mounted by ./app before this static fallback.
  const staticPath =
    process.env.NODE_ENV === "production"
      ? path.resolve(__dirname, "public")
      : path.resolve(__dirname, "..", "dist", "public");

  app.use(express.static(staticPath));
  app.get("*", (_req, res) => {
    res.sendFile(path.join(staticPath, "index.html"));
  });

  const port = Number(process.env.PORT ?? 3000);
  server.listen(port, () => {
    console.log(`Nova server listening on http://localhost:${port}`);
    void registerDefaultTelegramWebhook();
  });
}

startServer().catch(error => {
  console.error(error);
  process.exit(1);
});
