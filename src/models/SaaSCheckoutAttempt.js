import mongoose from 'mongoose';

const couponTrySchema = new mongoose.Schema(
  {
    code: { type: String, required: true, uppercase: true, trim: true },
    valid: { type: Boolean, default: false },
    discountAmount: { type: Number, default: 0 },
    message: { type: String, default: '' },
    triedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const saasCheckoutAttemptSchema = new mongoose.Schema(
  {
    gymId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Gym',
      required: true,
      index: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    gymName: { type: String, default: '' },
    ownerName: { type: String, default: '' },
    email: { type: String, default: '' },
    phone: { type: String, default: '' },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SaaSPlan',
      required: true,
    },
    planName: { type: String, default: '' },
    planPrice: { type: Number, default: 0 },
    couponsTried: {
      type: [couponTrySchema],
      default: [],
    },
    appliedCouponCode: { type: String, default: null },
    finalAmount: { type: Number, default: 0 },
    status: {
      type: String,
      enum: [
        'checkout_opened',
        'payment_initiated',
        'payment_abandoned',
        'payment_failed',
        'purchased',
      ],
      default: 'checkout_opened',
      index: true,
    },
    failureReason: { type: String, default: null },
    razorpayOrderId: { type: String, default: null },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

saasCheckoutAttemptSchema.index({ createdAt: -1 });

export const SaaSCheckoutAttempt = mongoose.model(
  'SaaSCheckoutAttempt',
  saasCheckoutAttemptSchema
);
export default SaaSCheckoutAttempt;
