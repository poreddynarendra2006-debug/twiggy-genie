/**
 * `npm run dev:mock`: the real server, MCP tools and database (in memory), with
 * a rule-based stand-in for the LLM. For working on the UI without an API key.
 */
import { mountChat } from '../src/agent/routes';
import { createApp } from '../src/app';
import { tickSimulator } from '../src/services/orders';
import { freshDb } from './helpers';
import { mockModel } from './mock-model';

const db = await freshDb();
setInterval(() => void tickSimulator(db), 1000);
createApp(db, { mountChat: mountChat(db, () => mockModel) }).listen(3100, () => console.log('MOCK LLM server on http://localhost:3100'));
