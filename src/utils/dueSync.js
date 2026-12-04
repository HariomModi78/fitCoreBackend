import Subscription from '../models/Subscription.js';

/**
 * Computes the net outstanding due amount for a member across all subscriptions in a gym.
 * Positive = total pending due; negative = advance credit.
 */
export const computeMemberTotalDue = async (memberId, gymId) => {
  const [agg] = await Subscription.aggregate([
    {
      $match: {
        gymId,
        memberId,
      },
    },
    {
      $group: {
        _id: null,
        totalDue: { $sum: { $ifNull: ['$dueAmount', 0] } },
      },
    },
  ]);

  return agg?.totalDue ?? 0;
};
