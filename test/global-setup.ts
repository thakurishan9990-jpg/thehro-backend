import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createDb } from '../src/db/client.js';

export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://thehro:thehro@localhost:5432/thehro_test';
  const { db, sql } = createDb(url);
  await sql`drop schema if exists public cascade`;
  await sql`drop schema if exists drizzle cascade`;
  await sql`create schema public`;
  await migrate(db, { migrationsFolder: './drizzle' });
  await sql.end();
}
