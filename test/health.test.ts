import { afterAll, describe, expect, it } from 'vitest';
import { app, sql } from './helpers.js';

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
});
