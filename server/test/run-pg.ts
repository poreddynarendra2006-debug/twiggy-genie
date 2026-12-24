/** `npm run test:pg`: the server tests through the real `pg` driver (sets the variable on any OS). */
import { spawnSync } from 'node:child_process';
const r = spawnSync('npx vitest run server', { stdio: 'inherit', shell: true, env: { ...process.env, TEST_PG: '1' } });
process.exit(r.status ?? 1);
