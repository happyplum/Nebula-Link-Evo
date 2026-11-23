import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { LocalAdminGuard } from './local-admin-guard.js';

describe('LocalAdminGuard', () => {
  it('accepts Vite same-origin fetches when the backend is reached through its proxy', async () => {
    const app = createApp();
    const response = await app.inject({
      method: 'GET',
      url: '/session',
      headers: {
        host: '127.0.0.1:3001',
        origin: 'http://localhost:5173',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toHaveProperty('token');
    await app.close();
  });

  it('accepts browser same-origin requests that carry Sec-Fetch-Site and Referer without Origin', async () => {
    const app = createApp();
    const response = await app.inject({
      method: 'GET',
      url: '/read',
      headers: {
        host: 'localhost:5173',
        'sec-fetch-site': 'same-origin',
        referer: 'http://localhost:5173/admin',
      },
    });

    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it('rejects cross-origin, wildcard-only and non-loopback browser sources', async () => {
    const app = createApp(['*']);
    const crossOrigin = await app.inject({
      method: 'GET',
      url: '/session',
      headers: { host: 'localhost:3001', origin: 'https://attacker.example' },
    });
    const nonLoopback = await app.inject({
      method: 'GET',
      url: '/session',
      headers: { host: 'localhost:3001', origin: 'http://192.168.1.2:5173' },
    });
    const missingProvenance = await app.inject({
      method: 'GET',
      url: '/session',
      headers: { host: 'localhost:3001' },
    });

    expect(crossOrigin.statusCode).toBe(403);
    expect(nonLoopback.statusCode).toBe(403);
    expect(missingProvenance.statusCode).toBe(403);
    await app.close();
  });

  it('requires the session token for writes even from a trusted browser origin', async () => {
    const app = createApp();
    const response = await app.inject({
      method: 'POST',
      url: '/write',
      headers: {
        host: '127.0.0.1:3001',
        origin: 'http://localhost:5173',
      },
    });

    expect(response.statusCode).toBe(403);
    await app.close();
  });
});

function createApp(origins = ['http://localhost:5173']): ReturnType<typeof Fastify> {
  const app = Fastify();
  const guard = new LocalAdminGuard(origins);
  app.get('/session', (request) => guard.session(request));
  app.get('/read', (request) => {
    guard.assertRead(request);
    return { ok: true };
  });
  app.post('/write', (request, reply) => {
    try {
      guard.assertWrite(request);
      return { ok: true };
    } catch (error) {
      reply.status(403);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });
  return app;
}
