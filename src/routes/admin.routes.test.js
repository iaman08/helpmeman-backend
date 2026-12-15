const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks: load } = require('../testUtils/loadWithMocks');

// ── Admin bulk delete ─────────────────────────────────────────────────────────

test('delete-all mentors is limited to SUPER_ADMIN', () => {
  const routes = [];
  const router = new Proxy({}, {
    get: (_t, method) => (routePath, ...handlers) => { routes.push({ method, routePath, handlers }); },
  });
  load('routes/admin.routes.js', {
    express: { Router: () => router },
    '../middleware/roleGuard': { roleGuard: (...roles) => Object.assign(() => {}, { roles }) },
  });
  const route = routes.find(r => r.method === 'post' && r.routePath === '/mentors/delete-all');
  assert.ok(route, 'delete-all route registered');
  assert.ok(route.handlers.some(h => h.roles && h.roles.length === 1 && h.roles[0] === 'SUPER_ADMIN'));
});
