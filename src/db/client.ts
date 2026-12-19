import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.js';

export function createDb(url: string, opts: { max?: number } = {}) {
  // prepare:false keeps us compatible with Supabase's transaction pooler (port 6543).
  const sql = postgres(url, { prepare: false, max: opts.max ?? 10, onnotice: () => {} });
  return { db: drizzle(sql, { schema }), sql };
}

export type Db = ReturnType<typeof createDb>['db'];

/** A db handle or an open transaction — both can run queries. */
export type DbOrTx = Db | Parameters<Parameters<Db['transaction']>[0]>[0];
