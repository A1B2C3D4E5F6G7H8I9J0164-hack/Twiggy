import { readFileSync } from 'node:fs';
import type { Db } from './db.ts';

const load = (name: string) => JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), 'utf8'));

/** Loads the dataset once; a no-op if restaurants are already present. */
export async function seed(db: Db) {
  if ((await db.countRestaurants()) > 0) return;
  await db.tx(async (q) => {
    await q.seedCatalog(load('restaurants'), load('dishes'));
  });
}
