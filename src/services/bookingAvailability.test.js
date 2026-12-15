const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks: load } = require('../testUtils/loadWithMocks');

function setup(rows = []) {
  const updates = [];
  const prisma = {
    booking: {
      // Applies the same rule the service asks the DB for: CONFIRMED, or PENDING
      // and UNPAID and created after the hold cutoff.
      findMany: async ({ where }) => structuredClone(rows.filter((b) => {
        if (b.mentorId !== where.mentorId) return false;
        return where.OR.some((clause) =>
          clause.status === 'CONFIRMED'
            ? b.status === 'CONFIRMED'
            : b.status === clause.status && b.paymentStatus === clause.paymentStatus && new Date(b.createdAt) >= clause.createdAt.gte);
      })),
      updateMany: async ({ where, data }) => {
        const hit = rows.filter(b => b.status === where.status && b.paymentStatus === where.paymentStatus && new Date(b.createdAt) < where.createdAt.lt);
        hit.forEach(b => Object.assign(b, data));
        updates.push(data);
        return { count: hit.length };
      },
    },
  };
  return { service: load('services/bookingAvailability.service.js', { '../config/prisma': prisma }), rows };
}

const BASE = Date.now();
const mins = (n) => new Date(BASE + n * 60 * 1000);
const booking = (o) => ({ mentorId: 'm', status: 'CONFIRMED', paymentStatus: 'PAID', durationMinutes: 30, createdAt: mins(-120), ...o });

test('duration is validated against the mentor schedule, not the client', () => {
  const { service } = setup();
  const mentor = { sessionDuration: 30 };
  assert.equal(service.resolveDuration(undefined, mentor), 30);
  assert.equal(service.resolveDuration('45', mentor), 45);
  for (const bad of [0, 1, 4, 241, 100000, 12.5, 'abc', -30]) {
    assert.throws(() => service.resolveDuration(bad, mentor), /INVALID_DURATION/, String(bad));
  }
});

test('existing bookings are compared by their own length', async () => {
  const { service } = setup([
    booking({ id: 'long', scheduledAt: mins(60), durationMinutes: 60 }),     // 10:00-11:00
  ]);
  // a 30-minute session starting when the 60-minute one starts, +40 min: overlaps
  const hit = await service.findOverlappingBooking({ mentorId: 'm', start: mins(100), durationMinutes: 30 });
  assert.equal(hit?.id, 'long');
  // starting after it ends: free
  assert.equal(await service.findOverlappingBooking({ mentorId: 'm', start: mins(121), durationMinutes: 30 }), null);
  // ending exactly when it starts: free
  assert.equal(await service.findOverlappingBooking({ mentorId: 'm', start: mins(30), durationMinutes: 30 }), null);
});

test('an unpaid booking only blocks the slot inside the checkout hold', async () => {
  const { service } = setup([
    booking({ id: 'fresh', status: 'PENDING', paymentStatus: 'UNPAID', scheduledAt: mins(120), createdAt: mins(-2) }),
    booking({ id: 'stale', status: 'PENDING', paymentStatus: 'UNPAID', scheduledAt: mins(200), createdAt: mins(-40) }),
  ]);
  assert.equal((await service.findOverlappingBooking({ mentorId: 'm', start: mins(120), durationMinutes: 30 }))?.id, 'fresh');
  assert.equal(await service.findOverlappingBooking({ mentorId: 'm', start: mins(200), durationMinutes: 30 }), null);
});

test('cancelled and completed bookings never block a slot', async () => {
  const { service } = setup([
    booking({ id: 'c', status: 'CANCELLED', scheduledAt: mins(60) }),
    booking({ id: 'done', status: 'COMPLETED', scheduledAt: mins(120) }),
  ]);
  assert.equal(await service.findOverlappingBooking({ mentorId: 'm', start: mins(60), durationMinutes: 30 }), null);
  assert.equal(await service.findOverlappingBooking({ mentorId: 'm', start: mins(120), durationMinutes: 30 }), null);
});

test('the sweep cancels only unpaid bookings past the hold and releases their slots', async () => {
  const { service, rows } = setup([
    booking({ id: 'held', status: 'PENDING', paymentStatus: 'UNPAID', createdAt: mins(-2) }),
    booking({ id: 'abandoned', status: 'PENDING', paymentStatus: 'UNPAID', createdAt: mins(-16) }),
    booking({ id: 'paid', status: 'CONFIRMED', paymentStatus: 'PAID', createdAt: mins(-60) }),
  ]);
  assert.equal(await service.releaseExpiredBookings(), 1);
  const byId = (id) => rows.find(r => r.id === id);
  assert.equal(byId('abandoned').status, 'CANCELLED');
  assert.equal(byId('abandoned').cancelledBy, 'system');
  assert.equal(byId('held').status, 'PENDING');
  assert.equal(byId('paid').status, 'CONFIRMED');
});
