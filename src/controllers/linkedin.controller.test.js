const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks: load, mockResponse: response } = require('../testUtils/loadWithMocks');

const env = { jwtSecret: 'test-secret', frontendUrl: 'https://app.test' };

// ── LinkedIn callback ─────────────────────────────────────────────────────────

function linkedinCtx({ stateUserId = null, users = [], connections = [], profile = {} } = {}) {
  const rows = { users: structuredClone(users), connections };
  const normalized = { linkedinId: 'li-1', name: 'LI User', email: 'victim@x.test', emailVerified: true, ...profile };
  const prisma = {
    user: {
      findUnique: async ({ where }) => rows.users.find(u => (where.id ? u.id === where.id : u.email === where.email)) || null,
      create: async ({ data }) => { const u = { id: `new-${rows.users.length}`, ...data }; rows.users.push(u); return u; },
      update: async ({ where, data }) => Object.assign(rows.users.find(u => u.id === where.id), data),
    },
    linkedInConnection: {
      findUnique: async ({ where }) => {
        const c = rows.connections.find(c => c.linkedinUserId === where.linkedinUserId);
        return c ? { ...c, user: rows.users.find(u => u.id === c.userId) } : null;
      },
    },
  };
  const controller = load('controllers/linkedin.controller.js', {
    '../config/env': env,
    '../config/prisma': prisma,
    '../services/linkedin.service': {
      verifyState: () => ({ userId: stateUserId, returnPath: '/become-a-mentor' }),
      exchangeCodeForTokens: async () => ({ access_token: 'li-token' }),
      fetchLinkedInProfile: async () => ({}),
      normalizeLinkedInProfile: () => normalized,
      saveLinkedInData: async () => {},
    },
    '../services/auth.service': { invalidateCachedUser() {} },
    '../services/auditLog.service': { logAuditEvent: async () => {} },
    '../utils/jwt': { generateAccessToken: ({ userId }) => `access-${userId}`, generateRefreshToken: () => 'refresh' },
  });
  return { controller, rows };
}

async function callback(ctx) {
  const res = response();
  await ctx.controller.handleOAuthCallback({ query: { code: 'c', state: 's' } }, res);
  return res.redirectUrl;
}

test('signed-out LinkedIn login cannot take over an existing account by email', async () => {
  const ctx = linkedinCtx({ users: [{ id: 'victim', email: 'victim@x.test', role: 'STUDENT' }] });
  const url = await callback(ctx);
  assert.equal(url.searchParams.get('linkedinError'), 'account_exists');
  assert.equal(url.searchParams.get('token'), null);
  assert.equal(ctx.rows.users[0].role, 'STUDENT');
});

test('LinkedIn login never signs in an admin, even with a linked LinkedIn account', async () => {
  const ctx = linkedinCtx({
    users: [{ id: 'admin', email: 'admin@x.test', role: 'ADMIN' }],
    connections: [{ linkedinUserId: 'li-1', userId: 'admin' }],
  });
  const url = await callback(ctx);
  assert.equal(url.searchParams.get('linkedinError'), 'password_login_required');
  assert.equal(url.searchParams.get('token'), null);
});

test('LinkedIn login refuses 2FA-enabled accounts', async () => {
  const ctx = linkedinCtx({
    users: [{ id: 'm', email: 'm@x.test', role: 'MENTOR', twoFactorEnabled: true }],
    connections: [{ linkedinUserId: 'li-1', userId: 'm' }],
  });
  const url = await callback(ctx);
  assert.equal(url.searchParams.get('linkedinError'), 'password_login_required');
});

test('returning LinkedIn mentor is signed in through the linked connection', async () => {
  const ctx = linkedinCtx({
    users: [{ id: 'm', email: 'other@x.test', role: 'MENTOR' }],
    connections: [{ linkedinUserId: 'li-1', userId: 'm' }],
  });
  const url = await callback(ctx);
  assert.equal(url.searchParams.get('linkedin'), 'success');
  assert.equal(url.searchParams.get('token'), 'access-m');
});

test('new LinkedIn account with an unverified email is refused', async () => {
  const ctx = linkedinCtx({ profile: { email: 'new@x.test', emailVerified: false } });
  const url = await callback(ctx);
  assert.equal(url.searchParams.get('linkedinError'), 'email_unverified');
  assert.equal(ctx.rows.users.length, 0);
});

test('new LinkedIn account with a verified email creates a mentor user', async () => {
  const ctx = linkedinCtx({ profile: { email: 'new@x.test' } });
  const url = await callback(ctx);
  assert.equal(url.searchParams.get('linkedin'), 'success');
  assert.equal(ctx.rows.users[0].email, 'new@x.test');
  assert.equal(ctx.rows.users[0].role, 'MENTOR');
});

test('signed-in user connects LinkedIn to their own account regardless of LinkedIn email', async () => {
  const ctx = linkedinCtx({
    stateUserId: 'me',
    users: [{ id: 'me', email: 'me@x.test', role: 'STUDENT' }, { id: 'victim', email: 'victim@x.test', role: 'STUDENT' }],
  });
  const url = await callback(ctx);
  assert.equal(url.searchParams.get('token'), 'access-me');
  assert.equal(ctx.rows.users[1].role, 'STUDENT');
});
