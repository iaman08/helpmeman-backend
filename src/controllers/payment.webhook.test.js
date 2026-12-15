const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadWithMocks: load, mockResponse: response } = require('../testUtils/loadWithMocks');

const WEBHOOK_SECRET = '[SECRET_9a4e3a9e]';
const env = { razorpay: { webhookSecret: WEBHOOK_SECRET, keyId: 'rzp_test', keySecret: 'x' }, platformFeePercent: 20 };

function setup({ meetingFails = false } = {}) {
  const bookings = [
    { id: 'b1', userId: 'mentee', mentorId: 'mentor', status: 'PENDING', paymentStatus: 'UNPAID', amountPaid: 500000, amountPaidINR: 500000, currency: 'INR', durationMinutes: 30, couponCode: null, scheduledAt: new Date() },
  ];
  const earnings = [];
  const notifications = [];
  const matches = (row, where) => Object.entries(where).every(([k, v]) => row[k] === v);
  const prisma = {
    booking: {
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
    earning: { create: async ({ data }) => earnings.push(data) },
    mentor: { update: async () => ({}) },
    chatThread: { updateMany: async () => ({ count: 1 }) },
    coupon: { findUnique: async () => null },
  };
  const confirmation = load('services/bookingConfirmation.service.js', {
    '../config/prisma': prisma,
    '../config/env': env,
    './googleMeet.service': {
      createMeetingEvent: async () => {
        if (meetingFails) throw new Error('Google unavailable');
        return { googleEventId: 'ev1', meetLink: 'https://meet.google.com/abc-defg-hij' };
      },
      isValidMeetLink: () => true,
    },
    './notification.service': { sendNotification: async (n) => notifications.push(n) },
    './email.service': { sendBookingConfirmationEmails: async () => {} },
    './coupon.service': { recordCouponUsage: async () => {} },
  });
  const paymentService = load('services/payment.service.js', {
    '../config/env': env,
    razorpay: function Razorpay() { return {}; },
  });
  const controller = load('controllers/payment.controller.js', {
    '../config/prisma': prisma,
    '../services/payment.service': paymentService,
    '../services/bookingConfirmation.service': confirmation,
  });
  async function webhook(event) {
    const raw = Buffer.from(JSON.stringify(event));
    const signature = crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
    const res = response();
    await controller.handleWebhook({ rawBody: raw, body: event, headers: { 'x-razorpay-signature': signature } }, res);
    return res;
  }
  const captured = (overrides = {}) => ({
    event: 'payment.captured',
    payload: {
      payment: { entity: { id: 'pay_1', status: 'captured', amount: 500000, currency: 'INR', ...overrides } },
      order: { entity: { id: 'order_1', notes: { bookingId: 'b1' }, amount: 500000, currency: 'INR' } },
    },
  });
  return { controller, webhook, bookings, earnings, notifications, captured, booking: () => bookings[0] };
}

test('payment.captured confirms a booking whose browser never reported it', async () => {
  const ctx = setup();
  const res = await ctx.webhook(ctx.captured());
  assert.equal(res.statusCode, 200);
  assert.equal(ctx.booking().status, 'CONFIRMED');
  assert.equal(ctx.booking().paymentStatus, 'PAID');
  assert.equal(ctx.booking().paymentId, 'pay_1');
  assert.equal(ctx.booking().meetLink, 'https://meet.google.com/abc-defg-hij');
  // Earning is credited at COMPLETION now, not at payment (see bookingCompletion.service).
  assert.equal(ctx.earnings.length, 0);
  assert.ok(ctx.notifications.some(n => n.mentorId === 'mentor' && n.type === 'NEW_BOOKING'));
});

test('a webhook retry after verify-payment already confirmed is a no-op', async () => {
  const ctx = setup();
  ctx.bookings[0].status = 'CONFIRMED';
  ctx.bookings[0].paymentStatus = 'PAID';
  const res = await ctx.webhook(ctx.captured());
  assert.equal(res.statusCode, 200);
  assert.equal(ctx.earnings.length, 0);
});

test('a webhook with a bad signature is rejected and changes nothing', async () => {
  const ctx = setup();
  const event = ctx.captured();
  const res = response();
  await ctx.controller.handleWebhook({
    rawBody: Buffer.from(JSON.stringify(event)),
    body: event,
    headers: { 'x-razorpay-signature': crypto.createHmac('sha256', 'wrong-secret').update(JSON.stringify(event)).digest('hex') },
  }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(ctx.booking().status, 'PENDING');
});

test('a payment for the wrong amount does not confirm', async () => {
  const ctx = setup();
  await ctx.webhook(ctx.captured({ amount: 100 }));
  assert.equal(ctx.booking().status, 'PENDING');
  assert.equal(ctx.earnings.length, 0);
});

test('a captured payment for a cancelled booking is not revived and alerts the mentee', async () => {
  const ctx = setup();
  ctx.bookings[0].status = 'CANCELLED';
  await ctx.webhook(ctx.captured());
  assert.equal(ctx.booking().status, 'CANCELLED');
  assert.ok(ctx.notifications.some(n => n.userId === 'mentee' && n.type === 'BOOKING_PAYMENT_ISSUE'));
});

test('a payment without notes falls back to the order and still confirms', async () => {
  const ctx = setup();
  await ctx.webhook(ctx.captured({ notes: undefined }));
  assert.equal(ctx.booking().status, 'CONFIRMED');
});

test('if finishing fails the mentee is told the payment was received', async () => {
  const ctx = setup({ meetingFails: true });
  await ctx.webhook(ctx.captured());
  assert.equal(ctx.booking().paymentStatus, 'PAID');
  assert.ok(ctx.notifications.some(n => n.userId === 'mentee' && n.type === 'BOOKING_PAYMENT_ISSUE'));
});
