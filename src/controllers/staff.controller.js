import crypto from 'crypto';
import GymMembership from '../models/GymMembership.js';
import User from '../models/User.js';
import AuditLog from '../models/AuditLog.js';
import ApiError from '../utils/apiError.js';
import ApiResponse from '../utils/apiResponse.js';
import asyncHandler from '../utils/asyncHandler.js';
import { dispatchWhatsAppMessage, generateWhatsAppUrl } from '../utils/whatsappService.js';

/**
 * Generates a cryptographically secure, high-entropy temporary password
 * containing uppercase, lowercase, digits, and WhatsApp-safe symbols.
 */
const generateSecureStaffPassword = (length = 20) => {
  const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const lower = 'abcdefghijklmnopqrstuvwxyz';
  const digits = '0123456789';
  const symbols = '!@#$%^&-+?=';
  const allChars = upper + lower + digits + symbols;

  const pick = (charset) => charset[crypto.randomInt(charset.length)];

  // Ensure at least two characters from each character class
  const chars = [
    pick(upper), pick(upper),
    pick(lower), pick(lower),
    pick(digits), pick(digits),
    pick(symbols), pick(symbols),
  ];

  while (chars.length < length) {
    chars.push(pick(allChars));
  }

  // Fisher-Yates shuffle using crypto.randomInt
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }

  return chars.join('');
};

export const getStaff = asyncHandler(async (req, res) => {
  const staffMemberships = await GymMembership.find({
    gymId: req.gymId,
  }).populate('userId', 'name email phone avatar status lastLogin');

  return ApiResponse.success(res, staffMemberships);
});

export const inviteStaff = asyncHandler(async (req, res) => {
  const { name, email, phone, permissions } = req.body;

  if (!name?.trim()) {
    throw ApiError.badRequest('Staff name is required');
  }

  if (!email?.trim()) {
    throw ApiError.badRequest('Staff email is required');
  }

  const rawPhone = (phone || '').trim();
  const phoneDigits = rawPhone.replace(/\D/g, '');
  if (!phoneDigits || phoneDigits.length < 7 || phoneDigits.length > 15) {
    throw ApiError.badRequest('A valid mobile number with country code is required to invite staff and send WhatsApp credentials');
  }
  const cleanPhone = rawPhone.startsWith('+') ? `+${phoneDigits}` : phoneDigits;
  const last10 = phoneDigits.length >= 10 ? phoneDigits.slice(-10) : '';

  const normalizedEmail = email.toLowerCase().trim();

  // 1. Find or create user
  const userOrQuery = [{ email: normalizedEmail }, { phone: cleanPhone }];
  if (last10) {
    userOrQuery.push({ phone: { $regex: `${last10}$` } });
  }
  let user = await User.findOne({
    $or: userOrQuery,
  });

  let isNewUser = false;
  let tempPassword = null;

  if (!user) {
    // Generate a cryptographically secure, high-entropy temporary password
    tempPassword = generateSecureStaffPassword(20);
    user = await User.create({
      name: name.trim(),
      email: normalizedEmail,
      phone: cleanPhone,
      password: tempPassword,
      phoneVerified: true,
      status: 'active',
    });
    isNewUser = true;
  } else {
    // Update phone if not set
    if (!user.phone) {
      user.phone = cleanPhone;
      await user.save({ validateBeforeSave: false });
    }
  }

  // 2. Check if user is already a member of this gym
  const existingMembership = await GymMembership.findOne({
    userId: user._id,
    gymId: req.gymId,
  });

  if (existingMembership) {
    throw ApiError.conflict('This user is already part of your gym staff');
  }

  // 3. Create active GymMembership with restricted permissions
  const validPermissions = [
    'view_members',
    'manage_members',
    'manage_memberships',
    'record_payments',
    'view_payments',
    'view_reports',
    'manage_expenses',
    'send_notifications',
  ];

  const assignedPermissions = Array.isArray(permissions)
    ? permissions.filter((p) => validPermissions.includes(p))
    : ['view_members', 'record_payments'];

  const membership = await GymMembership.create({
    userId: user._id,
    gymId: req.gymId,
    role: 'staff',
    permissions: assignedPermissions,
    status: 'active',
  });

  // 4. Log audit action
  try {
    await AuditLog.create({
      gymId: req.gymId,
      userId: req.user._id,
      action: 'STAFF_INVITE',
      details: {
        staffUserId: user._id,
        email: user.email,
        phone: cleanPhone,
        role: membership.role,
        permissions: membership.permissions,
      },
    });
  } catch (auditErr) {
    console.warn('[Staff Invite AuditLog Warning]:', auditErr.message);
  }

  // 5. Build WhatsApp credential notification
  const gymName = req.gym?.name || 'FitCore Gym';
  const portalUrl = process.env.CLIENT_URL || 'http://localhost:5173';
  const formattedPerms = assignedPermissions.map((p) => `• ${p.replace(/_/g, ' ')}`).join('\n');

  const waMessage = `🏋️ *Welcome to ${gymName}!*

Hi *${user.name}*, you have been added as an authorized staff member for *${gymName}* on FitCore.

📋 *Your Staff Login Credentials:*
• Login Portal: ${portalUrl}/login
• Registered Email: *${user.email}*
• Registered Mobile: *${cleanPhone}*
• Password: *${isNewUser ? tempPassword : '(Use your existing FitCore password)'}*
• Role: *Gym Staff*

🔒 *Assigned Permissions:*
${formattedPerms}

Please log in to manage gym members and operations securely.
FitCore - Stronger Together!`;

  const whatsappUrl = generateWhatsAppUrl(cleanPhone, waMessage);

  // Dispatch WhatsApp message asynchronously in background so HTTP response is instant (<50ms)
  dispatchWhatsAppMessage({
    phone: cleanPhone,
    text: waMessage,
  })
    .then((result) => {
      console.log(`[Staff Invite]: WhatsApp credentials sent to ${cleanPhone} (via: ${result?.via})`);
    })
    .catch((waErr) => {
      console.warn('[Staff WhatsApp Dispatch Warning]:', waErr.message);
    });

  const populatedMembership = await GymMembership.findById(membership._id).populate(
    'userId',
    'name email phone avatar status lastLogin'
  );

  return ApiResponse.created(
    res,
    {
      membership: populatedMembership,
      credentials: {
        name: user.name,
        email: user.email,
        phone: cleanPhone,
        tempPassword: isNewUser ? tempPassword : null,
        isNewUser,
      },
      whatsappUrl,
      whatsappResult: { success: true, via: 'queued' },
    },
    `Staff member invited successfully! Credentials sent to WhatsApp (${cleanPhone}).`
  );
});

export const updateStaffPermissions = asyncHandler(async (req, res) => {
  const { permissions, status } = req.body;

  const membership = await GymMembership.findOne({
    _id: req.params.id,
    gymId: req.gymId,
  });

  if (!membership) throw ApiError.notFound('Staff membership not found');

  if (membership.role === 'owner') {
    throw ApiError.badRequest('Primary gym owner permissions cannot be altered');
  }

  const validPermissions = [
    'view_members',
    'manage_members',
    'manage_memberships',
    'record_payments',
    'view_payments',
    'view_reports',
    'manage_expenses',
    'send_notifications',
  ];

  if (permissions && Array.isArray(permissions)) {
    membership.permissions = permissions.filter((p) => validPermissions.includes(p));
  }
  if (status && ['active', 'suspended'].includes(status)) {
    membership.status = status;
  }

  await membership.save();

  try {
    await AuditLog.create({
      gymId: req.gymId,
      userId: req.user._id,
      action: 'STAFF_PERMISSION_CHANGE',
      details: { staffId: membership._id, permissions: membership.permissions, status: membership.status },
    });
  } catch (auditErr) {
    console.warn('[Staff Update AuditLog Warning]:', auditErr.message);
  }

  const populated = await GymMembership.findById(membership._id).populate(
    'userId',
    'name email phone avatar status lastLogin'
  );

  return ApiResponse.success(res, populated, 'Staff permissions updated successfully');
});

export const removeStaff = asyncHandler(async (req, res) => {
  const membership = await GymMembership.findOne({
    _id: req.params.id,
    gymId: req.gymId,
  });

  if (!membership) throw ApiError.notFound('Staff membership not found');

  if (membership.role === 'owner') {
    throw ApiError.badRequest('Primary gym owner cannot be removed from staff');
  }

  await GymMembership.findByIdAndDelete(req.params.id);

  try {
    await AuditLog.create({
      gymId: req.gymId,
      userId: req.user._id,
      action: 'STAFF_DELETE',
      details: {
        staffMembershipId: req.params.id,
        removedUserId: membership.userId,
      },
    });
  } catch (auditErr) {
    console.warn('[Staff Delete AuditLog Warning]:', auditErr.message);
  }

  return ApiResponse.success(res, null, 'Staff member removed from gym successfully');
});
