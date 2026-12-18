import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db/client.js';

const config = loadConfig();
const { db, sql } = createDb(config.DATABASE_URL);
const app = createApp({ db, config });
afterAll(() => sql.end());

describe('app skeleton', () => {
  it('reports healthy when the database answers', async () => {
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('returns JSON 404 for unknown routes', async () => {
    const res = await app.request('/nope');
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
  });

  it('has the seeded demo hotel', async () => {
    const rows = await sql`select slug from hotels where slug = 'deodar-view'`;
    expect(rows.length).toBe(1);
  });
});
