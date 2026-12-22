import { mountChat } from './agent/routes';
import { createApp } from './app';
import { config } from './config';
import { getDb } from './db/client';
import { ensureSeeded } from './db/seed';
import { tickSimulator } from './services/orders';

const db = getDb();
const seeded = await ensureSeeded(db);
if (seeded) console.log(`[boot] seeded ${seeded.restaurants} restaurants and ${seeded.dishes} dishes`);

const app = createApp(db, { mountChat: mountChat(db) });

// Order-status simulator. Tracking also advances orders on read, so a sleeping
// instance (Render free tier) still reports the right status when it wakes.
setInterval(() => tickSimulator(db).catch((e) => console.error('[simulator]', e)), 2000).unref();

app.listen(config.port, () => {
  console.log(`[boot] Twiggy on ${config.publicUrl}  (MCP: ${config.publicUrl}/mcp, db: ${config.databaseUrl ? 'postgres' : 'pglite'})`);
});
