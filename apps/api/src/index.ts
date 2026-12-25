import { loadConfig, validateConfig } from '@ia-foss/core';
import { buildServer } from './server.js';

const config = loadConfig(process.env);

for (const p of validateConfig(config)) {
  const line = `[config:${p.severity}] ${p.path}: ${p.message}`;
  if (p.severity === 'error') {
    // Refuse to boot on a hard config error (e.g. non-isolated origins in public mode).
    // eslint-disable-next-line no-console
    console.error(line);
    process.exit(1);
  }
  // eslint-disable-next-line no-console
  console.warn(line);
}

const app = buildServer(config);
const port = Number(process.env.PORT ?? 8080);

app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});

// Asked to stop (a deploy sends SIGTERM, then kills after its stop timeout — 10 s unless the
// compose file says otherwise): close in an orderly way so the import in progress is put back
// in the queue (server.ts, `preClose`) and carries on at the next start. Never waits past 8.5 s:
// an import that could not be put back in time is found and put back at the next start anyway.
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'stopping; imports in progress carry on at the next start');
    setTimeout(() => process.exit(0), 8500).unref();
    void app
      .close()
      .catch((err) => app.log.error(err))
      .finally(() => process.exit(0));
  });
}
