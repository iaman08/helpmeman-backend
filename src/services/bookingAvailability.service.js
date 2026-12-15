const prisma = require('../config/prisma');

// An unpaid checkout holds its slot only briefly. Razorpay's checkout popup is
// typically open for a few minutes; anything left PENDING longer than this was
// abandoned (closed tab, failed verification, order creation error) and must not
// block the mentor's calendar forever.
const HOLD_MINUTES = 15;

function holdCutoff(now = new Date()) {
  return new Date(now.getTime() - HOLD_MINUTES * 60 * 1000);
}

/**
 * Bookings that currently occupy a mentor's calendar: confirmed ones, plus
 * unpaid ones that are still inside the checkout hold window.
 */
function activeBookingWhere(mentorId, now = new Date()) {
  return {
    mentorId,
    OR: [
      { status: 'CONFIRMED' },
      { status: 'PENDING', paymentStatus: 'UNPAID', createdAt: { gte: holdCutoff(now) } },
    ],
  };
}

/**
 * Validates the requested session length against the mentor's own duration and
 * returns the duration that will actually be booked and charged.
 */
function resolveDuration(requested, mentor) {
  const fallback = mentor.sessionDuration || 30;
  const value = Number(requested);
  if (requested === undefined || requested === null || requested === '') return fallback;
  if (!Number.isInteger(value) || value < 5 || value > 240) {
    const err = new Error('INVALID_DURATION');
    err.status = 400;
    throw err;
  }
  return value;
}

/**
 * Returns the first existing booking that overlaps [start, start + durationMs).
 * Existing bookings are compared by THEIR OWN length, not the new session's
 * length: a 60-minute session at 10:00 must block a 30-minute one at 10:40.
 */
async function findOverlappingBooking({ mentorId, start, durationMinutes, excludeBookingId, now = new Date() }) {
  const end = new Date(start.getTime() + durationMinutes * 60 * 1000);
  const candidates = await prisma.booking.findMany({
    where: activeBookingWhere(mentorId, now),
    select: { id: true, scheduledAt: true, durationMinutes: true },
  });
  return candidates.find((b) => {
    if (b.id === excludeBookingId) return false;
    const startMs = new Date(b.scheduledAt).getTime();
    const endMs = startMs + (b.durationMinutes || 30) * 60 * 1000;
    return startMs < end.getTime() && endMs > start.getTime();
  }) || null;
}

/**
 * Cancels unpaid bookings whose checkout hold expired so their slots free up.
 * Returns the number of bookings released.
 */
async function releaseExpiredBookings(now = new Date()) {
  const { count } = await prisma.booking.updateMany({
    where: {
      status: 'PENDING',
      paymentStatus: 'UNPAID',
      createdAt: { lt: holdCutoff(now) },
    },
    data: {
      status: 'CANCELLED',
      cancelledBy: 'system',
      cancellationReason: 'Payment was not completed in time.',
    },
  });
  return count;
}

module.exports = {
  HOLD_MINUTES,
  holdCutoff,
  activeBookingWhere,
  resolveDuration,
  findOverlappingBooking,
  releaseExpiredBookings,
};
