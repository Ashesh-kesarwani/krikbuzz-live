import bcrypt from 'bcrypt';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { closePools, getPool } from '../../src/db/pool';
import type { SeedResult } from '../../src/db/seed';
import { errorHandler } from '../../src/http/errors';
import { requireAdmin, requireAuth } from '../../src/http/middleware/auth';
import { resetAndSeed } from '../helpers/db';

const app = createApp();

describe('auth API', () => {
  let seeded: SeedResult;

  beforeAll(async () => {
    await resetAndSeed(); // makes sure migrations exist before per-test resets
  });

  beforeEach(async () => {
    seeded = await resetAndSeed();
  });

  afterAll(async () => {
    await closePools();
  });

  describe('POST /api/auth/signup', () => {
    it('creates a fan account, returns {token,user} and stores a bcrypt hash', async () => {
      const response = await request(app).post('/api/auth/signup').send({
        email: '  NewFan@Example.com ',
        password: 'strongpass123',
        name: '  New Fan  ',
      });

      expect(response.status).toBe(201);
      expect(Object.keys(response.body).sort()).toEqual(['token', 'user']);
      expect(response.body.token).toEqual(expect.any(String));
      expect(response.body.user).toMatchObject({
        email: 'newfan@example.com',
        name: 'New Fan',
        role: 'fan',
      });
      expect(response.body.user.id).toEqual(expect.any(String));
      expect(response.body.user.password_hash).toBeUndefined();
      expect(JSON.stringify(response.body)).not.toContain('strongpass123');

      const row = await getPool().query<{ password_hash: string; role: string }>(
        'SELECT password_hash, role FROM users WHERE id = $1',
        [response.body.user.id],
      );
      expect(row.rows[0]!.role).toBe('fan');
      expect(row.rows[0]!.password_hash).toMatch(/^\$2[aby]\$/);
      expect(await bcrypt.compare('strongpass123', row.rows[0]!.password_hash)).toBe(true);

      const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${response.body.token}`);
      expect(me.status).toBe(200);
      expect(me.body.user).toEqual(response.body.user);
    });

    it('never lets a signup choose its own role', async () => {
      const response = await request(app).post('/api/auth/signup').send({
        email: 'climber@example.com',
        password: 'strongpass123',
        name: 'Role Climber',
        role: 'admin',
      });
      expect(response.status).toBe(201);
      expect(response.body.user.role).toBe('fan');
      const row = await getPool().query('SELECT role FROM users WHERE id = $1', [response.body.user.id]);
      expect(row.rows[0]!.role).toBe('fan');
    });

    it('rejects duplicate emails case-insensitively with 409 EMAIL_TAKEN', async () => {
      const first = await request(app)
        .post('/api/auth/signup')
        .send({ email: 'dupe@example.com', password: 'strongpass123', name: 'First' });
      expect(first.status).toBe(201);

      const second = await request(app)
        .post('/api/auth/signup')
        .send({ email: 'DUPE@example.com', password: 'anotherpass123', name: 'Second' });
      expect(second.status).toBe(409);
      expect(second.body).toMatchObject({ code: 'EMAIL_TAKEN' });
      expect(second.body.token).toBeUndefined();
    });

    it('validates email, password and name', async () => {
      const cases = [
        { email: 'not-an-email', password: 'strongpass123', name: 'A' },
        { email: 'a@example.com', password: 'short', name: 'A' },
        { email: 'a@example.com', password: 'x'.repeat(73), name: 'A' },
        { email: 'a@example.com', password: 'strongpass123', name: '   ' },
        { email: 'a@example.com', password: 'strongpass123' },
      ];
      for (const body of cases) {
        const response = await request(app).post('/api/auth/signup').send(body);
        expect(response.status).toBe(400);
        expect(response.body.code).toBe('VALIDATION_ERROR');
        expect(Array.isArray(response.body.details)).toBe(true);
      }
    });

    it('returns 400 for malformed JSON', async () => {
      const response = await request(app)
        .post('/api/auth/signup')
        .set('Content-Type', 'application/json')
        .send('{"email":');
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'Malformed JSON body', code: 'INVALID_JSON' });
    });
  });

  describe('POST /api/auth/login', () => {
    it('logs in the seeded fan and returns {token,user}', async () => {
      const response = await request(app)
        .post('/api/auth/login')
        .send({ email: env.SEED_FAN_EMAIL.toUpperCase(), password: env.SEED_FAN_PASSWORD });
      expect(response.status).toBe(200);
      expect(Object.keys(response.body).sort()).toEqual(['token', 'user']);
      expect(response.body.user).toMatchObject({
        id: seeded.fan.id,
        email: env.SEED_FAN_EMAIL,
        role: 'fan',
      });
      const payload = jwt.verify(response.body.token, env.JWT_SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
      expect(payload.sub).toBe(seeded.fan.id);
    });

    it('logs in the seeded admin and issues an admin token', async () => {
      const response = await request(app)
        .post('/api/auth/login')
        .send({ email: env.SEED_ADMIN_EMAIL, password: env.SEED_ADMIN_PASSWORD });
      expect(response.status).toBe(200);
      expect(response.body.user).toMatchObject({ id: seeded.admin.id, role: 'admin' });
    });

    it('returns the same 401 for wrong password and unknown email', async () => {
      const wrongPassword = await request(app)
        .post('/api/auth/login')
        .send({ email: env.SEED_FAN_EMAIL, password: 'wrong-password' });
      expect(wrongPassword.status).toBe(401);
      expect(wrongPassword.body).toMatchObject({ code: 'UNAUTHORIZED' });

      const unknownEmail = await request(app)
        .post('/api/auth/login')
        .send({ email: 'nobody@example.com', password: 'whatever123' });
      expect(unknownEmail.status).toBe(401);
      expect(unknownEmail.body).toEqual(wrongPassword.body);
    });

    it('validates the body', async () => {
      const response = await request(app).post('/api/auth/login').send({ email: 'bad', password: '' });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('bearer authentication and role guard', () => {
    const guardApp = express();
    guardApp.get('/protected', requireAuth, (req, res) => {
      res.json({ user: req.user });
    });
    guardApp.post('/admin', requireAuth, requireAdmin, (_req, res) => {
      res.json({ ok: true });
    });
    guardApp.use(errorHandler);

    async function tokenFor(email: string, password: string): Promise<string> {
      const response = await request(app).post('/api/auth/login').send({ email, password });
      return response.body.token as string;
    }

    it('rejects missing, malformed, tampered and expired tokens with 401', async () => {
      const missing = await request(app).get('/api/auth/me');
      expect(missing.status).toBe(401);
      expect(missing.body).toMatchObject({ code: 'UNAUTHORIZED' });

      const notBearer = await request(app).get('/api/auth/me').set('Authorization', 'Token abc');
      expect(notBearer.status).toBe(401);

      const fanToken = await tokenFor(env.SEED_FAN_EMAIL, env.SEED_FAN_PASSWORD);
      const tampered = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${fanToken.slice(0, -3)}abc`);
      expect(tampered.status).toBe(401);

      const expired = jwt.sign({ role: 'fan' }, env.JWT_SECRET, { subject: seeded.fan.id, expiresIn: -10 });
      const expiredResponse = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${expired}`);
      expect(expiredResponse.status).toBe(401);

      const wrongSecret = jwt.sign({ role: 'fan' }, 'another-secret-that-is-long-enough-1234567890', {
        subject: seeded.fan.id,
        expiresIn: '1h',
      });
      const forged = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${wrongSecret}`);
      expect(forged.status).toBe(401);
    });

    it('rejects deleted users even if their JWT is still valid', async () => {
      const fanToken = await tokenFor(env.SEED_FAN_EMAIL, env.SEED_FAN_PASSWORD);
      await getPool().query('DELETE FROM users WHERE id = $1', [seeded.fan.id]);
      const response = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${fanToken}`);
      expect(response.status).toBe(401);
    });

    it('allows fans on protected routes but blocks them from admin routes with 403', async () => {
      const fanToken = await tokenFor(env.SEED_FAN_EMAIL, env.SEED_FAN_PASSWORD);
      const adminToken = await tokenFor(env.SEED_ADMIN_EMAIL, env.SEED_ADMIN_PASSWORD);

      const protectedFan = await request(guardApp).get('/protected').set('Authorization', `Bearer ${fanToken}`);
      expect(protectedFan.status).toBe(200);
      expect(protectedFan.body.user.id).toBe(seeded.fan.id);

      const fanAdmin = await request(guardApp).post('/admin').set('Authorization', `Bearer ${fanToken}`);
      expect(fanAdmin.status).toBe(403);
      expect(fanAdmin.body).toMatchObject({ code: 'FORBIDDEN' });

      const adminAdmin = await request(guardApp).post('/admin').set('Authorization', `Bearer ${adminToken}`);
      expect(adminAdmin.status).toBe(200);

      const anonymous = await request(guardApp).post('/admin');
      expect(anonymous.status).toBe(401);
    });

    it('reads the role from the database, not from the token', async () => {
      const adminToken = await tokenFor(env.SEED_ADMIN_EMAIL, env.SEED_ADMIN_PASSWORD);
      await getPool().query(`UPDATE users SET role = 'fan' WHERE id = $1`, [seeded.admin.id]);
      const demoted = await request(guardApp).post('/admin').set('Authorization', `Bearer ${adminToken}`);
      expect(demoted.status).toBe(403);

      const fanToken = await tokenFor(env.SEED_FAN_EMAIL, env.SEED_FAN_PASSWORD);
      await getPool().query(`UPDATE users SET role = 'admin' WHERE id = $1`, [seeded.fan.id]);
      const promoted = await request(guardApp).post('/admin').set('Authorization', `Bearer ${fanToken}`);
      expect(promoted.status).toBe(200);
    });
  });
});
