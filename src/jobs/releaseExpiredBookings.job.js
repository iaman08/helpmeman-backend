// Frees booking slots held by abandoned checkouts. Without this, a mentee who
// opens Razorpay and closes the tab leaves their own (and everyone else's) slot
// blocked by a PENDING booking that is never paid.
const { releaseExpiredBookings } = require('../services/bookingAvailability.service');

async function releaseExpiredHolds() {
  try {
    const count = await releaseExpiredBookings();
    if (count > 0) console.log(`[bookings] Released ${count} expired unpaid booking hold(s)`);
    return count;
  } catch (err) {
    console.error('[releaseExpiredHolds] Error:', err.message);
    return 0;
  }
}

module.exports = { releaseExpiredHolds };
