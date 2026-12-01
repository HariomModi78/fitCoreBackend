import SaaSPlan from '../models/SaaSPlan.js';
import SaaSCoupon from '../models/SaaSCoupon.js';
import SaaSCheckoutAttempt from '../models/SaaSCheckoutAttempt.js';
import GymSaaSSubscription from '../models/GymSaaSSubscription.js';
import Gym from '../models/Gym.js';
import AuditLog from '../models/AuditLog.js';
import Notification from '../models/Notification.js';
import ApiResponse from '../utils/apiResponse.js';
import ApiError from '../utils/apiError.js';
import asyncHandler from '../utils/asyncHandler.js';
import {
  createRazorpayOrder,
  verifyRazorpayPayment,
} from '../utils/razorpayService.js';
import {
  dispatchWhatsAppMessage,
  generateWhatsAppUrl,
} from '../utils/whatsappService.js';

// Helper to compute future date from duration & unit
export const computeFutureDate = (baseDate, duration, durationUnit) => {
  const date = new Date(baseDate);
  const dur = parseInt(duration, 10) || 1;
  const unit = (durationUnit || 'months').toLowerCase();

  if (unit.startsWith('day')) {
    date.setDate(date.getDate() + dur);
  } else if (unit.startsWith('year')) {
    date.setFullYear(date.getFullYear() + dur);
  } else {
    // months
    date.setMonth(date.getMonth() + dur);
  }
  return date;
};

// 1. Get SaaS Plans (for Gym Owners & Superadmins)
export const getSaaSPlans = asyncHandler(async (req, res) => {
  // Migrate / heal any legacy plans in MongoDB that lack 'price'
  await SaaSPlan.updateMany(
    { price: { $exists: false } },
    [
      {
        $set: {
          price: { $ifNull: ['$priceMonthly', 799] },
          duration: { $ifNull: ['$duration', 1] },
          durationUnit: { $ifNull: ['$durationUnit', 'months'] },
          isActive: true,
        },
      },
    ]
  );

  const query = req.user?.isSuperAdmin ? {} : { isActive: true };
  const plans = await SaaSPlan.find(query).sort({ sortOrder: 1, price: 1 });

  // Ensure all plans have a safe numeric price and duration
  const sanitizedPlans = plans.map((p) => {
    const obj = p.toObject ? p.toObject() : { ...p };
    obj.price = typeof obj.price === 'number' ? obj.price : (Number(obj.priceMonthly) || 799);
    obj.originalPrice =
      typeof obj.originalPrice === 'number' && obj.originalPrice > 0 ? obj.originalPrice : null;
    obj.duration = obj.duration || 1;
    obj.durationUnit = obj.durationUnit || 'months';
    return obj;
  });

  return ApiResponse.success(res, sanitizedPlans);
});

// 2. Superadmin: Create New SaaS Plan
export const createSaaSPlan = asyncHandler(async (req, res) => {
  const {
    name,
    duration,
    durationUnit = 'months',
    price,
    originalPrice,
    description,
    features,
    badge,
    sortOrder = 0,
  } = req.body;

  if (!name || price === undefined || !duration) {
    throw ApiError.badRequest('Plan name, duration, and price are required.');
  }

  const parsedPrice = parseFloat(price);
  const parsedOriginalPrice =
    originalPrice !== undefined && originalPrice !== null && originalPrice !== ''
      ? parseFloat(originalPrice)
      : null;

  if (parsedOriginalPrice !== null && parsedOriginalPrice < parsedPrice) {
    throw ApiError.badRequest('Real value (MRP) cannot be less than the discounted price.');
  }

  const plan = await SaaSPlan.create({
    name: name.trim(),
    duration: parseInt(duration, 10),
    durationUnit,
    price: parsedPrice,
    originalPrice: parsedOriginalPrice,
    description: description ? description.trim() : '',
    features: Array.isArray(features) && features.length > 0 ? features : undefined,
    badge: badge ? badge.trim() : '',
    sortOrder: parseInt(sortOrder, 10) || 0,
    isActive: true,
  });

  return ApiResponse.created(res, plan, 'SaaS subscription plan created successfully');
});

// 3. Superadmin: Update SaaS Plan
export const updateSaaSPlan = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const updateData = { ...req.body };

  if (updateData.price !== undefined) {
    updateData.price = parseFloat(updateData.price);
  }
  if (updateData.originalPrice !== undefined) {
    updateData.originalPrice =
      updateData.originalPrice === null || updateData.originalPrice === ''
        ? null
        : parseFloat(updateData.originalPrice);
  }

  const plan = await SaaSPlan.findByIdAndUpdate(id, updateData, { new: true });
  if (!plan) throw ApiError.notFound('Plan not found');

  return ApiResponse.success(res, plan, 'Plan updated successfully');
});

// 4. Superadmin: Delete / Deactivate SaaS Plan
export const deleteSaaSPlan = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const plan = await SaaSPlan.findByIdAndUpdate(id, { isActive: false }, { new: true });
  if (!plan) throw ApiError.notFound('Plan not found');

  return ApiResponse.success(res, plan, 'Plan deactivated successfully');
});

// Helper: Validate coupon against a SaaS plan and compute final payable amount
const validateAndComputeCoupon = async ({ code, plan }) => {
  const normalizedCode = (code || '').trim().toUpperCase();
  if (!normalizedCode) {
    throw ApiError.badRequest('Please enter a coupon code');
  }

  const coupon = await SaaSCoupon.findOne({ code: normalizedCode });
  if (!coupon || !coupon.isActive) {
    throw ApiError.badRequest('Invalid or inactive coupon code');
  }

  if (coupon.expiresAt && new Date() > new Date(coupon.expiresAt)) {
    throw ApiError.badRequest('This coupon code has expired');
  }

  if (coupon.maxUses !== null && coupon.maxUses !== undefined && coupon.usedCount >= coupon.maxUses) {
    throw ApiError.badRequest('This coupon code has reached its maximum usage limit');
  }

  if (
    Array.isArray(coupon.applicablePlanIds) &&
    coupon.applicablePlanIds.length > 0 &&
    !coupon.applicablePlanIds.some((id) => id.toString() === plan._id.toString())
  ) {
    throw ApiError.badRequest(`Coupon "${coupon.code}" is not applicable to ${plan.name}`);
  }

  const basePrice = Number(plan.price) || 0;
  if (coupon.minPlanPrice && basePrice < coupon.minPlanPrice) {
    throw ApiError.badRequest(
      `Coupon "${coupon.code}" requires a minimum plan price of ₹${coupon.minPlanPrice}`
    );
  }

  let discountAmount = 0;
  if (coupon.discountType === 'percentage') {
    discountAmount = Math.round((basePrice * coupon.discountValue) / 100);
    if (coupon.maxDiscountAmount !== null && coupon.maxDiscountAmount !== undefined) {
      discountAmount = Math.min(discountAmount, coupon.maxDiscountAmount);
    }
  } else {
    discountAmount = Math.round(coupon.discountValue);
  }

  discountAmount = Math.max(0, Math.min(discountAmount, basePrice));
  const finalAmount = Math.max(0, basePrice - discountAmount);

  return {
    coupon,
    discountAmount,
    finalAmount,
    originalPlanPrice: basePrice,
  };
};

// 5. Gym Owner: Validate Coupon Code before Checkout (and log coupon try to CheckoutAttempt)
export const validateSaaSCoupon = asyncHandler(async (req, res) => {
  const { code, planId, attemptId } = req.body;
  if (!planId) {
    throw ApiError.badRequest('Please select a plan to apply this coupon');
  }

  const plan = await SaaSPlan.findById(planId);
  if (!plan || !plan.isActive) {
    throw ApiError.notFound('Selected subscription plan is invalid or inactive');
  }

  const normalizedCode = (code || '').trim().toUpperCase();

  try {
    const { coupon, discountAmount, finalAmount, originalPlanPrice } =
      await validateAndComputeCoupon({ code, plan });

    if (attemptId) {
      await SaaSCheckoutAttempt.findOneAndUpdate(
        { _id: attemptId, gymId: req.gymId },
        {
          $push: {
            couponsTried: {
              code: coupon.code,
              valid: true,
              discountAmount,
              message: `Applied (${coupon.discountType === 'percentage' ? `${coupon.discountValue}%` : `₹${coupon.discountValue}`})`,
              triedAt: new Date(),
            },
          },
          $set: {
            appliedCouponCode: coupon.code,
            finalAmount,
          },
        }
      ).catch(() => {});
    }

    return ApiResponse.success(
      res,
      {
        code: coupon.code,
        discountType: coupon.discountType,
        discountValue: coupon.discountValue,
        maxDiscountAmount: coupon.maxDiscountAmount ?? null,
        discountAmount,
        originalPlanPrice,
        finalAmount,
        description: coupon.description,
      },
      `Coupon ${coupon.code} applied! You save ₹${discountAmount.toLocaleString('en-IN')}.`
    );
  } catch (err) {
    if (attemptId && normalizedCode) {
      await SaaSCheckoutAttempt.findOneAndUpdate(
        { _id: attemptId, gymId: req.gymId },
        {
          $push: {
            couponsTried: {
              code: normalizedCode,
              valid: false,
              discountAmount: 0,
              message: err.message || 'Invalid coupon',
              triedAt: new Date(),
            },
          },
        }
      ).catch(() => {});
    }
    throw err;
  }
});

// 6. Gym Owner: Create Razorpay Order to Purchase Subscription
export const createSubscriptionOrder = asyncHandler(async (req, res) => {
  const { planId, couponCode, attemptId } = req.body;
  const gymId = req.gymId;

  const plan = await SaaSPlan.findById(planId);
  if (!plan || !plan.isActive) {
    throw ApiError.notFound('Selected subscription plan is invalid or inactive');
  }

  const gym = await Gym.findById(gymId);
  if (!gym) throw ApiError.notFound('Gym not found');

  let finalAmount = Number(plan.price) || 0;
  let discountAmount = 0;
  let appliedCouponCode = null;

  if (couponCode && couponCode.trim()) {
    const couponResult = await validateAndComputeCoupon({ code: couponCode, plan });
    finalAmount = couponResult.finalAmount;
    discountAmount = couponResult.discountAmount;
    appliedCouponCode = couponResult.coupon.code;
  }

  const receipt = `fitcore_gym_${gymId.toString().slice(-6)}_${Date.now()}`;

  // Handle 100% discount coupon (₹0 payable) without calling Razorpay
  if (finalAmount <= 0) {
    const freeOrderId = `free_order_${Date.now()}`;
    if (attemptId) {
      await SaaSCheckoutAttempt.findOneAndUpdate(
        { _id: attemptId, gymId },
        {
          status: 'payment_initiated',
          razorpayOrderId: freeOrderId,
          finalAmount: 0,
          appliedCouponCode,
        }
      ).catch(() => {});
    }
    return ApiResponse.success(res, {
      order: {
        id: freeOrderId,
        amount: 0,
        currency: 'INR',
        isFreeOrder: true,
      },
      plan,
      discountAmount,
      finalAmount: 0,
      couponCode: appliedCouponCode,
      gym: {
        name: gym.name,
        phone: gym.phone,
        email: gym.email,
      },
    });
  }

  const order = await createRazorpayOrder({
    amount: finalAmount,
    receipt,
    notes: {
      gymId: gym._id.toString(),
      gymName: gym.name,
      planName: plan.name,
      duration: `${plan.duration} ${plan.durationUnit}`,
      couponCode: appliedCouponCode || '',
      discountAmount: String(discountAmount),
    },
  });

  if (attemptId) {
    await SaaSCheckoutAttempt.findOneAndUpdate(
      { _id: attemptId, gymId },
      {
        status: 'payment_initiated',
        razorpayOrderId: order.id,
        finalAmount,
        appliedCouponCode,
      }
    ).catch(() => {});
  }

  return ApiResponse.success(res, {
    order,
    plan,
    discountAmount,
    finalAmount,
    couponCode: appliedCouponCode,
    gym: {
      name: gym.name,
      phone: gym.phone,
      email: gym.email,
    },
  });
});

// 7. Gym Owner: Verify Razorpay Payment and Activate Gym Subscription
export const verifyAndActivateSubscription = asyncHandler(async (req, res) => {
  const { planId, couponCode, isFreeOrder, attemptId, razorpayOrderId, razorpayPaymentId, razorpaySignature } =
    req.body;
  const gymId = req.gymId;

  const plan = await SaaSPlan.findById(planId);
  if (!plan) throw ApiError.notFound('Plan not found');

  const gym = await Gym.findById(gymId);
  if (!gym) throw ApiError.notFound('Gym not found');

  let finalAmount = Number(plan.price) || 0;
  let discountAmount = 0;
  let appliedCoupon = null;

  if (couponCode && couponCode.trim()) {
    const couponResult = await validateAndComputeCoupon({ code: couponCode, plan });
    finalAmount = couponResult.finalAmount;
    discountAmount = couponResult.discountAmount;
    appliedCoupon = couponResult.coupon;
  }

  if (isFreeOrder || finalAmount <= 0) {
    if (finalAmount > 0) {
      throw ApiError.badRequest('Free order verification failed: payable amount is greater than ₹0');
    }
  } else {
    const isValid = await verifyRazorpayPayment({
      orderId: razorpayOrderId,
      paymentId: razorpayPaymentId,
      signature: razorpaySignature,
    });

    if (!isValid) {
      throw ApiError.badRequest('Invalid payment signature verification failed');
    }
  }

  // Compute new expiration date: extend if currently valid, or start from today
  const now = new Date();
  const currentExpiry = gym.saasExpiresAt ? new Date(gym.saasExpiresAt) : null;
  const baseDate = currentExpiry && currentExpiry > now ? currentExpiry : now;
  const newEndDate = computeFutureDate(baseDate, plan.duration, plan.durationUnit);

  // Update Gym
  gym.status = 'active';
  gym.saasStatus = 'active';
  gym.saasExpiresAt = newEndDate;
  gym.saasPlanId = plan._id;
  await gym.save();

  // Increment coupon usage count if applied
  if (appliedCoupon) {
    await SaaSCoupon.findByIdAndUpdate(appliedCoupon._id, { $inc: { usedCount: 1 } });
  }

  // Automatically delete all checkout attempt documents for this user/gym upon successful purchase
  await SaaSCheckoutAttempt.deleteMany({
    $or: [{ userId: req.user._id }, { gymId: gym._id }],
  }).catch(() => {});

  // Record GymSaaSSubscription
  const subscription = await GymSaaSSubscription.create({
    gymId: gym._id,
    planId: plan._id,
    planNameSnapshot: plan.name,
    durationSnapshot: plan.duration,
    durationUnitSnapshot: plan.durationUnit,
    amount: finalAmount,
    originalAmount: plan.price,
    discountAmount,
    couponCode: appliedCoupon ? appliedCoupon.code : null,
    startDate: baseDate,
    endDate: newEndDate,
    paymentGateway: finalAmount <= 0 ? 'coupon_free' : 'razorpay',
    razorpayOrderId: razorpayOrderId || `free_${Date.now()}`,
    razorpayPaymentId: razorpayPaymentId || `coupon_${appliedCoupon?.code || 'free'}`,
    razorpaySignature: razorpaySignature || 'coupon_free_verified',
    purchasedBy: req.user._id,
    status: 'active',
  });

  try {
    await AuditLog.create({
      gymId: gym._id,
      userId: req.user._id,
      action: 'SAAS_SUBSCRIPTION_PURCHASE',
      details: {
        planName: plan.name,
        originalAmount: plan.price,
        discountAmount,
        couponCode: appliedCoupon ? appliedCoupon.code : null,
        amount: finalAmount,
        newExpiresAt: newEndDate,
        paymentId: razorpayPaymentId,
      },
    });
  } catch (auditErr) {
    console.warn('[SaaS AuditLog Warning]:', auditErr.message);
  }

  // 1. Prepare WhatsApp congratulations message with plan details and expiry
  const targetPhone = gym.phone || req.user?.phone || '';
  const expiryFormatted = newEndDate.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  const whatsappMessage = `🎉 *Congratulations from FitCore!*

Hi *${gym.name}*, your FitCore Gym Management SaaS subscription has been successfully activated! 🚀

📋 *Subscription Details:*
• Plan: *${plan.name}*
• Duration: *${plan.duration} ${plan.durationUnit}*
• Amount Paid: *₹${Number(finalAmount).toLocaleString('en-IN')}*${appliedCoupon ? ` (Coupon *${appliedCoupon.code}* applied: -₹${Number(discountAmount).toLocaleString('en-IN')})` : ''}
• Payment Gateway: *${finalAmount <= 0 ? '100% Coupon' : 'Razorpay'}* (${razorpayPaymentId || 'Verified'})
• Valid Until: *${expiryFormatted}*

✨ All core features—including member registrations, payment & expense management, automated WhatsApp renewal alerts, and business reports—are active.

Thank you for choosing FitCore. Stronger Together!
📞 Support: support@fitcore.app | fitcore.app`;

  // 2. Dispatch WhatsApp message to gym's phone number
  let whatsappResult = null;
  const whatsappUrl = targetPhone ? generateWhatsAppUrl(targetPhone, whatsappMessage) : null;

  if (targetPhone) {
    try {
      whatsappResult = await dispatchWhatsAppMessage({
        phone: targetPhone,
        text: whatsappMessage,
      });
      console.log(`[SaaS Purchase]: WhatsApp confirmation dispatched to ${targetPhone} (via: ${whatsappResult?.via})`);
    } catch (waErr) {
      console.warn('[SaaS WhatsApp Dispatch Warning]:', waErr.message);
    }
  }

  // 3. Create In-App Notification Record for Gym
  let notificationRecord = null;
  try {
    notificationRecord = await Notification.create({
      gymId: gym._id,
      type: 'subscription_renewed',
      title: `🎉 FitCore Subscription Activated: ${plan.name}`,
      message: whatsappMessage,
      recipientPhone: targetPhone,
      whatsappUrl,
      whatsappStatus: {
        sent: whatsappResult?.success || false,
        sentAt: whatsappResult?.success ? new Date() : null,
        messageId: whatsappResult?.messageId || null,
        deliveryStatus: whatsappResult?.success ? 'sent' : 'pending',
        error: whatsappResult?.error || null,
      },
      isRead: false,
    });
  } catch (notifErr) {
    console.warn('[SaaS Notification Record Warning]:', notifErr.message);
  }

  return ApiResponse.success(
    res,
    {
      gym,
      subscription,
      notification: notificationRecord,
      whatsappUrl,
      whatsappResult,
      targetPhone,
    },
    `Congratulations! Your FitCore subscription is active until ${expiryFormatted}. Confirmation notification sent to ${targetPhone || 'your gym'}.`
  );
});

// 7. Get Current Gym's SaaS Status
export const getGymSaaSStatus = asyncHandler(async (req, res) => {
  const gym = await Gym.findById(req.gymId).populate('saasPlanId');
  if (!gym) throw ApiError.notFound('Gym not found');

  const now = new Date();
  const expiresAt = gym.saasExpiresAt ? new Date(gym.saasExpiresAt) : null;
  const isExpired = !expiresAt || now > expiresAt;

  let daysLeft = 0;
  if (expiresAt && !isExpired) {
    daysLeft = Math.ceil((expiresAt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
  }

  const trialEnd = gym.trialEndsAt ? new Date(gym.trialEndsAt) : expiresAt;
  const trialDays =
    trialEnd && gym.createdAt
      ? Math.max(1, Math.round((trialEnd.getTime() - new Date(gym.createdAt).getTime()) / (1000 * 60 * 60 * 24)))
      : 7;

  return ApiResponse.success(res, {
    gymId: gym._id,
    gymName: gym.name,
    saasStatus: isExpired ? 'expired' : gym.saasStatus || 'active',
    saasExpiresAt: gym.saasExpiresAt,
    trialEndsAt: gym.trialEndsAt,
    trialDays,
    isExpired,
    daysLeft,
    activePlan: gym.saasPlanId,
  });
});

// ==========================================
// SUPERADMIN COUPON MANAGEMENT ENDPOINTS
// ==========================================

export const getSaaSCoupons = asyncHandler(async (req, res) => {
  const coupons = await SaaSCoupon.find()
    .populate('applicablePlanIds', 'name price')
    .sort({ createdAt: -1 });
  return ApiResponse.success(res, coupons);
});

export const createSaaSCoupon = asyncHandler(async (req, res) => {
  const {
    code,
    discountType = 'percentage',
    discountValue,
    maxDiscountAmount,
    minPlanPrice = 0,
    maxUses,
    expiresAt,
    applicablePlanIds,
    description = '',
  } = req.body;

  if (!code || !code.trim() || discountValue === undefined || discountValue === '') {
    throw ApiError.badRequest('Coupon code and discount value are required');
  }

  const normalizedCode = code.trim().toUpperCase();
  const existing = await SaaSCoupon.findOne({ code: normalizedCode });
  if (existing) {
    throw ApiError.conflict(`Coupon code "${normalizedCode}" already exists`);
  }

  const parsedValue = parseFloat(discountValue);
  if (Number.isNaN(parsedValue) || parsedValue <= 0) {
    throw ApiError.badRequest('Discount value must be greater than 0');
  }
  if (discountType === 'percentage' && parsedValue > 100) {
    throw ApiError.badRequest('Percentage discount cannot exceed 100%');
  }

  const coupon = await SaaSCoupon.create({
    code: normalizedCode,
    discountType,
    discountValue: parsedValue,
    maxDiscountAmount:
      maxDiscountAmount !== undefined && maxDiscountAmount !== null && maxDiscountAmount !== ''
        ? parseFloat(maxDiscountAmount)
        : null,
    minPlanPrice: minPlanPrice ? parseFloat(minPlanPrice) : 0,
    maxUses: maxUses !== undefined && maxUses !== null && maxUses !== '' ? parseInt(maxUses, 10) : null,
    expiresAt: expiresAt ? new Date(expiresAt) : null,
    applicablePlanIds: Array.isArray(applicablePlanIds) ? applicablePlanIds : [],
    description: description.trim(),
    isActive: true,
    createdBy: req.user._id,
  });

  return ApiResponse.created(res, coupon, `Coupon "${coupon.code}" created successfully`);
});

export const updateSaaSCoupon = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const updateData = { ...req.body };

  if (updateData.code) {
    updateData.code = updateData.code.trim().toUpperCase();
  }
  if (updateData.discountValue !== undefined) {
    updateData.discountValue = parseFloat(updateData.discountValue);
  }
  if (updateData.maxUses !== undefined) {
    updateData.maxUses =
      updateData.maxUses === null || updateData.maxUses === '' ? null : parseInt(updateData.maxUses, 10);
  }
  if (updateData.maxDiscountAmount !== undefined) {
    updateData.maxDiscountAmount =
      updateData.maxDiscountAmount === null || updateData.maxDiscountAmount === ''
        ? null
        : parseFloat(updateData.maxDiscountAmount);
  }
  if (updateData.expiresAt !== undefined) {
    updateData.expiresAt = updateData.expiresAt ? new Date(updateData.expiresAt) : null;
  }

  const coupon = await SaaSCoupon.findByIdAndUpdate(id, updateData, { new: true });
  if (!coupon) throw ApiError.notFound('Coupon not found');

  return ApiResponse.success(res, coupon, 'Coupon updated successfully');
});

export const deleteSaaSCoupon = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const coupon = await SaaSCoupon.findByIdAndDelete(id);
  if (!coupon) throw ApiError.notFound('Coupon not found');

  return ApiResponse.success(res, coupon, 'Coupon deleted successfully');
});

// ==========================================
// CHECKOUT LEAD / ATTEMPT TRACKING ENDPOINTS
// ==========================================

export const trackCheckoutStart = asyncHandler(async (req, res) => {
  const { planId } = req.body;
  const gym = await Gym.findById(req.gymId);
  if (!gym) throw ApiError.notFound('Gym not found');

  const plan = await SaaSPlan.findById(planId);
  if (!plan) throw ApiError.notFound('Plan not found');

  const attempt = await SaaSCheckoutAttempt.create({
    gymId: gym._id,
    userId: req.user._id,
    gymName: gym.name || '',
    ownerName: req.user.name || '',
    email: gym.email || req.user.email || '',
    phone: gym.phone || req.user.phone || '',
    planId: plan._id,
    planName: plan.name,
    planPrice: Number(plan.price) || 0,
    finalAmount: Number(plan.price) || 0,
    status: 'checkout_opened',
  });

  return ApiResponse.created(res, { attemptId: attempt._id }, 'Checkout attempt tracked');
});

export const trackCheckoutEvent = asyncHandler(async (req, res) => {
  const { attemptId } = req.params;
  const { status, failureReason, gymName, ownerName, email, phone } = req.body;

  const updateFields = {};
  if (
    status &&
    ['checkout_opened', 'payment_initiated', 'payment_abandoned', 'payment_failed', 'purchased'].includes(
      status
    )
  ) {
    updateFields.status = status;
  }
  if (failureReason !== undefined) updateFields.failureReason = failureReason;
  if (gymName !== undefined) updateFields.gymName = gymName;
  if (ownerName !== undefined) updateFields.ownerName = ownerName;
  if (email !== undefined) updateFields.email = email;
  if (phone !== undefined) updateFields.phone = phone;

  const attempt = await SaaSCheckoutAttempt.findOneAndUpdate(
    { _id: attemptId, gymId: req.gymId },
    { $set: updateFields },
    { new: true }
  );

  if (!attempt) throw ApiError.notFound('Checkout attempt not found');
  return ApiResponse.success(res, attempt, 'Checkout attempt updated');
});
