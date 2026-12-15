const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks: load, mockResponse: response } = require('../testUtils/loadWithMocks');

// ── Booking detail ────────────────────────────────────────────────────────────

test('booking detail selects only public mentor fields', async () => {
  let args;
  const user = load('controllers/user.controller.js', {
    '../config/prisma': { booking: { findFirst: async (a) => { args = a; return { id: 'b1' }; } } },
  });
  const res = response();
  await user.getBookingDetail({ params: { id: 'b1' }, user: { id: 'u1' } }, res);
  assert.equal(res.statusCode, 200);
  const { select } = args.include.mentor;
  assert.ok(select, 'mentor must use an explicit select');
  for (const secret of ['googleAccessToken', 'googleRefreshToken', 'institutionEmail', 'user']) {
    assert.equal(select[secret], undefined, `${secret} must not be returned`);
  }
});
