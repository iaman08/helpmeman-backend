const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks: load } = require('../testUtils/loadWithMocks');

const env = { platformFeePercent: 20 };
const BASE = Date.now();
const mins = (n) => new Date(BASE + n * 60 * 1000);

function setup(rows) {
  const earnings = [];
  const matches = (row, where) => Object.entries(where).every(([k, v]) => row[k] === v);
  const prisma = {
    booking: {
      findMany: async ({ where }) => structuredClone(rows.filter(b => b.status === where.status && new Date(b.scheduledAt) < where.scheduledAt.lt)),
      findUnique: async ({ where }) => structuredClone(rows.find(b => b.id === where.id)),
      updateMany: async ({ where, data }) => {
        const hit = rows.filter(b => matches(b, where));
        hit.forEach(b => Object.assign(b, data));
        return { count: hit.length };
      },
    },
    earning: {
      findFirst: async ({ where }) => earnings.find(e => e.bookingId === where.bookingId) || null,
      create: async ({ data }) => { earnings.push(data); return data; },
    },
  };
  return {
    service: load('services/bookingCompletion.service.js', { '../config/prisma': prisma, '../config/env': env }),
    rows, earnings, byId: (id) => rows.find(r => r.id === id),
  };
}

const confirmed = (o) => ({ status: 'CONFIRMED', paymentStatus: 'PAID', durationMinutes: 30, amountPaidINR: 100000, amountPaid: 100000, ...o });

test('a confirmed session that has ended is completed and credited once', async () => {
  const ctx = setup([confirmed({ id: 'b1', mentorId: 'm', bookingId: 'b1', scheduledAt: mins(-120) })]);
  assert.equal(await ctx.service.completeFinishedBookings({ now: mins(0) }), 1);
  assert.equal(ctx.byId('b1').status, 'COMPLETED');
  assert.deepEqual(ctx.earnings, [{ mentorId: 'm', bookingId: 'b1', amount: 80000 }]);
});

test('a session still running or within the grace period is not completed', async () => {
  const ctx = setup([
    confirmed({ id: 'running', mentorId: 'm', scheduledAt: mins(-10) }),
    confirmed({ id: 'grace', mentorId: 'm', scheduledAt: mins(-50) }), // ended 20 min ago
  ]);
  assert.equal(await ctx.service.completeFinishedBookings({ now: mins(0) }), 0);
  assert.equal(ctx.byId('running').status, 'CONFIRMED');
  assert.equal(ctx.byId('grace').status, 'CONFIRMED');
});

test('running the sweep again never pays the mentor twice', async () => {
  const ctx = setup([confirmed({ id: 'b1', mentorId: 'm', scheduledAt: mins(-120) })]);
  await ctx.service.completeFinishedBookings({ now: mins(0) });
  // even if the booking were pushed back to CONFIRMED, the earning already exists
  ctx.byId('b1').status = 'CONFIRMED';
  await ctx.service.completeFinishedBookings({ now: mins(0) });
  assert.equal(ctx.earnings.length, 1);
});

test('cancelled or no-show sessions are never completed or credited', async () => {
  const ctx = setup([
    confirmed({ id: 'c', mentorId: 'm', status: 'CANCELLED', scheduledAt: mins(-120) }),
    confirmed({ id: 'n', mentorId: 'm', status: 'NO_SHOW', scheduledAt: mins(-120) }),
  ]);
  assert.equal(await ctx.service.completeFinishedBookings({ now: mins(0) }), 0);
  assert.equal(ctx.earnings.length, 0);
});

test('a free session completes without creating an earning', async () => {
  const ctx = setup([confirmed({ id: 'free', mentorId: 'm', scheduledAt: mins(-120), amountPaid: 0, amountPaidINR: 0 })]);
  assert.equal(await ctx.service.completeFinishedBookings({ now: mins(0) }), 1);
  assert.equal(ctx.byId('free').status, 'COMPLETED');
  assert.equal(ctx.earnings.length, 0);
});

test('a session without an end time yet (long session) is left alone', async () => {
  const ctx = setup([confirmed({ id: 'long', mentorId: 'm', scheduledAt: mins(-20), durationMinutes: 120 })]);
  assert.equal(await ctx.service.completeFinishedBookings({ now: mins(0) }), 0);
  assert.equal(ctx.byId('long').status, 'CONFIRMED');
});
