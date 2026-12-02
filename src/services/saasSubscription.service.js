import Gym from '../models/Gym.js';
import GymSaaSSubscription from '../models/GymSaaSSubscription.js';
import SaaSCoupon from '../models/SaaSCoupon.js';
import SaaSCheckoutAttempt from '../models/SaaSCheckoutAttempt.js';
import AuditLog from '../models/AuditLog.js';
import Notification from '../models/Notification.js';
import {
  dispatchWhatsAppMessage,
  generateWhatsAppUrl,
} from '../utils/whatsappService.js';

/**
 * Compute future expiration date from baseDate, duration, and durationUnit.
 */
export const computeFutureDate = (baseDate, duration, durationUnit) => {
  const date = new Date(baseDate);
  const dur = parseInt(duration, 10) || 1;
  const unit = (durationUnit || 'months').toLowerCase();

  if (unit.startsWith('day')) {
    date.setDate(date.getDate() + dur);
  } else if (unit.startsWith('year')) {
    date.setFullYear(date.getFullYear() + dur);
  } else {
    date.setMonth(date.getMonth() + dur);
  }
  return date;
};

const sendActivationNotifications = async ({
  gym,
  plan,
  finalAmount,
  discountAmount,
  appliedCoupon,
  razorpayPaymentId,
  newEndDate,
  targetPhone,
}) => {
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

  let whatsappResult = null;
  const whatsappUrl = targetPhone ? generateWhatsAppUrl(targetPhone, whatsappMessage) : null;

  if (targetPhone) {
    try {
      whatsappResult = await dispatchWhatsAppMessage({
        phone: targetPhone,
        text: whatsappMessage,
      });
      console.log(
        `[SaaS Purchase]: WhatsApp confirmation dispatched to ${targetPhone} (via: ${whatsappResult?.via})`
      );
    } catch (waErr) {
      console.warn('[SaaS WhatsApp Dispatch Warning]:', waErr.message);
    }
  }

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

  return { notificationRecord, whatsappUrl, whatsappResult, expiryFormatted };
};

/**
 * Idempotently activates a gym's SaaS subscription for a verified/captured payment.
 * Safe against concurrent execution between frontend verify-payment and Razorpay webhooks.
 */
export const activateSaaSSubscription = async ({
  gym,
  plan,
  userId,
  appliedCoupon = null,
  finalAmount,
  discountAmount = 0,
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature,
  source = 'checkout',
  targetPhoneOverride = '',
  skipNotificationWait = false,
}) => {
  const isFree = finalAmount <= 0;
  const effectiveOrderId = razorpayOrderId || `free_${Date.now()}`;
  const effectivePaymentId =
    razorpayPaymentId || `coupon_${appliedCoupon?.code || 'free'}_${Date.now()}`;

  // 1. Fast idempotency check before mutating anything
  const idempotencyFilters = [{ razorpayOrderId: effectiveOrderId }];
  if (!isFree && razorpayPaymentId) {
    idempotencyFilters.push({ razorpayPaymentId });
  }

  const existingSubscription = await GymSaaSSubscription.findOne({
    $or: idempotencyFilters,
  });

  if (existingSubscription) {
    // Clean up any stale checkout attempts just in case
    await SaaSCheckoutAttempt.deleteMany({
      $or: [{ razorpayOrderId: effectiveOrderId }, { gymId: gym._id }],
    }).catch(() => {});

    const latestGym = await Gym.findById(gym._id);
    const expiryDate = latestGym?.saasExpiresAt || existingSubscription.endDate;
    const expiryFormatted = new Date(expiryDate).toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });

    return {
      alreadyProcessed: true,
      gym: latestGym || gym,
      subscription: existingSubscription,
      notification: null,
      whatsappUrl: null,
      whatsappResult: null,
      targetPhone: targetPhoneOverride || gym.phone || '',
      expiryFormatted,
    };
  }

  // 2. Compute new expiration date: extend if currently valid, or start from today
  const now = new Date();
  const currentExpiry = gym.saasExpiresAt ? new Date(gym.saasExpiresAt) : null;
  const baseDate = currentExpiry && currentExpiry > now ? currentExpiry : now;
  const newEndDate = computeFutureDate(baseDate, plan.duration, plan.durationUnit);

  // 3. Claim the activation by inserting GymSaaSSubscription FIRST.
  // Unique indexes on razorpayOrderId / razorpayPaymentId guarantee only one caller wins a race.
  let subscription;
  try {
    subscription = await GymSaaSSubscription.create({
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
      paymentGateway: isFree ? 'coupon_free' : 'razorpay',
      razorpayOrderId: effectiveOrderId,
      razorpayPaymentId: effectivePaymentId,
      razorpaySignature: razorpaySignature || (isFree ? 'coupon_free_verified' : 'webhook_verified'),
      purchasedBy: userId || gym.ownerId,
      status: 'active',
    });
  } catch (err) {
    if (err?.code === 11000) {
      const winner = await GymSaaSSubscription.findOne({ $or: idempotencyFilters });
      const latestGym = await Gym.findById(gym._id);
      const expiryDate = latestGym?.saasExpiresAt || winner?.endDate || newEndDate;
      return {
        alreadyProcessed: true,
        gym: latestGym || gym,
        subscription: winner,
        notification: null,
        whatsappUrl: null,
        whatsappResult: null,
        targetPhone: targetPhoneOverride || gym.phone || '',
        expiryFormatted: new Date(expiryDate).toLocaleDateString('en-IN', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
        }),
      };
    }
    throw err;
  }

  // 4. Update Gym account state; roll back subscription claim if gym save fails so webhook can retry
  try {
    gym.status = 'active';
    gym.saasStatus = 'active';
    gym.saasExpiresAt = newEndDate;
    gym.saasPlanId = plan._id;
    await gym.save();
  } catch (gymSaveErr) {
    await GymSaaSSubscription.deleteOne({ _id: subscription._id }).catch(() => {});
    throw gymSaveErr;
  }

  // 5. Increment coupon usage count if applied
  if (appliedCoupon) {
    await SaaSCoupon.findByIdAndUpdate(appliedCoupon._id, { $inc: { usedCount: 1 } }).catch((e) =>
      console.warn('[SaaS Coupon Increment Warning]:', e.message)
    );
  }

  // 6. Remove checkout attempts for this gym/user/order
  const cleanupFilters = [{ gymId: gym._id }, { razorpayOrderId: effectiveOrderId }];
  if (userId) cleanupFilters.push({ userId });
  await SaaSCheckoutAttempt.deleteMany({ $or: cleanupFilters }).catch(() => {});

  // 7. Audit Log
  try {
    await AuditLog.create({
      gymId: gym._id,
      userId: userId || gym.ownerId,
      action: 'SAAS_SUBSCRIPTION_PURCHASE',
      details: {
        source,
        planName: plan.name,
        originalAmount: plan.price,
        discountAmount,
        couponCode: appliedCoupon ? appliedCoupon.code : null,
        amount: finalAmount,
        newExpiresAt: newEndDate,
        orderId: effectiveOrderId,
        paymentId: effectivePaymentId,
      },
    });
  } catch (auditErr) {
    console.warn('[SaaS AuditLog Warning]:', auditErr.message);
  }

  // 8. Dispatch WhatsApp & In-App Notification
  const targetPhone = gym.phone || targetPhoneOverride || '';
  const expiryFormatted = newEndDate.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  if (skipNotificationWait) {
    setImmediate(() => {
      sendActivationNotifications({
        gym,
        plan,
        finalAmount,
        discountAmount,
        appliedCoupon,
        razorpayPaymentId: effectivePaymentId,
        newEndDate,
        targetPhone,
      }).catch((err) => console.warn('[SaaS Webhook Notification Warning]:', err.message));
    });

    return {
      alreadyProcessed: false,
      gym,
      subscription,
      notification: null,
      whatsappUrl: targetPhone ? generateWhatsAppUrl(targetPhone, '') : null,
      whatsappResult: null,
      targetPhone,
      expiryFormatted,
    };
  }

  const notifRes = await sendActivationNotifications({
    gym,
    plan,
    finalAmount,
    discountAmount,
    appliedCoupon,
    razorpayPaymentId: effectivePaymentId,
    newEndDate,
    targetPhone,
  });

  return {
    alreadyProcessed: false,
    gym,
    subscription,
    notification: notifRes.notificationRecord,
    whatsappUrl: notifRes.whatsappUrl,
    whatsappResult: notifRes.whatsappResult,
    targetPhone,
    expiryFormatted: notifRes.expiryFormatted,
  };
};

/**
 * Records a failed Razorpay payment attempt on SaaSCheckoutAttempt and AuditLog.
 */
export const handleSaaSPaymentFailed = async ({
  razorpayOrderId,
  razorpayPaymentId,
  failureReason,
  gymId,
  userId,
}) => {
  let attempt = null;
  if (razorpayOrderId) {
    attempt = await SaaSCheckoutAttempt.findOneAndUpdate(
      {
        razorpayOrderId,
        status: { $ne: 'purchased' },
      },
      {
        $set: {
          status: 'payment_failed',
          failureReason: failureReason || 'Payment failed at Razorpay',
        },
      },
      { new: true }
    );
  }

  const resolvedGymId = gymId || attempt?.gymId;
  const resolvedUserId = userId || attempt?.userId;

  if (resolvedGymId) {
    await AuditLog.create({
      gymId: resolvedGymId,
      userId: resolvedUserId || undefined,
      action: 'SAAS_PAYMENT_FAILED',
      details: {
        razorpayOrderId,
        razorpayPaymentId,
        failureReason: failureReason || 'Payment failed',
      },
    }).catch((err) => console.warn('[SaaS Failed Payment Audit Warning]:', err.message));
  }

  return { attempt };
};

/**
 * Handles a full refund from Razorpay by cancelling the subscription and recalculating gym SaaS state.
 */
export const handleSaaSPaymentRefunded = async ({
  razorpayPaymentId,
  refundId,
  refundAmountInPaise,
}) => {
  if (!razorpayPaymentId) {
    return { processed: false, reason: 'missing_payment_id' };
  }

  const subscription = await GymSaaSSubscription.findOne({ razorpayPaymentId });
  if (!subscription) {
    return { processed: false, reason: 'subscription_not_found' };
  }

  if (subscription.status === 'cancelled') {
    return { processed: false, alreadyCancelled: true, subscription };
  }

  const expectedPaise = Math.round(Number(subscription.amount || 0) * 100);
  const isFullRefund = !refundAmountInPaise || refundAmountInPaise >= expectedPaise;

  if (!isFullRefund) {
    // Partial refund: log audit event without revoking the gym's subscription
    await AuditLog.create({
      gymId: subscription.gymId,
      userId: subscription.purchasedBy || undefined,
      action: 'SAAS_SUBSCRIPTION_PARTIAL_REFUND',
      details: {
        razorpayPaymentId,
        refundId,
        refundAmount: refundAmountInPaise / 100,
        subscriptionId: subscription._id,
      },
    }).catch(() => {});
    return { processed: true, partial: true, subscription };
  }

  subscription.status = 'cancelled';
  await subscription.save();

  const gym = await Gym.findById(subscription.gymId);
  if (gym) {
    const now = new Date();
    const latestActiveSub = await GymSaaSSubscription.findOne({
      gymId: gym._id,
      status: 'active',
      _id: { $ne: subscription._id },
    }).sort({ endDate: -1 });

    if (latestActiveSub && new Date(latestActiveSub.endDate) > now) {
      gym.saasStatus = 'active';
      gym.saasExpiresAt = latestActiveSub.endDate;
      gym.saasPlanId = latestActiveSub.planId;
    } else if (gym.trialEndsAt && new Date(gym.trialEndsAt) > now) {
      gym.saasStatus = 'trial';
      gym.saasExpiresAt = null;
      gym.saasPlanId = null;
    } else {
      gym.saasStatus = 'expired';
      gym.saasExpiresAt = now;
    }
    await gym.save();

    await Notification.create({
      gymId: gym._id,
      type: 'system',
      title: 'FitCore Subscription Refunded',
      message: `Your payment (${razorpayPaymentId}) for ${subscription.planNameSnapshot} has been refunded and the subscription has been cancelled.`,
      recipientPhone: gym.phone || '',
      isRead: false,
    }).catch(() => {});
  }

  await AuditLog.create({
    gymId: subscription.gymId,
    userId: subscription.purchasedBy || undefined,
    action: 'SAAS_SUBSCRIPTION_REFUNDED',
    details: {
      razorpayPaymentId,
      refundId,
      refundAmount: refundAmountInPaise ? refundAmountInPaise / 100 : subscription.amount,
      subscriptionId: subscription._id,
    },
  }).catch(() => {});

  return { processed: true, partial: false, subscription, gym };
};

export default {
  computeFutureDate,
  activateSaaSSubscription,
  handleSaaSPaymentFailed,
  handleSaaSPaymentRefunded,
};
