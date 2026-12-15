const { test } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { loadWithMocks: load } = require('../testUtils/loadWithMocks');

const SECRET = 'test-secret';
const env = { jwtSecret: SECRET };

// ── 2FA tempToken ─────────────────────────────────────────────────────────────

function loadAuthService() {
  return load('services/auth.service.js', {
    '../config/env': env,
    '../config/prisma': { user: { findUnique: async ({ where }) => ({ id: where.id, role: 'ADMIN' }) } },
    '../config/supabase': { auth: { getUser: async () => ({ data: { user: null }, error: { message: 'not a supabase token' } }) } },
    './user.service': {},
  });
}

test('verifySession rejects the 2FA tempToken as a session', async () => {
  const auth = loadAuthService();
  const tempToken = jwt.sign({ userId: 'admin-1', is2FAPending: true }, SECRET, { expiresIn: '5m' });
  await assert.rejects(auth.verifySession(tempToken), /Two-factor verification required/);
});

test('verifySession still accepts a normal app access token', async () => {
  const auth = loadAuthService();
  const token = jwt.sign({ userId: 'admin-1', email: 'a@x.test', role: 'ADMIN' }, SECRET, { expiresIn: '7d' });
  const user = await auth.verifySession(token);
  assert.equal(user.id, 'admin-1');
});
