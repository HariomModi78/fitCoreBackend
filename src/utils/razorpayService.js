import Razorpay from 'razorpay';
import crypto from 'crypto';

const getRazorpayInstance = () => {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (
    keyId &&
    keySecret &&
    !keyId.includes('placeholder') &&
    !keyId.includes('sandbox')
  ) {
    return new Razorpay({
      key_id: keyId,
      key_secret: keySecret,
    });
  }
  return null;
};

export const createRazorpayOrder = async ({ amount, currency = 'INR', receipt, notes = {} }) => {
  const razorpay = getRazorpayInstance();
  const amountInPaise = Math.round(amount * 100);

  if (razorpay) {
    try {
      const order = await razorpay.orders.create({
        amount: amountInPaise,
        currency,
        receipt: receipt || `rec_${Date.now()}`,
        notes,
      });
      return {
        id: order.id,
        amount: order.amount,
        currency: order.currency,
        keyId: process.env.RAZORPAY_KEY_ID,
        isSandbox: false,
      };
    } catch (err) {
      console.warn('[Razorpay API Warning]: Falling back to local sandbox order due to:', err.message);
    }
  }

  // Developer Sandbox / Test Simulation fallback
  const mockOrderId = `order_rzp_mock_${Date.now()}`;
  return {
    id: mockOrderId,
    amount: amountInPaise,
    currency,
    keyId: process.env.RAZORPAY_KEY_ID || 'rzp_test_fitcore_sandbox',
    isSandbox: true,
  };
};

export const verifyRazorpayPayment = async ({ orderId, paymentId, signature }) => {
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  const isProduction = process.env.NODE_ENV === 'production';

  // 1. Sandbox simulation orders auto-verify in non-production environments ONLY
  if (!isProduction) {
    if (
      (orderId && orderId.startsWith('order_rzp_mock_')) ||
      signature === 'mock_signature_sandbox' ||
      !keySecret ||
      keySecret.includes('sandbox') ||
      keySecret.includes('placeholder')
    ) {
      console.log('[Razorpay Sandbox]: Simulating successful payment in non-production environment');
      return true;
    }
  }

  // 2. Direct Razorpay API verification (The ultimate truth!)
  // If paymentId is a real Razorpay payment, check status directly on Razorpay servers
  const razorpay = getRazorpayInstance();
  if (razorpay && paymentId && paymentId.startsWith('pay_')) {
    try {
      const payment = await razorpay.payments.fetch(paymentId);
      console.log(`[Razorpay Direct Verification]: Payment ${paymentId} status is '${payment.status}'`);
      if (payment.status === 'captured') {
        return true;
      }
      if (payment.status === 'authorized') {
        await razorpay.payments.capture(paymentId, payment.amount);
        return true;
      }
    } catch (fetchErr) {
      console.warn('[Razorpay API Fetch Warning]:', fetchErr.error?.description || fetchErr.message || fetchErr);
    }
  }

  // 3. HMAC Signature verification with timing-safe comparison (prevents timing attacks)
  if (orderId && paymentId && signature && keySecret) {
    const generatedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    try {
      const genBuffer = Buffer.from(generatedSignature);
      const sigBuffer = Buffer.from(signature);
      if (genBuffer.length === sigBuffer.length && crypto.timingSafeEqual(genBuffer, sigBuffer)) {
        return true;
      }
    } catch (e) {
      return false;
    }
  }

  return false;
};

export const verifyRazorpayWebhookSignature = ({ rawBody, signature }) => {
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!webhookSecret || !signature || !rawBody) {
    return false;
  }

  const payload = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody));

  const generatedSignature = crypto
    .createHmac('sha256', webhookSecret)
    .update(payload)
    .digest('hex');

  try {
    const genBuffer = Buffer.from(generatedSignature, 'utf8');
    const sigBuffer = Buffer.from(String(signature), 'utf8');
    return genBuffer.length === sigBuffer.length && crypto.timingSafeEqual(genBuffer, sigBuffer);
  } catch {
    return false;
  }
};

export default {
  createRazorpayOrder,
  verifyRazorpayPayment,
  verifyRazorpayWebhookSignature,
};
