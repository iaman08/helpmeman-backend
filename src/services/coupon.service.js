const prisma = require('../config/prisma');
const config = require('../config/env');

/**
 * 100%-off coupons for testing the booking flow without paying. They used to be
 * seeded (and re-activated) on every startup in every environment and were
 * listed by the public GET /api/coupons/active, so anyone could book any
 * mentor for free. They now exist only when ENABLE_TEST_COUPONS=true.
 */
const TEST_COUPONS = [
  {
    code: 'FREE100',
    discountType: 'PERCENTAGE',
    discountValue: 100,
    minOrderAmount: 0,
    maxDiscount: null,
    maxUses: null,
    maxUsesPerUser: null,
    description: 'Test coupon: 100% discount (zero amount booking)',
    isActive: true,
  },
  {
    code: 'TESTFREE',
    discountType: 'PERCENTAGE',
    discountValue: 100,
    minOrderAmount: 0,
    maxDiscount: null,
    maxUses: null,
    maxUsesPerUser: null,
    description: 'Test coupon: 100% discount (zero amount booking)',
    isActive: true,
  },
];
const TEST_COUPON_CODES = TEST_COUPONS.map((c) => c.code);

/**
 * Default coupons created on startup if missing
 */
const DEFAULT_COUPONS = [
  {
    code: 'WELCOME20',
    discountType: 'PERCENTAGE',
    discountValue: 20,
    minOrderAmount: 0,
    maxDiscount: 100000, // Up to ₹1,000 off
    maxUses: 1000,
    maxUsesPerUser: 1,
    description: 'Welcome discount: 20% off your mentorship session',
    isActive: true,
  },
  {
    code: 'FLAT500',
    discountType: 'FLAT',
    discountValue: 50000, // ₹500 off (in paise)
    minOrderAmount: 100000, // Min ₹1,000 order
    maxDiscount: null,
    maxUses: 500,
    maxUsesPerUser: 1,
    description: 'Flat ₹500 discount on sessions above ₹1,000',
    isActive: true,
  },
];

function testCouponsEnabled() {
  return config.enableTestCoupons === true;
}

/**
 * Create default coupons if they do not exist. Existing rows are left as they
 * are, so a coupon an admin deactivated or edited stays that way after restart.
 * Test coupons are created/activated only when enabled, and deactivated otherwise
 * (this also switches off the copies earlier versions left in the database).
 */
async function ensureDefaultCoupons() {
  try {
    for (const c of DEFAULT_COUPONS) {
      await prisma.coupon.upsert({ where: { code: c.code }, update: {}, create: c });
    }

    if (testCouponsEnabled()) {
      for (const c of TEST_COUPONS) {
        await prisma.coupon.upsert({ where: { code: c.code }, update: { isActive: true }, create: c });
      }
      console.warn('[coupons] ENABLE_TEST_COUPONS=true: 100%-off coupons FREE100 & TESTFREE are ACTIVE. Never enable this in production.');
    } else {
      const { count } = await prisma.coupon.updateMany({
        where: { code: { in: TEST_COUPON_CODES }, isActive: true },
        data: { isActive: false },
      });
      if (count > 0) console.log(`[coupons] Deactivated ${count} test coupon(s) (ENABLE_TEST_COUPONS is not set).`);
    }
    console.log('[coupons] Default coupons initialized');
  } catch (err) {
    console.error('[coupons] Failed to ensure default coupons:', err.message);
  }
}

/**
 * Validate a coupon code and calculate discount
 * @param {Object} params
 * @param {string} params.code
 * @param {string} params.userId
 * @param {number} params.amountInr - Session amount in INR paise
 * @returns {Promise<{ valid: boolean, error?: string, coupon?: Object, discountAmount?: number, finalAmount?: number, isFree?: boolean }>}
 */
async function validateCoupon({ code, userId, amountInr }) {
  if (!code || typeof code !== 'string') {
    return { valid: false, error: 'Please provide a valid coupon code.' };
  }

  const normalizedCode = code.trim().toUpperCase();

  const coupon = await prisma.coupon.findUnique({
    where: { code: normalizedCode },
  });

  // Test coupons are refused outright unless enabled, even if a row was
  // re-activated by hand in the database.
  if (!coupon || !coupon.isActive || (TEST_COUPON_CODES.includes(coupon.code) && !testCouponsEnabled())) {
    return { valid: false, error: 'Invalid or inactive coupon code.' };
  }

  if (coupon.expiresAt && new Date() > coupon.expiresAt) {
    return { valid: false, error: 'This coupon code has expired.' };
  }

  if (coupon.maxUses && coupon.usedCount >= coupon.maxUses) {
    return { valid: false, error: 'This coupon has reached its maximum redemptions.' };
  }

  if (coupon.minOrderAmount && amountInr < coupon.minOrderAmount) {
    const minRupees = Math.round(coupon.minOrderAmount / 100);
    return {
      valid: false,
      error: `This coupon requires a minimum booking amount of ₹${minRupees}.`,
    };
  }

  // Check per-user limit
  if (userId && coupon.maxUsesPerUser) {
    const userUsageCount = await prisma.couponUsage.count({
      where: { couponId: coupon.id, userId },
    });
    if (userUsageCount >= coupon.maxUsesPerUser) {
      return {
        valid: false,
        error: 'You have already redeemed this coupon code.',
      };
    }
  }

  // Calculate discount in INR paise
  let discount = 0;
  if (coupon.discountType === 'PERCENTAGE') {
    discount = Math.round((amountInr * coupon.discountValue) / 100);
    if (coupon.maxDiscount && discount > coupon.maxDiscount) {
      discount = coupon.maxDiscount;
    }
  } else if (coupon.discountType === 'FLAT') {
    discount = Math.round(coupon.discountValue);
  }

  // Cap discount at total amount
  discount = Math.min(discount, amountInr);
  const finalAmount = Math.max(0, amountInr - discount);
  const isFree = finalAmount === 0;

  return {
    valid: true,
    coupon: {
      id: coupon.id,
      code: coupon.code,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      description: coupon.description,
    },
    originalAmount: amountInr,
    discountAmount: discount,
    finalAmount,
    isFree,
  };
}

/**
 * Record coupon usage upon successful booking
 */
async function recordCouponUsage({ couponId, userId, bookingId }) {
  if (!couponId || !userId) return;

  try {
    await prisma.$transaction([
      prisma.couponUsage.create({
        data: {
          couponId,
          userId,
          bookingId,
        },
      }),
      prisma.coupon.update({
        where: { id: couponId },
        data: {
          usedCount: { increment: 1 },
        },
      }),
    ]);
  } catch (err) {
    console.error('[coupons] Error recording coupon usage:', err.message);
  }
}

module.exports = {
  ensureDefaultCoupons,
  validateCoupon,
  recordCouponUsage,
};
