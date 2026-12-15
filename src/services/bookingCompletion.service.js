const prisma = require('../config/prisma');
const config = require('../config/env');

// A session is complete once its scheduled end has passed.
const GRACE_MINUTES = 30;

function sessionEnd(booking) {
  return new Date(new Date(booking.scheduledAt).getTime() + (booking.durationMinutes || 30) * 60 * 1000);
}

/**
 * Mentor earnings for a finished session, net of the platform fee.
 * Zero-amount sessions (100% coupon, free mentor) earn nothing, as before.
 */
async function createEarningForBooking(booking) {
  const amountInr = booking.amountPaidINR || booking.amountPaid || 0;
  const netAmount = Math.floor(amountInr * (1 - config.platformFeePercent / 100));
  if (netAmount <= 0) return null;
  return prisma.earning.create({
    data: { mentorId: booking.mentorId, bookingId: booking.id, amount: netAmount },
  });
}

/**
 * Marks CONFIRMED bookings whose session has ended as COMPLETED and credits the
 * mentor's Earning then. Earnings used to be created when the payment was taken,
 * before anything was delivered, and were never reversed; this way a cancelled
 * or missed session never produces an earning and reviews (which require
 * COMPLETED) become possible.
 *
 * Safe to run repeatedly and from several instances: the CONFIRMED -> COMPLETED
 * claim is atomic, so only one run creates the Earning.
 */
async function completeFinishedBookings({ now = new Date(), graceMinutes = GRACE_MINUTES } = {}) {
  const candidates = await prisma.booking.findMany({
    where: { status: 'CONFIRMED', scheduledAt: { lt: now } },
    select: { id: true, scheduledAt: true, durationMinutes: true },
  });

  const due = candidates.filter((b) => sessionEnd(b).getTime() + graceMinutes * 60 * 1000 < now.getTime());
  let completed = 0;

  for (const candidate of due) {
    const claim = await prisma.booking.updateMany({
      where: { id: candidate.id, status: 'CONFIRMED' },
      data: { status: 'COMPLETED' },
    });
    if (claim.count === 0) continue; // another run or instance got there first

    const booking = await prisma.booking.findUnique({ where: { id: candidate.id } });
    const existingEarning = await prisma.earning.findFirst({ where: { bookingId: candidate.id } });
    if (!existingEarning) await createEarningForBooking(booking);
    completed += 1;
  }

  return completed;
}

module.exports = { GRACE_MINUTES, sessionEnd, createEarningForBooking, completeFinishedBookings };
