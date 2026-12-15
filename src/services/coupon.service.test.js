const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks: load } = require('../testUtils/loadWithMocks');

function setup({ enabled = false, rows = [] } = {}) {
  const coupons = structuredClone(rows);
  const matchesCode = (c, code) => (typeof code === 'string' ? c.code === code : code.in.includes(c.code));
  const prisma = {
    coupon: {
      findUnique: async ({ where }) => structuredClone(coupons.find(c => c.code === where.code) || null),
      upsert: async ({ where, update, create }) => {
        const row = coupons.find(c => c.code === where.code);
        if (row) return Object.assign(row, update);
        const created = { id: `c-${create.code}`, usedCount: 0, ...create };
        coupons.push(created);
        return created;
      },
      updateMany: async ({ where, data }) => {
        const hit = coupons.filter(c => matchesCode(c, where.code) && (where.isActive === undefined || c.isActive === where.isActive));
        hit.forEach(c => Object.assign(c, data));
        return { count: hit.length };
      },
    },
    couponUsage: { count: async () => 0 },
  };
  const service = load('services/coupon.service.js', {
    '../config/prisma': prisma,
    '../config/env': { enableTestCoupons: enabled },
  });
  const find = (code) => coupons.find(c => c.code === code);
  return { service, coupons, find };
}

// What older versions left in every database: active, unlimited 100% coupons.
const LEGACY_TEST_ROWS = [
  { id: 'f', code: 'FREE100', discountType: 'PERCENTAGE', discountValue: 100, isActive: true, usedCount: 12 },
  { id: 't', code: 'TESTFREE', discountType: 'PERCENTAGE', discountValue: 100, isActive: true, usedCount: 40 },
];

test('by default the test coupons are deactivated on startup and never created', async () => {
  const ctx = setup({ rows: LEGACY_TEST_ROWS });
  await ctx.service.ensureDefaultCoupons();
  assert.equal(ctx.find('FREE100').isActive, false);
  assert.equal(ctx.find('TESTFREE').isActive, false);

  const fresh = setup();
  await fresh.service.ensureDefaultCoupons();
  assert.equal(fresh.find('FREE100'), undefined);
  assert.equal(fresh.find('TESTFREE'), undefined);
  assert.equal(fresh.find('WELCOME20').isActive, true);
  assert.equal(fresh.find('FLAT500').isActive, true);
});

test('FREE100 and TESTFREE are refused when disabled, even if re-activated by hand', async () => {
  const ctx = setup({ rows: LEGACY_TEST_ROWS });
  for (const code of ['FREE100', 'testfree']) {
    const result = await ctx.service.validateCoupon({ code, userId: 'u1', amountInr: 100000 });
    assert.equal(result.valid, false, code);
  }
});

test('restarting no longer re-activates or overwrites a coupon an admin changed', async () => {
  const ctx = setup({ rows: [{ id: 'w', code: 'WELCOME20', discountType: 'PERCENTAGE', discountValue: 10, isActive: false, usedCount: 5 }] });
  await ctx.service.ensureDefaultCoupons();
  assert.equal(ctx.find('WELCOME20').isActive, false);
  assert.equal(ctx.find('WELCOME20').discountValue, 10);
});

test('with ENABLE_TEST_COUPONS=true the test coupons exist and make a booking free', async () => {
  const ctx = setup({ enabled: true, rows: [{ ...LEGACY_TEST_ROWS[0], isActive: false }] });
  await ctx.service.ensureDefaultCoupons();
  assert.equal(ctx.find('FREE100').isActive, true);
  assert.equal(ctx.find('TESTFREE').isActive, true);
  const result = await ctx.service.validateCoupon({ code: 'TESTFREE', userId: 'u1', amountInr: 100000 });
  assert.equal(result.valid, true);
  assert.equal(result.finalAmount, 0);
});

test('normal coupons still validate', async () => {
  const ctx = setup();
  await ctx.service.ensureDefaultCoupons();
  const result = await ctx.service.validateCoupon({ code: 'WELCOME20', userId: 'u1', amountInr: 100000 });
  assert.equal(result.valid, true);
  assert.equal(result.finalAmount, 80000);
});
