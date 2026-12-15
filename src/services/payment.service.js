const Razorpay = require('razorpay');
const crypto = require('crypto');
const config = require('../config/env');

const razorpay = new Razorpay({
  key_id: config.razorpay.keyId,
  key_secret: config.razorpay.keySecret,
});

const isLiveRazorpay = config.razorpay.keyId?.startsWith('rzp_live_');
if (config.razorpay.keyId) {
  console.log(`[Razorpay] Initialized in ${isLiveRazorpay ? 'LIVE 🟢' : 'TEST 🟡'} mode (${config.razorpay.keyId.slice(0, 12)}...)`);
} else {
  console.warn('[Razorpay] ⚠️ Warning: RAZORPAY_KEY_ID is not configured.');
}

async function createOrder({ amount, currency = 'INR', receipt, notes = {} }) {
  const order = await razorpay.orders.create({
    amount, // in paise
    currency,
    receipt,
    notes,
  });
  return order;
}

function verifyPaymentSignature({ orderId, paymentId, signature }) {
  const generatedSignature = crypto
    .createHmac('sha256', config.razorpay.keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  try {
    return crypto.timingSafeEqual(
      Buffer.from(generatedSignature, 'hex'),
      Buffer.from(signature, 'hex')
    );
  } catch {
    return false;
  }
}

function verifyWebhookSignature(body, signature) {
  if (!signature || !config.razorpay.webhookSecret) return false;
  const payload = Buffer.isBuffer(body) ? body : (typeof body === 'string' ? body : JSON.stringify(body));
  const generatedSignature = crypto
    .createHmac('sha256', config.razorpay.webhookSecret)
    .update(payload)
    .digest('hex');

  try {
    return crypto.timingSafeEqual(
      Buffer.from(generatedSignature, 'hex'),
      Buffer.from(signature, 'hex')
    );
  } catch {
    return false;
  }
}

/**
 * A valid checkout signature only proves Razorpay issued this order/payment
 * pair to our account. It says nothing about WHICH booking the order was for
 * or how much was paid, so any cheap payment could be replayed to confirm an
 * expensive booking. Fetch both objects from Razorpay and check they belong to
 * this booking and cover its exact amount.
 *
 * @returns {Promise<string|null>} null when the payment pays for the booking,
 *   otherwise a short reason it does not.
 */
async function checkPaymentForBooking({ booking, orderId, paymentId }) {
  const [order, payment] = await Promise.all([
    razorpay.orders.fetch(orderId),
    razorpay.payments.fetch(paymentId),
  ]);
  return paymentMismatch({ booking, order, payment });
}

function paymentMismatch({ booking, order, payment }) {
  const orderBookingId = order?.notes?.bookingId;
  const receiptMatches = order?.receipt === `booking_${booking.id}`;
  if (orderBookingId ? orderBookingId !== booking.id : !receiptMatches) {
    return 'Payment order does not belong to this booking.';
  }
  if (order.amount !== booking.amountPaid || order.currency !== booking.currency) {
    return 'Payment order amount does not match this booking.';
  }
  if (payment?.order_id !== order.id) {
    return 'Payment does not belong to this order.';
  }
  if (payment.amount !== order.amount || payment.currency !== order.currency) {
    return 'Paid amount does not match this booking.';
  }
  // 'authorized' is accepted as before: the account auto-captures payments.
  if (!['captured', 'authorized'].includes(payment.status)) {
    return `Payment is ${payment.status || 'not completed'}.`;
  }
  return null;
}

async function initiateRefund(paymentId, amount) {
  const refund = await razorpay.payments.refund(paymentId, {
    amount,
    speed: 'normal',
  });
  return refund;
}

module.exports = {
  razorpay,
  createOrder,
  verifyPaymentSignature,
  verifyWebhookSignature,
  checkPaymentForBooking,
  paymentMismatch,
  initiateRefund,
};
