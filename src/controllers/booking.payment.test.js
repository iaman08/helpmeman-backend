const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadWithMocks: load, mockResponse: response } = require('../testUtils/loadWithMocks');

const KEY_SECRET = 'rzp-test-secret';
const env = { razorpay: { keyId: 'rzp_test_x', keySecret: KEY_SECRET }, platformFeePercent: 20 };
const sign = (orderId, paymentId) => crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');

// Razorpay state: order_A pays a cheap booking, order_B belongs to an expensive one.
function setup({ razorpayDown = false } = {}) {
  const rz = {
    orders: {
      order_A: { id: 'order_A', amount: 3300, currency: 'INR', receipt: 'booking_cheap', notes: { bookingId: 'cheap' } },
      order_B: { id: 'order_B', amount: 500000, currency: 'INR', receipt: 'booking_pricey', notes: { bookingId: 'pricey' } },
    },
    payments: {
      pay_A: { id: 'pay_A', order_id: 'order_A', amount: 3300, currency: 'INR', status: 'captured' },
      pay_B: { id: 'pay_B', order_id: 'order_B', amount: 500000, currency: 'INR', status: 'captured' },
      pay_failed: { id: 'pay_failed', order_id: 'order_B', amount: 500000, currency: 'INR', status: 'failed' },
    },
  };
  const lookup = (table) => async (id) => {
    if (razorpayDown) throw new Error('Razorpay unavailable');
    if (!rz[table][id]) throw new Error('not found');
    return structuredClone(rz[table][id]);
  };
  const paymentService = load('services/payment.service.js', {
    '../config/env': env,
    razorpay: function Razorpay() { return { orders: { fetch: lookup('orders') }, payments: { fetch: lookup('payments') } }; },
  });

  const bookings = [
    { id: 'cheap', userId: 'mentee', mentorId: 'mentor', status: 'PENDING', paymentStatus: 'UNPAID', amountPaid: 3300, amountPaidINR: 3300, currency: 'INR', durationMinutes: 30, scheduledAt: new Date() },
    { id: 'pricey', userId: 'mentee', mentorId: 'mentor', status: 'PENDING', paymentStatus: 'UNPAID', amountPaid: 500000, amountPaidINR: 500000, currency: 'INR', durationMinutes: 30, scheduledAt: new Date() },
  ];
  const matches = (row, where) => Object.entries(where).every(([k, v]) => row[k] === v);
  const prisma = {
    booking: {
      findFirst: async ({ where }) => structuredClone(bookings.find(b => matches(b, where)) || null),
      findUnique: async ({ where }) => {
        const b = bookings.find(x => x.id === where.id);
        return b && { ...structuredClone(b), user: { id: 'mentee', name: 'Mentee', email: 'm@x.test' }, mentor: { displayName: 'Mentor', user: { id: 'mu' } } };
      },
      updateMany: async ({ where, data }) => {
        const rows = bookings.filter(b => matches(b, where));
        rows.forEach(b => Object.assign(b, data));
        return { count: rows.length };
      },
      update: async ({ where, data }) => Object.assign(bookings.find(b => b.id === where.id), data),
    },
    earning: { create: async ({ data }) => data },
    mentor: { update: async () => ({}) },
    chatThread: { updateMany: async () => ({ count: 1 }) },
    coupon: { findUnique: async () => null },
  };
  const controller = load('controllers/booking.controller.js', {
    '../config/prisma': prisma,
    '../config/env': env,
    '../services/payment.service': paymentService,
    '../services/googleMeet.service': {
      createMeetingEvent: async () => ({ googleEventId: 'ev1', meetLink: 'https://meet.google.com/abc-defg-hij' }),
      isValidMeetLink: () => true,
    },
    '../services/notification.service': { sendNotification: async () => {} },
    '../services/email.service': { sendBookingConfirmationEmails: async () => {} },
    '../services/coupon.service': { recordCouponUsage: async () => {} },
    '../services/bookingConfirmation.service': load('services/bookingConfirmation.service.js', {
      '../config/prisma': prisma,
      '../config/env': env,
      './googleMeet.service': { createMeetingEvent: async () => ({ googleEventId: 'ev1', meetLink: 'https://meet.google.com/abc-defg-hij' }), isValidMeetLink: () => true },
      './notification.service': { sendNotification: async () => {} },
      './email.service': { sendBookingConfirmationEmails: async () => {} },
      './coupon.service': { recordCouponUsage: async () => {} },
    }),
  });
  const verify = async (bookingId, orderId, paymentId, signature = sign(orderId, paymentId)) => {
    const res = response();
    await controller.verifyPayment({
      params: { id: bookingId },
      user: { id: 'mentee' },
      body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature },
    }, res);
    return res;
  };
  const booking = (id) => bookings.find(b => b.id === id);
  return { verify, booking, paymentService };
}

test('a cheap payment cannot be replayed to confirm an expensive booking', async () => {
  const ctx = setup();
  assert.equal((await ctx.verify('cheap', 'order_A', 'pay_A')).statusCode, 200);
  const res = await ctx.verify('pricey', 'order_A', 'pay_A');
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /does not belong to this booking/);
  assert.equal(ctx.booking('pricey').status, 'PENDING');
  assert.equal(ctx.booking('pricey').paymentStatus, 'UNPAID');
});

test('the right payment confirms the booking with a meet link', async () => {
  const ctx = setup();
  const res = await ctx.verify('pricey', 'order_B', 'pay_B');
  assert.equal(res.statusCode, 200);
  assert.equal(ctx.booking('pricey').status, 'CONFIRMED');
  assert.equal(ctx.booking('pricey').paymentStatus, 'PAID');
  assert.equal(ctx.booking('pricey').paymentId, 'pay_B');
  assert.equal(ctx.booking('pricey').meetLink, 'https://meet.google.com/abc-defg-hij');
});

test('a booking whose amount differs from the order is rejected', async () => {
  const ctx = setup();
  ctx.booking('pricey').amountPaid = 400000;
  const res = await ctx.verify('pricey', 'order_B', 'pay_B');
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /amount does not match/);
  assert.equal(ctx.booking('pricey').status, 'PENDING');
});

test('a failed Razorpay payment does not confirm the booking', async () => {
  const ctx = setup();
  const res = await ctx.verify('pricey', 'order_B', 'pay_failed');
  assert.equal(res.statusCode, 400);
  assert.equal(ctx.booking('pricey').status, 'PENDING');
});

test('repeated and parallel verify calls confirm only once', async () => {
  const ctx = setup();
  const results = await Promise.all([1, 2, 3].map(() => ctx.verify('pricey', 'order_B', 'pay_B')));
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409, 409]);
  assert.equal((await ctx.verify('pricey', 'order_B', 'pay_B')).statusCode, 409);
  assert.equal(ctx.booking('pricey').paymentId, 'pay_B');
});

test('a cancelled booking cannot be revived by verifying a payment', async () => {
  const ctx = setup();
  ctx.booking('pricey').status = 'CANCELLED';
  const res = await ctx.verify('pricey', 'order_B', 'pay_B');
  assert.equal(res.statusCode, 409);
  assert.equal(ctx.booking('pricey').status, 'CANCELLED');
});

test('when Razorpay cannot be reached the booking stays pending and can be retried', async () => {
  const ctx = setup({ razorpayDown: true });
  const res = await ctx.verify('pricey', 'order_B', 'pay_B');
  assert.equal(res.statusCode, 502);
  assert.equal(ctx.booking('pricey').status, 'PENDING');
  assert.equal(ctx.booking('pricey').paymentStatus, 'UNPAID');
});

test('a forged signature is rejected before any Razorpay lookup', async () => {
  // Razorpay is "down": reaching the lookup would return 502, not 400.
  const ctx = setup({ razorpayDown: true });
  const forged = crypto.createHmac('sha256', 'wrong-secret').update('order_B|pay_B').digest('hex');
  const res = await ctx.verify('pricey', 'order_B', 'pay_B', forged);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /Invalid payment signature/);
  assert.equal(ctx.booking('pricey').status, 'PENDING');
});
