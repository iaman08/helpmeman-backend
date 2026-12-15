const prisma = require('../config/prisma');
const config = require('../config/env');
const { createMeetingEvent, isValidMeetLink } = require('./googleMeet.service');
const { sendNotification } = require('./notification.service');
const { sendBookingConfirmationEmails } = require('./email.service');
const { recordCouponUsage } = require('./coupon.service');

/**
 * Payment confirmation for a booking can be triggered twice: by the browser's
 * verify-payment call after checkout, and by Razorpay's payment.captured webhook
 * (which also covers the case where the browser never got to report it). Both
 * paths use this module so a booking is confirmed, earned and announced once.
 */

/**
 * Atomically move a booking from PENDING/UNPAID to CONFIRMED/PAID.
 * Returns { confirmed, booking } where confirmed is false when someone else
 * (or an earlier retry) already claimed it.
 */
async function claimPaidBooking({ bookingId, paymentId }) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) return { confirmed: false, reason: 'NOT_FOUND', booking: null };
  if (booking.paymentStatus === 'PAID') return { confirmed: false, reason: 'ALREADY_PAID', booking };
  if (booking.status !== 'PENDING') return { confirmed: false, reason: 'NOT_PENDING', booking };

  const claimed = await prisma.booking.updateMany({
    where: { id: bookingId, status: 'PENDING', paymentStatus: 'UNPAID' },
    data: { status: 'CONFIRMED', paymentStatus: 'PAID', paymentId },
  });
  if (claimed.count === 0) return { confirmed: false, reason: 'ALREADY_PAID', booking };

  return {
    confirmed: true,
    booking: { ...booking, status: 'CONFIRMED', paymentStatus: 'PAID', paymentId },
  };
}

/**
 * Everything that happens once a booking is paid: Meet link, mentor earning,
 * session count, chat thread, coupon usage, emails and notifications.
 * Must only be called by the request that won claimPaidBooking().
 */
async function finishBookingConfirmation(booking) {
  const fullBooking = await prisma.booking.findUnique({
    where: { id: booking.id },
    include: {
      user: true,
      mentor: {
        include: {
          user: { select: { id: true, name: true, email: true } },
        },
      },
    },
  });

  // Step 1: Create Google Calendar event + Meet link (mentor is host)
  const { googleEventId, meetLink } = await createMeetingEvent({
    booking: fullBooking,
    mentor: fullBooking.mentor,
    user: fullBooking.user,
    timezone: fullBooking.mentor.googleCalendarTimezone,
  });
  const mentorCustom = fullBooking.mentor?.customMeetLink || fullBooking.mentor?.googleCalendarId || null;
  const finalMeetLink = (meetLink && isValidMeetLink(meetLink))
    ? meetLink
    : (mentorCustom && isValidMeetLink(mentorCustom) ? mentorCustom : null);

  const confirmed = await prisma.booking.update({
    where: { id: booking.id },
    data: { googleEventId, meetLink: finalMeetLink },
  });

  // Step 2: Create mentor earning (platform fee deducted)
  const originalAmountInr = booking.amountPaidINR || booking.amountPaid;
  await prisma.earning.create({
    data: {
      mentorId: booking.mentorId,
      bookingId: booking.id,
      amount: Math.floor(originalAmountInr * (1 - config.platformFeePercent / 100)),
    },
  });

  // Step 3: Increment mentor session count
  await prisma.mentor.update({
    where: { id: booking.mentorId },
    data: { totalSessions: { increment: 1 } },
  });

  // Step 4: Link chat thread to this booking
  await prisma.chatThread.updateMany({
    where: { userId: booking.userId, mentorId: booking.mentorId },
    data: { bookingId: booking.id, status: 'BOOKED' },
  });

  // Step 5: If coupon was used on a paid booking, record coupon usage
  if (booking.couponCode) {
    const coupon = await prisma.coupon.findUnique({ where: { code: booking.couponCode } });
    if (coupon) {
      await recordCouponUsage({
        couponId: coupon.id,
        userId: booking.userId,
        bookingId: booking.id,
      });
    }
  }

  // Step 6: Send confirmation emails to both mentor and mentee (non-blocking)
  sendBookingConfirmationEmails({
    booking: confirmed,
    mentor: fullBooking.mentor,
    user: fullBooking.user,
    meetLink: finalMeetLink,
  }).catch((err) => console.error('[booking] Email send error:', err.message));

  // Step 7: In-app notifications for both users (non-blocking)
  Promise.all([
    sendNotification({
      userId: booking.userId,
      type: 'BOOKING_CONFIRMED',
      title: 'Session confirmed! 🎉',
      body: `Your session with ${fullBooking.mentor.displayName} is confirmed. Your Google Meet link is ready.`,
      metadata: { bookingId: booking.id, meetLink: finalMeetLink },
      sendEmail: false,
    }),
    sendNotification({
      mentorId: booking.mentorId,
      type: 'NEW_BOOKING',
      title: 'New session booked! 📅',
      body: `${fullBooking.user.name} booked a ${booking.durationMinutes}-minute session with you. Meet link: ${finalMeetLink}`,
      metadata: { bookingId: booking.id, userId: booking.userId, meetLink: finalMeetLink },
      sendEmail: false,
    }),
  ]).catch((err) => console.error('[booking] In-app notification error:', err.message));

  return { confirmed, meetLink: finalMeetLink };
}

/**
 * Confirm a booking from a Razorpay payment object captured by the webhook.
 * The webhook has no browser to report the outcome, so this is the only chance
 * to finish the booking: if finishing fails, the mentee is told the payment is
 * being handled and an admin has to look at it.
 */
async function confirmFromPayment(payment, event = {}) {
  // The payment entity may not repeat notes/amount; the order entity always does.
  const order = event?.payload?.order?.entity || {};
  const bookingId = payment?.notes?.bookingId || order?.notes?.bookingId;
  if (!bookingId) return { confirmed: false, reason: 'NO_BOOKING_ID' };

  if (payment?.status !== 'captured') return { confirmed: false, reason: 'NOT_CAPTURED' };

  // The payment must cover this booking's exact amount and currency.
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) return { confirmed: false, reason: 'NOT_FOUND' };
  if (payment.amount !== booking.amountPaid || (payment.currency || order.currency) !== booking.currency) {
    console.error(`[webhook] Payment ${payment.id} does not match booking ${bookingId} amount/currency`);
    return { confirmed: false, reason: 'AMOUNT_MISMATCH' };
  }

  const claim = await claimPaidBooking({ bookingId, paymentId: payment.id });
  if (!claim.confirmed) {
    // Razorpay retries webhooks. If we already finished this booking, the
    // retry is a no-op (which also means it must not fail).
    if (claim.reason === 'ALREADY_PAID') return { confirmed: true, alreadyConfirmed: true, bookingId };
    // A booking cancelled between checkout and capture must not be revived, but
    // somebody was charged for it, so tell the mentee instead of staying silent.
    if (claim.reason === 'NOT_PENDING') {
      console.error(`[webhook] Payment ${payment.id} captured for booking ${bookingId} which is ${claim.booking?.status}; needs a manual refund.`);
      sendNotification({
        userId: claim.booking?.userId,
        type: 'BOOKING_PAYMENT_ISSUE',
        title: 'Your payment needs attention',
        body: 'A payment went through for a session that is no longer active. Our team will contact you about a refund.',
        metadata: { bookingId },
      }).catch(() => {});
    }
    return { confirmed: false, reason: claim.reason };
  }

  try {
    await finishBookingConfirmation(claim.booking);
  } catch (err) {
    console.error(`[webhook] Booking ${bookingId} was paid but finishing confirmation failed:`, err.message);
    sendNotification({
      userId: claim.booking.userId,
      type: 'BOOKING_PAYMENT_ISSUE',
      title: 'We received your payment',
      body: 'Your payment went through but we could not finish setting up the session. Our team is on it and will confirm your session shortly.',
      metadata: { bookingId },
    }).catch(() => {});
    return { confirmed: false, reason: 'FINISH_FAILED' };
  }

  return { confirmed: true, bookingId };
}


module.exports = { claimPaidBooking, finishBookingConfirmation, confirmFromPayment };
