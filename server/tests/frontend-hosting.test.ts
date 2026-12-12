import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { createApp } from '../src/app.js';

describe('same-origin frontend hosting', () => {
  let dist: string;
  beforeAll(() => {
    dist = mkdtempSync(join(tmpdir(), 'marketkz-frontend-'));
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><div id="root">MarketKZ app</div>');
    writeFileSync(join(dist, 'assets', 'app.js'), 'console.log("app")');
  });
  afterAll(() => { rmSync(dist, { recursive: true, force: true }); });

  it('serves the SPA for browser routes and built assets from the API origin', async () => {
    const query = vi.fn();
    const app = createApp({ query } as unknown as Pool, { frontendDistPath: dist });
    const page = await request(app).get('/profile').set('Accept', 'text/html');
    const asset = await request(app).get('/assets/app.js');
    expect(page.status).toBe(200);
    expect(page.text).toContain('MarketKZ app');
    expect(asset.status).toBe(200);
    expect(asset.text).toContain('console.log');
    expect(query).not.toHaveBeenCalled();
  });

  it('keeps unknown API paths as JSON 404s and does not return the SPA as an asset', async () => {
    const app = createApp({ query: vi.fn() } as unknown as Pool, { frontendDistPath: dist });
    const api = await request(app).get('/api/v1/not-a-route').set('Accept', 'text/html');
    const asset = await request(app).get('/missing.js').set('Accept', '*/*');
    expect(api.status).toBe(404);
    expect(api.body).toEqual({ error: 'Not found' });
    expect(asset.status).toBe(404);
    expect(asset.body).toEqual({ error: 'Not found' });
  });
});
