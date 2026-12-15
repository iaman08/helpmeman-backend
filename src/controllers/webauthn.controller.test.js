const { test } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { loadWithMocks: load, mockResponse: response } = require('../testUtils/loadWithMocks');

const SECRET = 'test-secret';
const env = { jwtSecret: SECRET };

// ── Passkeys and the 2FA tempToken ───────────────────────────────────────────

function loadWebauthn() {
  return load('controllers/webauthn.controller.js', {
    '../config/env': env,
    '../config/prisma': {
      user: { findUnique: async ({ where }) => ({ id: where.id, twoFactorEnabled: true, mentor: null }) },
      passkeyCredential: { findMany: async () => [] },
    },
    '../services/webauthn.service': { generateRegOptions: async () => ({ challenge: 'c' }) },
  });
}

test('passkey registration refuses a 2FA tempToken (password-only attacker cannot add a key)', async () => {
  const webauthn = loadWebauthn();
  const tempToken = jwt.sign({ userId: 'admin-1', is2FAPending: true }, SECRET);
  const res = response();
  await webauthn.getRegistrationOptions({ headers: { authorization: `Bearer ${tempToken}` }, body: {}, query: {} }, res);
  assert.equal(res.statusCode, 401);
});

test('passkey listing still works with a tempToken during the 2FA prompt', async () => {
  const webauthn = loadWebauthn();
  const tempToken = jwt.sign({ userId: 'admin-1', is2FAPending: true }, SECRET);
  const res = response();
  await webauthn.listCredentials({ headers: { authorization: `Bearer ${tempToken}` }, body: {}, query: {} }, res);
  assert.equal(res.statusCode, 200);
});
