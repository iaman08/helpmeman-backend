/**
 * Booking Controller
 *
 * Handles the full booking lifecycle:
 * 1. createBooking      - Creates a pending booking + Razorpay order
 * 2. verifyPayment      - Verifies payment, creates Google Meet event, sends emails
 * 3. getMeetLink        - Returns the meet link for authorized users
 * 4. rescheduleBooking  - Updates booking time + Google Calendar event
 * 5. cancelBooking      - Cancels booking + Google Calendar event
 */

const prisma = require('../config/prisma');
const { createOrder, updateOrderNotes, verifyPaymentSignature, checkPaymentForBooking, initiateRefund } = require('../services/payment.service');
const { createMeetingEvent, updateMeetingEvent, cancelMeetingEvent, isValidMeetLink } = require('../services/googleMeet.service');
const { sendNotification } = require('../services/notification.service');
const { sendBookingConfirmationEmails } = require('../services/email.service');
const config = require('../config/env');
const exchangeRateService = require('../services/exchangeRate.service');
const { validateCoupon, recordCouponUsage } = require('../services/coupon.service');
const { claimPaidBooking, finishBookingConfirmation } = require('../services/bookingConfirmation.service');
const { resolveDuration, findOverlappingBooking } = require('../services/bookingAvailability.service');

// ── CREATE BOOKING ─────────────────────────────────────────────────────────────
async function createBooking(req, res) {
  try {
    const { mentorId, scheduledAt, durationMinutes = 30, currency, couponCode } = req.body;

    // Validate mentor exists and is active
    const mentor = await prisma.mentor.findFirst({
      where: { id: mentorId, isActive: true, approvalStatus: 'APPROVED' },
    });
    if (!mentor) return res.status(404).json({ error: 'Mentor not found or unavailable' });

    // Session length is chosen by the client, so validate it before it reaches
    // either the price or the overlap check.
    let duration;
    try {
      duration = resolveDuration(durationMinutes, mentor);
    } catch {
      return res.status(400).json({ error: 'Session length must be between 5 and 240 minutes.' });
    }
    const sessionStart = new Date(scheduledAt);
    if (Number.isNaN(sessionStart.getTime())) {
      return res.status(400).json({ error: 'Invalid session time.' });
    }

    // Reject a second booking over a session that is already held or booked.
    const overlap = await findOverlappingBooking({
      mentorId,
      start: sessionStart,
      durationMinutes: duration,
    });

    if (overlap) {
      return res.status(409).json({
        error: 'This time slot is already booked. Please choose a different time.',
      });
    }

    // Calculate base amount in INR paise (base currency)
    const sessionDuration = mentor.sessionDuration || 30;
    const baseAmountInr = Math.round(mentor.pricePerSession * (duration / sessionDuration));

    let discountAmountInr = 0;
    let finalAmountInr = baseAmountInr;
    let validatedCoupon = null;

    if (couponCode) {
      const couponRes = await validateCoupon({
        code: couponCode,
        userId: req.user.id,
        amountInr: baseAmountInr,
      });

      if (!couponRes.valid) {
        return res.status(400).json({ error: couponRes.error });
      }

      validatedCoupon = couponRes.coupon;
      discountAmountInr = couponRes.discountAmount;
      finalAmountInr = couponRes.finalAmount;
    }

    // Determine target currency
    let targetCurrency = 'INR';
    if (currency) {
      targetCurrency = currency.toUpperCase();
    } else if (req.user?.currency) {
      targetCurrency = req.user.currency.toUpperCase();
    }

    // ── CASE 1: 100% DISCOUNT / ZERO AMOUNT (Special Test Coupon or Free Booking) ──
    if (finalAmountInr === 0) {
      // Create confirmed booking immediately (bypass Razorpay order)
      const booking = await prisma.booking.create({
        data: {
          userId: req.user.id,
          mentorId,
          scheduledAt: new Date(scheduledAt),
          durationMinutes: duration,
          amountPaid: 0,
          currency: targetCurrency,
          amountPaidINR: 0,
          originalAmount: baseAmountInr,
          discountAmount: discountAmountInr,
          couponCode: validatedCoupon ? validatedCoupon.code : null,
          status: 'CONFIRMED',
          paymentStatus: 'PAID',
          paymentId: `COUPON_FREE_${validatedCoupon ? validatedCoupon.code : 'TEST'}_${Date.now()}`,
        },
      });

      // Record coupon usage
      if (validatedCoupon) {
        await recordCouponUsage({
          couponId: validatedCoupon.id,
          userId: req.user.id,
          bookingId: booking.id,
        });
      }

      // Fetch full booking data with mentor and user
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

      // Create Google Calendar event + Meet link (mentor is host)
      let finalMeetLink = fullBooking.mentor?.customMeetLink || fullBooking.mentor?.googleCalendarId || null;
      if (!isValidMeetLink(finalMeetLink)) finalMeetLink = null;
      let googleEventId = null;
      try {
        const meetEvent = await createMeetingEvent({
          booking: fullBooking,
          mentor: fullBooking.mentor,
          user: fullBooking.user,
          timezone: fullBooking.mentor.googleCalendarTimezone,
        });
        if (meetEvent?.meetLink && isValidMeetLink(meetEvent.meetLink)) finalMeetLink = meetEvent.meetLink;
        if (meetEvent?.googleEventId) googleEventId = meetEvent.googleEventId;

        await prisma.booking.update({
          where: { id: booking.id },
          data: { googleEventId, meetLink: finalMeetLink },
        });
      } catch (meetErr) {
        console.warn('[booking] Google Meet event creation failed:', meetErr.message);
        await prisma.booking.update({
          where: { id: booking.id },
          data: { meetLink: finalMeetLink },
        });
      }

      // Increment mentor session count
      await prisma.mentor.update({
        where: { id: booking.mentorId },
        data: { totalSessions: { increment: 1 } },
      });

      // Link chat thread to this booking
      await prisma.chatThread.updateMany({
        where: { userId: booking.userId, mentorId: booking.mentorId },
        data: { bookingId: booking.id, status: 'BOOKED' },
      });

      // Non-blocking confirmation emails
      sendBookingConfirmationEmails({
        booking: { ...booking, meetLink: finalMeetLink },
        mentor: fullBooking.mentor,
        user: fullBooking.user,
        meetLink: finalMeetLink,
      }).catch((err) => console.error('[booking] Email send error:', err.message));

      // In-app notifications & push (asynchronous, non-blocking, sendEmail: false since dedicated confirmation emails are already sent above)
      Promise.all([
        sendNotification({
          userId: booking.userId,
          type: 'BOOKING_CONFIRMED',
          title: 'Session confirmed! 🎉',
          body: `Your session with ${fullBooking.mentor.displayName} is confirmed. 100% coupon discount applied.`,
          metadata: { bookingId: booking.id, meetLink: finalMeetLink },
          sendEmail: false,
        }),
        sendNotification({
          mentorId: booking.mentorId,
          type: 'NEW_BOOKING',
          title: 'New session booked! 📅',
          body: `${fullBooking.user.name} booked a ${booking.durationMinutes}-minute session with you (Test/Free Coupon). Meet link: ${finalMeetLink}`,
          metadata: { bookingId: booking.id, userId: booking.userId, meetLink: finalMeetLink },
          sendEmail: false,
        }),
      ]).catch((err) => console.error('[booking] In-app notification error:', err.message));

      return res.json({
        booking: { ...booking, meetLink: finalMeetLink },
        order: null,
        razorpayKeyId: null,
        isFree: true,
        message: 'Booking confirmed with 100% discount!',
      });
    }

    // ── CASE 2: PAID BOOKING (with or without partial coupon discount) ─────────────
    const conversion = await exchangeRateService.convertInrToTarget(finalAmountInr, targetCurrency);

    // Create the Razorpay order first: if that fails, no PENDING booking is left
    // behind holding the slot until the expiry sweep finds it.
    const draftId = Math.random().toString(36).slice(2, 10);
    const order = await createOrder({
      amount: conversion.amount,
      currency: targetCurrency,
      receipt: `draft_${draftId}`,
      notes: { bookingId: draftId },
    });

    const booking = await prisma.booking.create({
      data: {
        userId: req.user.id,
        mentorId,
        scheduledAt: new Date(scheduledAt),
        durationMinutes: duration,
        amountPaid: conversion.amount,
        currency: targetCurrency,
        amountPaidINR: finalAmountInr,
        originalAmount: baseAmountInr,
        discountAmount: discountAmountInr,
        couponCode: validatedCoupon ? validatedCoupon.code : null,
        status: 'PENDING',
      },
    });

    // Tie the already-created order to the booking: the booking id is the only
    // thing the webhook and verify-payment look up from the payment.
    const linkedOrder = await updateOrderNotes(order.id, { bookingId: booking.id });
    if (!linkedOrder) {
      // Without the link the payment could never be matched to the booking.
      await prisma.booking.delete({ where: { id: booking.id } });
      throw new Error('Could not prepare the payment order');
    }

    res.json({ booking, order: linkedOrder, razorpayKeyId: config.razorpay.keyId, isFree: false });
  } catch (e) {
    console.error('[booking] createBooking error:', e);
    res.status(500).json({ error: 'Booking failed. Please try again.' });
  }
}

// ── VERIFY PAYMENT ─────────────────────────────────────────────────────────────
async function verifyPayment(req, res) {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    // Step 1: Verify Razorpay signature
    const valid = verifyPaymentSignature({
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature,
    });
    if (!valid) {
      return res.status(400).json({ error: 'Invalid payment signature. Payment not verified.' });
    }

    // Step 2: Fetch booking (must belong to requesting user)
    const booking = await prisma.booking.findFirst({
      where: { id: req.params.id, userId: req.user.id },
    });
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    if (booking.paymentStatus === 'PAID') {
      return res.status(409).json({ error: 'Payment already verified for this booking.' });
    }
    if (booking.status !== 'PENDING') {
      return res.status(409).json({
        error: 'This booking is no longer awaiting payment. If you were charged, please contact support.',
      });
    }

    // Step 2b: The signature alone does not tie the payment to this booking.
    // Check with Razorpay that it paid THIS booking's order, for its exact amount.
    let mismatch;
    try {
      mismatch = await checkPaymentForBooking({
        booking,
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
      });
    } catch (err) {
      console.error('[booking] Razorpay payment lookup failed:', err.message);
      return res.status(502).json({ error: 'Could not confirm the payment with Razorpay. Please try again in a moment.' });
    }
    if (mismatch) {
      console.warn(`[booking] verifyPayment rejected for booking ${booking.id}: ${mismatch}`);
      return res.status(400).json({ error: mismatch });
    }

    // Step 2c: Claim atomically — the webhook may be doing the same thing at the
    // same moment. Only the request that wins claims it and finishes it.
    const claimed = await claimPaidBooking({ bookingId: booking.id, paymentId: razorpay_payment_id });
    if (!claimed.confirmed) {
      return res.status(409).json({ error: 'Payment already verified for this booking.' });
    }

    const { confirmed, meetLink: finalMeetLink } = await finishBookingConfirmation(claimed.booking);

    res.json({
      booking: confirmed,
      meetLink: finalMeetLink,
      calendarConnected: true,
    });
  } catch (e) {
    console.error('[booking] verifyPayment error:', e);
    res.status(500).json({ error: 'Payment verification failed. Please contact support.' });
  }
}

// ── GET MEET LINK ──────────────────────────────────────────────────────────────
async function getMeetLink(req, res) {
  try {
    const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN';
    const where = isAdmin
      ? { id: req.params.id }
      : {
          id: req.params.id,
          OR: [{ userId: req.user.id }, { mentor: { userId: req.user.id } }],
        };

    const booking = await prisma.booking.findFirst({
      where,
      select: { meetLink: true, status: true, scheduledAt: true },
    });

    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    if (booking.status !== 'CONFIRMED') {
      return res.status(400).json({ error: 'Booking is not confirmed yet' });
    }

    const validMeet = booking.meetLink && isValidMeetLink(booking.meetLink) ? booking.meetLink : null;

    res.json({
      meetLink: validMeet,
      scheduledAt: booking.scheduledAt,
    });
  } catch (e) {
    console.error('[booking] getMeetLink error:', e);
    res.status(500).json({ error: 'Failed to get meet link' });
  }
}

// ── UPDATE MEET LINK (Mentor or Admin) ────────────────────────────────────────
async function updateMeetLink(req, res) {
  try {
    const { id } = req.params;
    let { meetLink, setAsDefault } = req.body;

    if (!meetLink || typeof meetLink !== 'string') {
      return res.status(400).json({ error: 'Google Meet link is required' });
    }

    meetLink = meetLink.trim();
    if (!meetLink.startsWith('http://') && !meetLink.startsWith('https://')) {
      meetLink = 'https://' + meetLink;
    }

    if (!isValidMeetLink(meetLink)) {
      return res.status(400).json({
        error: 'Please enter a valid Google Meet link (e.g. https://meet.google.com/abc-defg-hij)',
      });
    }

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: {
        mentor: true,
        user: true,
      },
    });

    if (!booking) return res.status(404).json({ error: 'Booking not found' });

    // Authorization: only mentor of this booking or admin can update
    const isMentor = booking.mentor?.userId === req.user.id;
    const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN';
    if (!isMentor && !isAdmin) {
      return res.status(403).json({ error: 'Only the session mentor can update the meeting link' });
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: { meetLink },
    });

    // Optionally update mentor's default meet link
    if (booking.mentorId && (setAsDefault || !booking.mentor?.customMeetLink)) {
      await prisma.mentor.update({
        where: { id: booking.mentorId },
        data: { customMeetLink: meetLink },
      }).catch(() => {});
    }

    // In-app notification for mentee
    if (booking.userId) {
      sendNotification({
        userId: booking.userId,
        type: 'BOOKING_UPDATE',
        title: 'Google Meet Link Ready',
        body: `${booking.mentor?.displayName || 'Your mentor'} updated the Google Meet link for your session.`,
        metadata: { bookingId: booking.id, meetLink },
      }).catch(() => {});
    }

    res.json({ success: true, meetLink: updated.meetLink });
  } catch (err) {
    console.error('[booking] updateMeetLink error:', err);
    res.status(500).json({ error: 'Failed to update meeting link' });
  }
}

// ── RESCHEDULE BOOKING ─────────────────────────────────────────────────────────
async function rescheduleBooking(req, res) {
  try {
    const { id } = req.params;
    const { scheduledAt } = req.body;

    if (!scheduledAt) {
      return res.status(400).json({ error: 'New schedule time is required' });
    }

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: {
        user: true,
        mentor: {
          include: { user: { select: { id: true, name: true, email: true } } },
        },
      },
    });

    if (!booking) return res.status(404).json({ error: 'Booking not found' });

    // Auth check: only the mentee or the mentor can reschedule
    if (booking.userId !== req.user.id && booking.mentor.userId !== req.user.id) {
      return res.status(403).json({ error: 'Unauthorized to reschedule this booking' });
    }

    // Check for new overlapping booking
    const newStart = new Date(scheduledAt);
    const newEnd = new Date(newStart.getTime() + booking.durationMinutes * 60 * 1000);
    const overlap = await prisma.booking.findFirst({
      where: {
        mentorId: booking.mentorId,
        id: { not: id }, // exclude current booking
        status: { in: ['CONFIRMED', 'PENDING'] },
        AND: [
          { scheduledAt: { lt: newEnd } },
          { scheduledAt: { gt: new Date(newStart.getTime() - booking.durationMinutes * 60 * 1000) } },
        ],
      },
    });
    if (overlap) {
      return res.status(409).json({ error: 'The new time slot is already booked. Choose another time.' });
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: { scheduledAt: new Date(scheduledAt) },
    });

    // Update Google Calendar event (non-blocking)
    if (booking.googleEventId) {
      updateMeetingEvent(
        booking.mentor,
        booking.googleEventId,
        scheduledAt,
        booking.durationMinutes,
        booking.mentor.googleCalendarTimezone
      ).catch((err) => console.error('[booking] Calendar update error:', err.message));
    }

    const msg = `Session rescheduled to ${new Date(scheduledAt).toLocaleString('en-IN', { timeZone: booking.mentor.googleCalendarTimezone || 'Asia/Kolkata' })}`;

    await Promise.all([
      sendNotification({
        userId: booking.userId,
        type: 'BOOKING_RESCHEDULED',
        title: 'Session rescheduled',
        body: msg,
        metadata: { bookingId: id },
      }),
      sendNotification({
        mentorId: booking.mentorId,
        type: 'BOOKING_RESCHEDULED',
        title: 'Session rescheduled',
        body: msg,
        metadata: { bookingId: id },
      }),
    ]);

    res.json({ booking: updated });
  } catch (e) {
    console.error('[booking] rescheduleBooking error:', e);
    res.status(500).json({ error: 'Failed to reschedule. Please try again.' });
  }
}

// ── CANCEL BOOKING ─────────────────────────────────────────────────────────────
async function cancelBooking(req, res) {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: {
        user: true,
        mentor: {
          include: { user: { select: { id: true, name: true, email: true } } },
        },
      },
    });

    if (!booking) return res.status(404).json({ error: 'Booking not found' });

    // Auth check: only the mentee or the mentor can cancel
    if (booking.userId !== req.user.id && booking.mentor.userId !== req.user.id) {
      return res.status(403).json({ error: 'Unauthorized to cancel this booking' });
    }

    if (booking.status === 'CANCELLED') {
      return res.status(400).json({ error: 'Booking is already cancelled' });
    }

    if (booking.status === 'COMPLETED') {
      return res.status(400).json({ error: 'Cannot cancel a completed session' });
    }

    const cancelledBy = req.user.id;

    // Attempt refund (non-blocking — log failure but don't block response)
    let refunded = false;
    if (booking.paymentStatus === 'PAID' && booking.paymentId) {
      try {
        await initiateRefund(booking.paymentId, booking.amountPaid);
        refunded = true;
      } catch (refundErr) {
        console.error('[booking] Refund initiation failed:', refundErr.message);
      }
    }

    // Cancel in DB
    const cancelled = await prisma.booking.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        paymentStatus: refunded ? 'REFUNDED' : booking.paymentStatus,
        cancelledBy,
        cancellationReason: reason || null,
      },
    });

    // Cancel Google Calendar event (non-blocking)
    if (booking.googleEventId) {
      cancelMeetingEvent(booking.mentor, booking.googleEventId)
        .catch((err) => console.error('[booking] Calendar cancel error:', err.message));
    }

    // Revert mentor session count if it was confirmed
    if (booking.status === 'CONFIRMED') {
      await prisma.mentor.update({
        where: { id: booking.mentorId },
        data: { totalSessions: { decrement: 1 } },
      });
    }

    const cancelMsg = reason
      ? `Your session has been cancelled. Reason: ${reason}`
      : 'Your session has been cancelled.';

    await Promise.all([
      sendNotification({
        userId: booking.userId,
        type: 'BOOKING_CANCELLED',
        title: 'Session cancelled',
        body: cancelMsg,
        metadata: { bookingId: id, refunded },
      }),
      sendNotification({
        mentorId: booking.mentorId,
        type: 'BOOKING_CANCELLED',
        title: 'Session cancelled',
        body: `${booking.user.name}'s session has been cancelled.`,
        metadata: { bookingId: id },
      }),
    ]);

    res.json({ booking: cancelled, refunded });
  } catch (e) {
    console.error('[booking] cancelBooking error:', e);
    res.status(500).json({ error: 'Failed to cancel booking. Please try again.' });
  }
}

// ── SUBMIT BOOKING INTAKE (PRE-SESSION PREREQUISITES) ──────────────────────────
async function generateAIBriefingSummary({ booking, mentor, mentee, intakeAnswers }) {
  const Groq = require('groq-sdk');
  if (!config.groq?.apiKey) {
    const goals = intakeAnswers.primaryGoal || intakeAnswers.notes || '1:1 Guidance Session';
    const qs = Array.isArray(intakeAnswers.keyQuestions) ? intakeAnswers.keyQuestions.join(', ') : (intakeAnswers.keyQuestions || '');
    return `🎯 **Mentee Goal & Target**: ${goals}\n❓ **Priority Questions to Answer**: ${qs || 'Consultation & guidance'}\n⏱️ **Recommended Session Roadmap**: Start with goals, address top questions, define action items.`;
  }

  try {
    const client = new Groq({ apiKey: config.groq.apiKey });
    const prompt = `You are an AI briefing assistant for HelpMeMan. A mentee named ${mentee?.name || 'User'} has booked a ${booking.durationMinutes}-minute consultation with mentor ${mentor?.displayName || 'Mentor'} (${mentor?.category?.name || 'General'}).

Mentee's Pre-Session Intake Details:
- Primary Goal: ${intakeAnswers.primaryGoal || intakeAnswers.goal || 'Not specified'}
- Key Questions: ${Array.isArray(intakeAnswers.keyQuestions) ? intakeAnswers.keyQuestions.join('; ') : (intakeAnswers.keyQuestions || intakeAnswers.questions || 'Not specified')}
- Current Background / Level: ${intakeAnswers.currentLevel || intakeAnswers.background || intakeAnswers.notes || 'Not specified'}
- Specific Topics/Links: ${intakeAnswers.links || intakeAnswers.specificTopics || 'None'}

Synthesize a high-impact, 3-bullet briefing summary for the mentor to read in 10 seconds before joining the video call. Return plain markdown formatted EXACTLY as:

🎯 **Mentee Goal & Target**: [1 concise sentence]
❓ **Priority Questions to Answer**: [1-2 key points]
⏱️ **Recommended Session Roadmap**: [Quick timing breakdown for the ${booking.durationMinutes}-min session]`;

    const groqCall = client.chat.completions.create({
      model: 'openai/gpt-oss-120b',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
      max_tokens: 300,
    });
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('Groq API timeout')), 4000));
    const result = await Promise.race([groqCall, timeout]);
    return result.choices[0]?.message?.content?.trim() || `🎯 **Mentee Goal & Target**: ${intakeAnswers.primaryGoal || 'Consultation'}\n❓ **Priority Questions to Answer**: ${Array.isArray(intakeAnswers.keyQuestions) ? intakeAnswers.keyQuestions.join(', ') : 'Guidance & QA'}`;
  } catch (error) {
    console.warn('[booking] AI briefing generation fallback:', error.message);
    const goals = intakeAnswers.primaryGoal || intakeAnswers.notes || '1:1 Guidance Session';
    const qs = Array.isArray(intakeAnswers.keyQuestions) ? intakeAnswers.keyQuestions.join(', ') : (intakeAnswers.keyQuestions || '');
    return `🎯 **Mentee Goal & Target**: ${goals}\n❓ **Priority Questions to Answer**: ${qs || 'Consultation & guidance'}\n⏱️ **Recommended Session Roadmap**: Address key questions, discuss action plan.`;
  }
}

async function submitBookingIntake(req, res) {
  try {
    const { id } = req.params;
    const { intakeAnswers } = req.body;

    if (!intakeAnswers || typeof intakeAnswers !== 'object') {
      return res.status(400).json({ error: 'intakeAnswers object is required' });
    }

    const booking = await prisma.booking.findFirst({
      where: { id, userId: req.user.id },
      include: {
        user: { select: { id: true, name: true, email: true } },
        mentor: {
          include: {
            user: { select: { id: true, name: true, email: true } },
            category: { select: { name: true, slug: true } },
          },
        },
      },
    });

    if (!booking) {
      return res.status(404).json({ error: 'Booking not found' });
    }

    // Synthesize AI Briefing Summary
    const aiBriefSummary = await generateAIBriefingSummary({
      booking,
      mentor: booking.mentor,
      mentee: booking.user,
      intakeAnswers,
    });

    const updated = await prisma.booking.update({
      where: { id },
      data: {
        intakeAnswers,
        aiBriefSummary,
      },
    });

    // Notify mentor of updated pre-session brief
    sendNotification({
      mentorId: booking.mentorId,
      type: 'BOOKING_INTAKE_SUBMITTED',
      title: '⚡ Pre-Session Briefing Ready',
      body: `${booking.user.name} submitted session prerequisites for your upcoming call.`,
      metadata: { bookingId: id },
    }).catch((err) => console.error('[booking] Intake notification error:', err.message));

    res.json({ success: true, booking: updated });
  } catch (e) {
    console.error('[booking] submitBookingIntake error:', e);
    res.status(500).json({ error: 'Failed to submit session intake answers.' });
  }
}

/**
 * POST /api/bookings/:id/provision-meet
 * Auto-provisions a fresh Google Meet meeting for an existing booking using the central meeting service.
 */
async function provisionMeetLink(req, res) {
  try {
    const { id } = req.params;
    const booking = await prisma.booking.findUnique({
      where: { id },
      include: {
        mentor: true,
        user: true,
      },
    });

    if (!booking) {
      return res.status(404).json({ error: 'Booking not found' });
    }

    const isAuthorized =
      req.user.id === booking.userId ||
      req.user.id === booking.mentor?.userId ||
      req.user.role === 'SUPER_ADMIN' ||
      req.user.role === 'ADMIN';

    if (!isAuthorized) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to provision meetings for this booking' });
    }

    const { provisionMeetingForBooking } = require('../services/centralMeet.service');
    const result = await provisionMeetingForBooking(id);

    return res.json({
      success: true,
      message: 'Google Meet link successfully provisioned',
      meetLink: result.meeting.meetUrl,
      booking: result.booking,
    });
  } catch (error) {
    console.error('[booking] provisionMeetLink error:', error.message);
    return res.status(500).json({ error: 'Failed to provision Google Meet link', details: error.message });
  }
}

module.exports = {
  createBooking,
  verifyPayment,
  getMeetLink,
  updateMeetLink,
  rescheduleBooking,
  cancelBooking,
  submitBookingIntake,
  provisionMeetLink,
};
