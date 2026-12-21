import { createDb, migrate, setDb, type Db } from '../src/db/client';
import { seed } from '../src/db/seed';
import { createEvalUser, type ProfileInput } from '../src/services/auth';
import { resetCatalogCache } from '../src/services/catalog';

export async function freshDb(): Promise<Db> {
  const db = createDb({ memory: true });
  await migrate(db);
  await seed(db);
  resetCatalogCache();
  setDb(db);
  return db;
}

export async function makeUser(db: Db, profile: Partial<ProfileInput> = {}) {
  return createEvalUser(db, { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000, ...profile });
}
