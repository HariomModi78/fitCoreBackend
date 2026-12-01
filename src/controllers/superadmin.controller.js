import Gym from '../models/Gym.js';
import User from '../models/User.js';
import SaaSPlan from '../models/SaaSPlan.js';
import SaaSCheckoutAttempt from '../models/SaaSCheckoutAttempt.js';
import GymSaaSSubscription from '../models/GymSaaSSubscription.js';
import AuditLog from '../models/AuditLog.js';
import ApiResponse from '../utils/apiResponse.js';
import ApiError from '../utils/apiError.js';
import asyncHandler from '../utils/asyncHandler.js';
import { escapeRegex } from '../middlewares/sanitize.js';

// Helper to compute accurate SaaS status for a gym
const computeEffectiveSaasStatus = (gym) => {
  if (gym.status === 'suspended' || gym.saasStatus === 'suspended') {
    return 'suspended';
  }
  if (gym.saasExpiresAt && new Date(gym.saasExpiresAt) < new Date()) {
    return 'expired';
  }
  if (gym.saasStatus === 'trial') {
    return 'trial';
  }
  if (gym.saasStatus === 'active' || gym.saasPlanId) {
    return 'active';
  }
  return gym.saasStatus || gym.status || 'trial';
};

// 1. Global Platform Metrics & KPI Overview (SaaS Application Data Only)
export const getPlatformStats = asyncHandler(async (req, res) => {
  const [
    allGyms,
    totalSaaSPlans,
    activePaidSubscriptions,
    allActiveSubs,
  ] = await Promise.all([
    Gym.find().select('status saasStatus saasExpiresAt saasPlanId ownerId').lean(),
    SaaSPlan.countDocuments({ isActive: true }),
    GymSaaSSubscription.countDocuments({ status: 'active' }),
    GymSaaSSubscription.find({
      status: 'active',
    }).populate('planId'),
  ]);

  let activeGyms = 0;
  let trialGyms = 0;
  let expiredGyms = 0;
  let suspendedGyms = 0;

  allGyms.forEach((g) => {
    const eff = computeEffectiveSaasStatus(g);
    if (eff === 'active') activeGyms += 1;
    else if (eff === 'trial') trialGyms += 1;
    else if (eff === 'expired') expiredGyms += 1;
    else if (eff === 'suspended') suspendedGyms += 1;
  });

  const totalGyms = allGyms.length;

  let estimatedMRR = 0;
  let totalSaaSRevenue = 0;
  const now = new Date();
  allActiveSubs.forEach((sub) => {
    if (typeof sub.amount === 'number') {
      totalSaaSRevenue += sub.amount;
    }
    const isCurrentlyActive = !sub.endDate || new Date(sub.endDate) >= now;
    if (isCurrentlyActive && sub.amount > 0 && sub.planId?.price) {
      const months =
        sub.planId.durationUnit === 'years'
          ? (sub.planId.duration || 1) * 12
          : sub.planId.durationUnit === 'days'
          ? (sub.planId.duration || 30) / 30
          : sub.planId.duration || 1;
      estimatedMRR += Math.round(sub.planId.price / (months || 1));
    }
  });

  const ownerIds = await Gym.distinct('ownerId');
  const totalOwners = ownerIds.filter(Boolean).length;

  // Recent 5 gyms with owner and SaaS plan details
  const recentGymsRaw = await Gym.find()
    .sort({ createdAt: -1 })
    .limit(5)
    .populate('ownerId', 'name email phone phoneVerified')
    .populate('saasPlanId', 'name price duration durationUnit')
    .lean();

  const recentGyms = recentGymsRaw.map((g) => ({
    ...g,
    effectiveSaasStatus: computeEffectiveSaasStatus(g),
  }));

  return ApiResponse.success(
    res,
    {
      summary: {
        totalGyms,
        activeGyms,
        trialGyms,
        expiredGyms,
        suspendedGyms,
        totalOwners,
        totalSaaSPlans,
        activePaidSubscriptions,
        totalSaaSRevenue,
        estimatedMRR,
      },
      recentGyms,
    },
    'Platform overview statistics retrieved successfully'
  );
});

// 2. Searchable, paginated gym tenants
export const getAllGyms = asyncHandler(async (req, res) => {
  const { search, status, page = 1, limit = 20 } = req.query;

  const query = {};
  if (search && search.trim()) {
    const s = escapeRegex(search.trim());
    query.$or = [
      { name: { $regex: s, $options: 'i' } },
      { email: { $regex: s, $options: 'i' } },
      { phone: { $regex: s, $options: 'i' } },
      { slug: { $regex: s, $options: 'i' } },
    ];
  }

  const allMatchingGyms = await Gym.find(query)
    .sort({ createdAt: -1 })
    .populate('ownerId', 'name email phone phoneVerified lastLogin')
    .populate('saasPlanId', 'name price originalPrice duration durationUnit')
    .lean();

  const withEffective = allMatchingGyms.map((g) => ({
    ...g,
    effectiveSaasStatus: computeEffectiveSaasStatus(g),
  }));

  const filteredGyms =
    status && status !== 'all'
      ? withEffective.filter((g) => g.effectiveSaasStatus === status)
      : withEffective;

  const p = Math.max(1, parseInt(page, 10));
  const l = Math.max(1, Math.min(100, parseInt(limit, 10)));
  const total = filteredGyms.length;
  const gyms = filteredGyms.slice((p - 1) * l, p * l);

  // Attach latest SaaS subscription to each gym (no gym member data)
  const gymIds = gyms.map((g) => g._id);
  const saasSubs = await GymSaaSSubscription.find({ gymId: { $in: gymIds } })
    .sort({ createdAt: -1 })
    .populate('planId', 'name price originalPrice duration durationUnit')
    .lean();

  const subMap = {};
  saasSubs.forEach((sub) => {
    if (!subMap[sub.gymId.toString()]) {
      subMap[sub.gymId.toString()] = sub;
    }
  });

  const enrichedGyms = gyms.map((gym) => ({
    ...gym,
    subscription: subMap[gym._id.toString()] || null,
  }));

  return ApiResponse.success(
    res,
    {
      gyms: enrichedGyms,
      pagination: {
        total,
        page: p,
        limit: l,
        totalPages: Math.ceil(total / l),
      },
    },
    'Gym tenants retrieved successfully'
  );
});

// 3. Update gym tenant status or extend trial
export const updateGymStatus = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status, extendDays } = req.body;

  const gym = await Gym.findById(id);
  if (!gym) {
    throw ApiError.notFound('Gym not found');
  }

  if (status && ['active', 'trial', 'suspended', 'inactive', 'expired'].includes(status)) {
    if (status === 'expired') {
      gym.saasStatus = 'expired';
      gym.status = 'inactive';
    } else {
      gym.status = status;
      if (['active', 'trial', 'suspended'].includes(status)) {
        gym.saasStatus = status;
      }
    }
  }

  // If extending trial or active period
  if (extendDays && parseInt(extendDays, 10) > 0) {
    const daysToAdd = parseInt(extendDays, 10);
    const currentExpiry =
      gym.saasExpiresAt && new Date(gym.saasExpiresAt) > new Date()
        ? new Date(gym.saasExpiresAt)
        : new Date();
    const newExpiry = new Date(currentExpiry.getTime() + daysToAdd * 24 * 60 * 60 * 1000);
    gym.saasExpiresAt = newExpiry;
    if (gym.status === 'suspended') gym.status = 'active';
    if (gym.saasStatus === 'expired') gym.saasStatus = 'active';

    const sub = await GymSaaSSubscription.findOne({ gymId: gym._id }).sort({ createdAt: -1 });
    if (sub) {
      sub.endDate = newExpiry;
      await sub.save();
    }
  }

  await gym.save();

  return ApiResponse.success(res, gym, 'Gym tenant updated successfully');
});

// 4. Platform Gym Owners & SuperAdmins List (SaaS Application Users)
export const getPlatformUsers = asyncHandler(async (req, res) => {
  const { search, page = 1, limit = 25 } = req.query;

  // Only include gym owners and superadmins
  const ownerIds = await Gym.distinct('ownerId');
  const query = {
    $or: [{ _id: { $in: ownerIds } }, { isSuperAdmin: true }],
  };

  if (search && search.trim()) {
    const s = escapeRegex(search.trim());
    query.$and = [
      {
        $or: [
          { name: { $regex: s, $options: 'i' } },
          { email: { $regex: s, $options: 'i' } },
          { phone: { $regex: s, $options: 'i' } },
        ],
      },
    ];
  }

  const p = Math.max(1, parseInt(page, 10));
  const l = Math.max(1, Math.min(100, parseInt(limit, 10)));
  const skip = (p - 1) * l;

  const [total, users] = await Promise.all([
    User.countDocuments(query),
    User.find(query)
      .select('-password')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(l)
      .lean(),
  ]);

  // Attach owned gyms & their SaaS plan info
  const userIds = users.map((u) => u._id);
  const ownedGyms = await Gym.find({ ownerId: { $in: userIds } })
    .populate('saasPlanId', 'name price duration durationUnit')
    .select('name slug ownerId saasStatus saasExpiresAt saasPlanId status')
    .lean();

  const gymsByOwner = {};
  ownedGyms.forEach((g) => {
    const key = g.ownerId?.toString();
    if (!key) return;
    if (!gymsByOwner[key]) gymsByOwner[key] = [];
    gymsByOwner[key].push(g);
  });

  const enrichedUsers = users.map((u) => ({
    ...u,
    gyms: gymsByOwner[u._id.toString()] || [],
  }));

  return ApiResponse.success(
    res,
    {
      users: enrichedUsers,
      pagination: {
        total,
        page: p,
        limit: l,
        totalPages: Math.ceil(total / l),
      },
    },
    'Platform owners retrieved successfully'
  );
});

// 5. Platform Audit Logs
export const getPlatformAuditLogs = asyncHandler(async (req, res) => {
  const { limit = 50 } = req.query;
  const l = Math.max(1, Math.min(200, parseInt(limit, 10)));

  const logs = await AuditLog.find()
    .sort({ createdAt: -1 })
    .limit(l)
    .populate('gymId', 'name slug')
    .populate('userId', 'name email')
    .lean();

  return ApiResponse.success(res, logs, 'Audit logs retrieved successfully');
});

// 6. SaaS Checkout Leads & Purchase Attempts (Grouped by User for Customer Support)
export const getCheckoutAttempts = asyncHandler(async (req, res) => {
  const { status = 'all', search = '', page = 1, limit = 25 } = req.query;

  const pipeline = [
    { $sort: { updatedAt: -1 } },
    {
      $group: {
        _id: '$userId',
        userId: { $first: '$userId' },
        gymId: { $first: '$gymId' },
        gymName: { $first: '$gymName' },
        ownerName: { $first: '$ownerName' },
        email: { $first: '$email' },
        phone: { $first: '$phone' },
        latestStatus: { $first: '$status' },
        latestPlanName: { $first: '$planName' },
        latestFinalAmount: { $first: '$finalAmount' },
        latestAppliedCoupon: { $first: '$appliedCouponCode' },
        latestUpdatedAt: { $first: '$updatedAt' },
        totalAttempts: { $sum: 1 },
        attempts: {
          $push: {
            _id: '$_id',
            planName: '$planName',
            planPrice: '$planPrice',
            finalAmount: '$finalAmount',
            appliedCouponCode: '$appliedCouponCode',
            couponsTried: '$couponsTried',
            status: '$status',
            failureReason: '$failureReason',
            createdAt: '$createdAt',
            updatedAt: '$updatedAt',
          },
        },
      },
    },
    { $sort: { latestUpdatedAt: -1 } },
  ];

  const allGrouped = await SaaSCheckoutAttempt.aggregate(pipeline);

  // Compute summary counts across grouped users
  const summary = {
    total: allGrouped.length,
    purchased: allGrouped.filter((u) => u.latestStatus === 'purchased').length,
    paymentAbandoned: allGrouped.filter((u) =>
      ['payment_initiated', 'payment_abandoned', 'payment_failed'].includes(u.latestStatus)
    ).length,
    checkoutLeft: allGrouped.filter((u) => u.latestStatus === 'checkout_opened').length,
  };

  // Apply status & search filters
  let filtered = allGrouped;
  if (status && status !== 'all') {
    if (status === 'abandoned') {
      filtered = filtered.filter((u) =>
        ['payment_initiated', 'payment_abandoned', 'payment_failed'].includes(u.latestStatus)
      );
    } else {
      filtered = filtered.filter((u) => u.latestStatus === status);
    }
  }

  if (search && search.trim()) {
    const q = search.trim().toLowerCase();
    filtered = filtered.filter((u) => {
      const matchBasic =
        (u.gymName || '').toLowerCase().includes(q) ||
        (u.ownerName || '').toLowerCase().includes(q) ||
        (u.email || '').toLowerCase().includes(q) ||
        (u.phone || '').toLowerCase().includes(q) ||
        (u.latestPlanName || '').toLowerCase().includes(q);
      const matchCoupon = u.attempts?.some((a) =>
        a.couponsTried?.some((c) => (c.code || '').toLowerCase().includes(q))
      );
      return matchBasic || matchCoupon;
    });
  }

  const p = Math.max(1, parseInt(page, 10));
  const l = Math.max(1, Math.min(100, parseInt(limit, 10)));
  const total = filtered.length;
  const paginatedUsers = filtered.slice((p - 1) * l, p * l);

  return ApiResponse.success(
    res,
    {
      users: paginatedUsers,
      summary,
      pagination: {
        total,
        page: p,
        limit: l,
        totalPages: Math.ceil(total / l),
      },
    },
    'Checkout leads retrieved successfully'
  );
});

// 7. Mark User Checkout Leads as Resolved (Delete all attempt documents of that user)
export const resolveUserCheckoutAttempts = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const result = await SaaSCheckoutAttempt.deleteMany({ userId });

  return ApiResponse.success(
    res,
    { deletedCount: result.deletedCount },
    `Resolved and removed ${result.deletedCount} checkout attempt(s)`
  );
});
