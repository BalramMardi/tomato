import http from 'node:http';
import { createTomatoApp } from './app.js';
import { loadConfig } from './config.js';

async function main() {
  const config = loadConfig();
  const tomato = createTomatoApp(config);
  await tomato.init();

  if (config.mode === 'worker' || config.mode === 'all') {
    tomato.dispatchWorker.start();
    console.log(`[tomato] async dispatch worker started (mode=${config.mode})`);
  }

  let server: http.Server | null = null;
  if (config.mode === 'api' || config.mode === 'all') {
    server = http.createServer(tomato.app);
    tomato.realtimeGateway.attachWebSocket(server);
    await new Promise<void>((resolve) => {
      server!.listen(config.port, '0.0.0.0', () => resolve());
    });
    console.log(
      `[tomato] API listening on http://localhost:${config.port} (docs: /docs, db: ${tomato.db.kind}, geo: ${tomato.locationStore.kind}, evalHooks: ${config.enableEvalHooks})`,
    );
  }

  const shutdown = async (signal: string) => {
    console.log(`[tomato] received ${signal}, shutting down gracefully...`);
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await tomato.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[tomato] fatal startup error:', err);
  process.exit(1);
});
