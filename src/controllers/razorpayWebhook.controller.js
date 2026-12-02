import Gym from '../models/Gym.js';
import SaaSPlan from '../models/SaaSPlan.js';
import SaaSCoupon from '../models/SaaSCoupon.js';
import SaaSCheckoutAttempt from '../models/SaaSCheckoutAttempt.js';
import { verifyRazorpayWebhookSignature } from '../utils/razorpayService.js';
import {
  activateSaaSSubscription,
  handleSaaSPaymentFailed,
  handleSaaSPaymentRefunded,
} from '../services/saasSubscription.service.js';

/**
 * POST /api/v1/webhook/razorpay
 * Receives asynchronous Razorpay webhook events so gym accounts stay accurate and consistent
 * even if the user's browser/system disconnects or crashes during checkout.
 */
export const handleRazorpayWebhook = async (req, res) => {
  if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
    console.error('[Razorpay Webhook Error]: RAZORPAY_WEBHOOK_SECRET is not configured.');
    return res.status(500).json({
      success: false,
      message: 'Razorpay webhook secret is not configured',
    });
  }

  const signature = req.headers['x-razorpay-signature'];
  const eventId = req.headers['x-razorpay-event-id'] || '';
  const rawBody = req.rawBody ?? req.body;

  const isValidSignature = verifyRazorpayWebhookSignature({ rawBody, signature });
  if (!isValidSignature) {
    console.warn('[Razorpay Webhook]: Invalid signature rejected.', { eventId });
    return res.status(401).json({
      success: false,
      message: 'Invalid Razorpay webhook signature',
    });
  }

  const { event, payload } = req.body || {};

  try {
    if (event === 'payment.captured' || event === 'order.paid') {
      const paymentEntity = payload?.payment?.entity;
      const orderEntity = payload?.order?.entity;

      const razorpayPaymentId = paymentEntity?.id;
      const razorpayOrderId = paymentEntity?.order_id || orderEntity?.id;
      const notes = {
        ...(orderEntity?.notes || {}),
        ...(paymentEntity?.notes || {}),
      };

      if (!razorpayOrderId || !razorpayPaymentId) {
        return res.status(200).json({
          received: true,
          event,
          eventId,
          ignored: 'missing_order_or_payment_id',
        });
      }

      const attempt = await SaaSCheckoutAttempt.findOne({ razorpayOrderId });
      const gymId = notes.gymId || attempt?.gymId;
      const planId = notes.planId || attempt?.planId;

      const gym = gymId ? await Gym.findById(gymId) : null;
      let plan = planId ? await SaaSPlan.findById(planId) : null;
      if (!plan && notes.planName) {
        plan = await SaaSPlan.findOne({ name: notes.planName });
      }

      if (!gym || !plan) {
        console.warn('[Razorpay Webhook]: Gym or plan not found for order', {
          razorpayOrderId,
          razorpayPaymentId,
          gymId,
          planId,
        });
        return res.status(200).json({
          received: true,
          event,
          eventId,
          ignored: 'gym_or_plan_not_found',
        });
      }

      const couponCode = (notes.couponCode || attempt?.appliedCouponCode || '').trim();
      const appliedCoupon = couponCode
        ? await SaaSCoupon.findOne({ code: couponCode.toUpperCase() })
        : null;

      const paidAmountRupees =
        paymentEntity?.amount != null
          ? Number(paymentEntity.amount) / 100
          : Number(notes.finalAmount ?? attempt?.finalAmount ?? plan.price);

      const expectedFinalAmount =
        notes.finalAmount != null ? Number(notes.finalAmount) : paidAmountRupees;

      if (paidAmountRupees < expectedFinalAmount) {
        console.warn('[Razorpay Webhook]: Paid amount less than expected order amount', {
          razorpayOrderId,
          paidAmountRupees,
          expectedFinalAmount,
        });
        return res.status(200).json({
          received: true,
          event,
          eventId,
          ignored: 'underpaid_amount',
        });
      }

      const discountAmount =
        notes.discountAmount != null
          ? Number(notes.discountAmount)
          : Math.max(0, Number(plan.price) - paidAmountRupees);

      const result = await activateSaaSSubscription({
        gym,
        plan,
        userId: notes.userId || attempt?.userId || gym.ownerId,
        appliedCoupon,
        finalAmount: paidAmountRupees,
        discountAmount,
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature: String(signature),
        source: `webhook:${event}`,
        skipNotificationWait: true,
      });

      return res.status(200).json({
        received: true,
        event,
        eventId,
        alreadyProcessed: result.alreadyProcessed,
        subscriptionId: result.subscription?._id,
      });
    }

    if (event === 'payment.failed') {
      const paymentEntity = payload?.payment?.entity;
      const razorpayOrderId = paymentEntity?.order_id;
      const razorpayPaymentId = paymentEntity?.id;
      const failureReason =
        paymentEntity?.error_description ||
        paymentEntity?.error_reason ||
        paymentEntity?.error_code ||
        'Payment failed';
      const notes = paymentEntity?.notes || {};

      await handleSaaSPaymentFailed({
        razorpayOrderId,
        razorpayPaymentId,
        failureReason,
        gymId: notes.gymId,
        userId: notes.userId,
      });

      return res.status(200).json({
        received: true,
        event,
        eventId,
      });
    }

    if (event === 'refund.processed' || event === 'payment.refunded') {
      const refundEntity = payload?.refund?.entity;
      const paymentEntity = payload?.payment?.entity;
      const razorpayPaymentId = refundEntity?.payment_id || paymentEntity?.id;
      const refundId = refundEntity?.id;
      const refundAmountInPaise = refundEntity?.amount ?? paymentEntity?.amount_refunded;

      const refundResult = await handleSaaSPaymentRefunded({
        razorpayPaymentId,
        refundId,
        refundAmountInPaise,
      });

      return res.status(200).json({
        received: true,
        event,
        eventId,
        ...refundResult,
      });
    }

    return res.status(200).json({
      received: true,
      event,
      eventId,
      ignored: true,
    });
  } catch (err) {
    console.error('[Razorpay Webhook Processing Error]:', err);
    // Return 500 so Razorpay retries on transient failures
    return res.status(500).json({
      success: false,
      message: 'Webhook processing failed',
    });
  }
};

/**
 * GET /api/v1/webhook/razorpay/status
 * Diagnostic status check for Razorpay webhook configuration
 */
export const getRazorpayWebhookStatus = (req, res) => {
  return res.status(200).json({
    active: true,
    service: 'FitCore Razorpay Webhook Gateway',
    webhookSecretConfigured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET),
    razorpayKeysConfigured: Boolean(
      process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET
    ),
    timestamp: new Date().toISOString(),
  });
};

export default {
  handleRazorpayWebhook,
  getRazorpayWebhookStatus,
};
