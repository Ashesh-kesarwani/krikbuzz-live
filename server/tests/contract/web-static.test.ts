import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';

describe('single-service static web hosting (contract)', () => {
  let dir: string;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'krikbuzz-web-'));
    await mkdir(path.join(dir, 'assets'), { recursive: true });
    await writeFile(
      path.join(dir, 'index.html'),
      '<!doctype html><html><head><title>Krikbuzz Live</title></head><body><div id="root">Krikbuzz SPA shell</div></body></html>',
    );
    await writeFile(path.join(dir, 'assets', 'app.js'), 'console.log("krikbuzz asset");');
    await writeFile(path.join(dir, 'sw.js'), 'self.addEventListener("install", () => undefined);');
    app = createApp({ webDistDir: dir });
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('serves the SPA shell at / and on client-side routes with no-cache and SPA-friendly CSP', async () => {
    for (const url of ['/', '/matches/demo', '/ask?matchId=demo']) {
      const response = await request(app).get(url).set('Accept', 'text/html');
      expect(response.status, url).toBe(200);
      expect(response.headers['content-type']).toMatch(/text\/html/);
      expect(response.headers['cache-control']).toBe('no-cache');
      expect(response.text).toContain('Krikbuzz SPA shell');
      const csp = response.headers['content-security-policy'] as string;
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain('https://fonts.googleapis.com');
      expect(csp).toContain('https://fonts.gstatic.com');
      expect(csp).toContain('connect-src');
    }
  });

  it('serves static assets and the service worker with appropriate cache headers', async () => {
    const asset = await request(app).get('/assets/app.js');
    expect(asset.status).toBe(200);
    expect(asset.headers['content-type']).toMatch(/javascript/);
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(asset.text).toContain('krikbuzz asset');

    const sw = await request(app).get('/sw.js');
    expect(sw.status).toBe(200);
    expect(sw.headers['cache-control']).toBe('no-cache');
  });

  it('keeps the API contract: health works and unknown /api routes still return JSON 404', async () => {
    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'ok' });

    const unknown = await request(app).get('/api/does-not-exist');
    expect(unknown.status).toBe(404);
    expect(unknown.headers['content-type']).toMatch(/application\/json/);
    expect(unknown.body).toMatchObject({ code: 'NOT_FOUND' });
    expect(JSON.stringify(unknown.body)).not.toContain('Krikbuzz SPA shell');
  });

  it('does not turn missing assets or /ws HTTP paths into the SPA shell', async () => {
    const missingAsset = await request(app).get('/assets/missing.js');
    expect(missingAsset.status).toBe(404);
    expect(missingAsset.headers['content-type']).toMatch(/application\/json/);
    expect(missingAsset.body).toMatchObject({ code: 'NOT_FOUND' });

    const wsHttp = await request(app).get('/ws');
    expect(wsHttp.status).toBe(404);
    expect(wsHttp.headers['content-type']).toMatch(/application\/json/);
    expect(wsHttp.body).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('disables static hosting when no built web directory exists', async () => {
    const apiOnly = createApp({ webDistDir: path.join(dir, 'missing-dir') });
    const root = await request(apiOnly).get('/');
    expect(root.status).toBe(404);
    expect(root.body).toMatchObject({ code: 'NOT_FOUND' });
  });
});
