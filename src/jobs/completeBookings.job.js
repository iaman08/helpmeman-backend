// Marks finished sessions COMPLETED so they stop showing as "upcoming" forever,
// reviews unlock, and the mentor's earning is credited for delivered work only.
const { completeFinishedBookings } = require('../services/bookingCompletion.service');

async function completeFinishedSessions() {
  try {
    const count = await completeFinishedBookings();
    if (count > 0) console.log(`[bookings] Marked ${count} finished session(s) COMPLETED`);
    return count;
  } catch (err) {
    console.error('[completeFinishedSessions] Error:', err.message);
    return 0;
  }
}

module.exports = { completeFinishedSessions };
