const prisma = require('../config/prisma');
const { hashPassword, comparePassword } = require('../utils/hash');
const { uploadImage, uploadDocument } = require('../services/upload.service');
const { getUserNotifications, markAsRead, markAllReadForUser, deleteNotification, getNotificationAnalytics, registerDevice, removeDevice, updatePreferences, getPreferences } = require('../services/notification.service');
const { saveUserProfile, getUserProfile, isUsernameAvailable, setUsername } = require('../services/userProfile.service');
const { resolveOrganization } = require('../services/organization.service');

async function getProfile(req, res) {
  try {
    const [user, mentor, profile, onboarding, followersCount, followingCount, userLanguages] = await Promise.all([
      prisma.user.findUnique({
        where: { id: req.user.id },
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          avatar: true,
          role: true,
          onboardingRole: true,
          isEmailVerified: true,
          createdAt: true,
          username: true,
          currentRole: true,
          currency: true,
          mustChangePassword: true,
          twoFactorEnabled: true,
          // Profile extension
          headline: true,
          bio: true,
          bannerImageUrl: true,
          bannerPosition: true,
          currentCompany: true,
          companyId: true,
          jobTitle: true,
          university: true,
          universityId: true,
          degree: true,
          graduationYear: true,
          skills: true,
          city: true,
          state: true,
          country: true,
          websiteUrl: true,
          socialLinks: true,
        }
      }),
      prisma.mentor.findUnique({
        where: { userId: req.user.id },
        select: {
          id: true,
          approvalStatus: true,
          isActive: true,
          displayName: true,
          bio: true,
          avatar: true,
          bannerImageUrl: true,
          bannerPosition: true,
          headline: true,
          currentRole: true,
          company: true,
          institutionType: true,
          institutionName: true,
          expertise: true,
          rating: true,
          totalSessions: true,
          pricePerSession: true,
          languages: true,
          country: true,
          state: true,
          city: true,
          location: true,
        }
      }),
      prisma.mentorProfile.findUnique({
        where: { mentorId: req.user.id },
        select: { onboardingStatus: true }
      }),
      prisma.mentorOnboarding.findUnique({
        where: { userId: req.user.id },
        select: { completed: true }
      }),
      prisma.userFollow.count({ where: { followingId: req.user.id } }),
      prisma.userFollow.count({ where: { followerId: req.user.id } }),
      prisma.userLanguage.findMany({
        where: { userId: req.user.id },
        orderBy: { displayOrder: 'asc' },
        select: { id: true, languageCode: true, languageName: true, proficiency: true, displayOrder: true }
      }),
    ]);

    // Automatically resolve organization branding
    const compName = user?.currentCompany || mentor?.company || (mentor?.institutionType === 'COMPANY' ? mentor?.institutionName : null);
    const uniName = user?.university || (mentor?.institutionType === 'COLLEGE' ? mentor?.institutionName : null);

    const [companyOrg, universityOrg] = await Promise.all([
      compName ? resolveOrganization(compName, 'COMPANY') : null,
      uniName ? resolveOrganization(uniName, 'UNIVERSITY') : null,
    ]);

    const { getFlag } = require('../services/menteeOnboarding.service');
    const menteeOnboarding = await getFlag(user);

    const enrichedUser = {
      ...user,
      menteeOnboarding,
      onboardingRole: user?.onboardingRole || null,
      username: user?.username || null,
      currentRole: user?.currentRole || user?.jobTitle || mentor?.currentRole || null,
      headline: user?.headline || mentor?.headline || (user?.currentRole ? `${user.currentRole}` : null),
      bio: user?.bio || mentor?.bio || null,
      currentCompany: user?.currentCompany || mentor?.company || (mentor?.institutionType === 'COMPANY' ? mentor?.institutionName : null),
      university: user?.university || (mentor?.institutionType === 'COLLEGE' ? mentor?.institutionName : null),
      bannerImageUrl: user?.bannerImageUrl || mentor?.bannerImageUrl || null,
      bannerPosition: user?.bannerPosition || mentor?.bannerPosition || '50% 50%',
      skills: (user?.skills && user.skills.length > 0) ? user.skills : (mentor?.expertise || []),
      city: user?.city || mentor?.city || null,
      state: user?.state || mentor?.state || null,
      country: user?.country || mentor?.country || null,
      followersCount: followersCount || 0,
      followingCount: followingCount || 0,
      languages: userLanguages || [],
      companyBranding: companyOrg,
      universityBranding: universityOrg,
    };

    const enrichedMentor = mentor ? {
      ...mentor,
      onboardingCompleted: Boolean(onboarding?.completed || ['COMPLETED', 'COMPLETED_EMAIL_SENT'].includes(profile?.onboardingStatus)),
      bannerImageUrl: mentor.bannerImageUrl || user?.bannerImageUrl || null,
      bannerPosition: mentor.bannerPosition || user?.bannerPosition || '50% 50%',
      headline: mentor.headline || user?.headline || null,
    } : null;

    res.json({ user: enrichedUser, mentor: enrichedMentor });
  } catch (e) {
    console.error('getProfile error:', e);
    res.status(500).json({ error: 'Failed to get profile' });
  }
}

async function updateProfile(req, res) {
  try {
    const {
      name,
      phone,
      username,
      currentRole,
      currency,
      headline,
      bio,
      bannerPosition,
      currentCompany,
      companyId,
      jobTitle,
      university,
      universityId,
      degree,
      graduationYear,
      skills,
      city,
      state,
      country,
      websiteUrl,
      socialLinks,
    } = req.body;

    const data = {};
    if (name) data.name = name.trim();
    if (phone !== undefined) data.phone = phone ? phone.trim() : null;
    if (currentRole !== undefined) data.currentRole = currentRole ? currentRole.trim() : null;
    if (currency !== undefined) data.currency = currency;
    if (headline !== undefined) data.headline = headline ? headline.trim() : null;
    if (bio !== undefined) data.bio = bio ? bio.trim() : null;
    if (bannerPosition !== undefined) data.bannerPosition = bannerPosition;
    if (currentCompany !== undefined) data.currentCompany = currentCompany ? currentCompany.trim() : null;
    if (companyId !== undefined) data.companyId = companyId;
    if (jobTitle !== undefined) data.jobTitle = jobTitle ? jobTitle.trim() : null;
    if (university !== undefined) data.university = university ? university.trim() : null;
    if (universityId !== undefined) data.universityId = universityId;
    if (degree !== undefined) data.degree = degree ? degree.trim() : null;
    if (graduationYear !== undefined) {
      data.graduationYear = graduationYear ? parseInt(graduationYear) || null : null;
    }
    if (skills !== undefined) {
      if (Array.isArray(skills)) {
        data.skills = skills.map(s => String(s).trim()).filter(Boolean);
      } else if (typeof skills === 'string') {
        data.skills = skills.split(',').map(s => s.trim()).filter(Boolean);
      }
    }
    if (city !== undefined) data.city = city ? city.trim() : null;
    if (state !== undefined) data.state = state ? state.trim() : null;
    if (country !== undefined) data.country = country ? country.trim() : null;
    if (websiteUrl !== undefined) data.websiteUrl = websiteUrl ? websiteUrl.trim() : null;
    if (socialLinks !== undefined) {
      data.socialLinks = typeof socialLinks === 'string' ? JSON.parse(socialLinks) : socialLinks;
    }

    if (req.file) data.avatar = await uploadImage(req.file, 'avatars');

    // Handle Username Uniqueness
    if (username) {
      const usernameResult = await setUsername(req.user.id, username);
      if (!usernameResult.success) {
        return res.status(400).json({ error: usernameResult.error });
      }
      data.username = username.toLowerCase().trim();
    }

    // Update User in Postgres
    const user = await prisma.user.update({
      where: { id: req.user.id },
      data,
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        avatar: true,
        role: true,
        onboardingRole: true,
        username: true,
        currentRole: true,
        currency: true,
        headline: true,
        bio: true,
        bannerImageUrl: true,
        bannerPosition: true,
        currentCompany: true,
        companyId: true,
        jobTitle: true,
        university: true,
        universityId: true,
        degree: true,
        graduationYear: true,
        skills: true,
        city: true,
        state: true,
        country: true,
        websiteUrl: true,
        socialLinks: true,
      }
    });

    // If user is a mentor, sync overlapping fields to Mentor model
    const mentorUpdateData = {};
    if (data.name) mentorUpdateData.displayName = data.name;
    if (data.avatar !== undefined) mentorUpdateData.avatar = data.avatar;
    if (data.bio !== undefined) mentorUpdateData.bio = data.bio;
    if (data.headline !== undefined) mentorUpdateData.headline = data.headline;
    if (data.bannerPosition !== undefined) mentorUpdateData.bannerPosition = data.bannerPosition;
    if (data.currentCompany !== undefined) mentorUpdateData.company = data.currentCompany;
    if (data.jobTitle !== undefined || data.currentRole !== undefined) {
      mentorUpdateData.currentRole = data.jobTitle || data.currentRole;
    }
    if (data.skills !== undefined && data.skills.length > 0) {
      mentorUpdateData.expertise = data.skills;
    }
    if (data.city !== undefined) mentorUpdateData.city = data.city;
    if (data.state !== undefined) mentorUpdateData.state = data.state;
    if (data.country !== undefined) mentorUpdateData.country = data.country;
    if (data.city || data.state || data.country) {
      mentorUpdateData.location = [user.city, user.state, user.country].filter(Boolean).join(', ');
    }

    if (Object.keys(mentorUpdateData).length > 0) {
      await prisma.mentor.updateMany({
        where: { userId: req.user.id },
        data: mentorUpdateData,
      }).catch(err => console.error('[PROFILE] Sync to Mentor failed:', err.message));
    }

    // Resolve organization branding
    const [companyOrg, universityOrg] = await Promise.all([
      user.currentCompany ? resolveOrganization(user.currentCompany, 'COMPANY') : null,
      user.university ? resolveOrganization(user.university, 'UNIVERSITY') : null,
    ]);

    const [followersCount, followingCount, userLanguages] = await Promise.all([
      prisma.userFollow.count({ where: { followingId: req.user.id } }),
      prisma.userFollow.count({ where: { followerId: req.user.id } }),
      prisma.userLanguage.findMany({
        where: { userId: req.user.id },
        orderBy: { displayOrder: 'asc' },
        select: { id: true, languageCode: true, languageName: true, proficiency: true, displayOrder: true }
      }),
    ]);

    const enrichedUser = {
      ...user,
      followersCount,
      followingCount,
      languages: userLanguages,
      companyBranding: companyOrg,
      universityBranding: universityOrg,
    };

    res.json({ user: enrichedUser });
  } catch (e) {
    console.error('Update failed:', e);
    res.status(500).json({ error: 'Update failed' });
  }
}

async function changePassword(req, res) {
  try {
    const { currentPassword, newPassword } = req.body;
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    const valid = await comparePassword(currentPassword, user.passwordHash);
    if (!valid) return res.status(400).json({ error: 'Current password incorrect' });
    const passwordHash = await hashPassword(newPassword);
    await prisma.user.update({ where: { id: req.user.id }, data: { passwordHash } });
    res.json({ message: 'Password changed' });
  } catch (e) { res.status(500).json({ error: 'Password change failed' }); }
}

async function getBookings(req, res) {
  try {
    const { status, page = 1, limit = 10 } = req.query;
    const where = { userId: req.user.id };
    if (status) where.status = status;
    const [bookings, total] = await Promise.all([
      prisma.booking.findMany({
        where,
        include: {
          mentor: {
            select: {
              id: true,
              displayName: true,
              avatar: true,
              institutionName: true,
              googleCalendarTimezone: true,
            },
          },
          user: {
            select: {
              name: true,
              email: true,
              avatar: true,
            },
          },
        },
        orderBy: { scheduledAt: 'desc' },
        skip: (page - 1) * limit,
        take: parseInt(limit),
      }),
      prisma.booking.count({ where }),
    ]);
    res.json({ bookings, total, page: parseInt(page), totalPages: Math.ceil(total / limit) });
  } catch (e) { res.status(500).json({ error: 'Failed to get bookings' }); }
}

async function getBookingDetail(req, res) {
  try {
    const booking = await prisma.booking.findFirst({
      where: { id: req.params.id, userId: req.user.id },
      // Explicit select: a bare `include: { mentor }` returns every Mentor column,
      // including the encrypted Google OAuth tokens and the private institution email.
      include: {
        mentor: {
          select: {
            id: true,
            displayName: true,
            avatar: true,
            institutionName: true,
            googleCalendarTimezone: true,
          },
        },
        user: { select: { name: true, email: true, avatar: true } },
        review: true,
      },
    });
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    res.json({ booking });
  } catch (e) { res.status(500).json({ error: 'Failed to get booking' }); }
}

async function cancelBooking(req, res) {
  try {
    const booking = await prisma.booking.findFirst({
      where: { id: req.params.id, userId: req.user.id },
      include: {
        mentor: { include: { user: { select: { id: true, email: true } } } },
        user: true,
      },
    });
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    if (booking.status !== 'CONFIRMED' && booking.status !== 'PENDING') {
      return res.status(400).json({ error: 'Cannot cancel this booking' });
    }

    const hoursUntil = (new Date(booking.scheduledAt) - Date.now()) / (1000 * 60 * 60);
    const refundEligible = hoursUntil > 24;

    await prisma.booking.update({
      where: { id: booking.id },
      data: {
        status: 'CANCELLED',
        cancelledBy: req.user.id,
        paymentStatus: refundEligible ? 'REFUNDED' : booking.paymentStatus,
      },
    });

    // Cancel Google Calendar event (non-blocking)
    if (booking.googleEventId) {
      const { cancelMeetingEvent } = require('../services/googleMeet.service');
      cancelMeetingEvent(booking.mentor, booking.googleEventId)
        .catch((err) => console.error('[user.cancelBooking] Calendar cancel error:', err.message));
    }

    res.json({ message: 'Booking cancelled', refunded: refundEligible });
  } catch (e) { res.status(500).json({ error: 'Cancellation failed' }); }
}

async function submitReview(req, res) {
  try {
    const { rating, comment } = req.body;
    const booking = await prisma.booking.findFirst({ where: { id: req.params.id, userId: req.user.id, status: 'COMPLETED' } });
    if (!booking) return res.status(400).json({ error: 'Can only review completed sessions' });

    const existingReview = await prisma.review.findUnique({ where: { bookingId: booking.id } });
    if (existingReview) return res.status(400).json({ error: 'Already reviewed' });

    const review = await prisma.review.create({ data: { bookingId: booking.id, userId: req.user.id, mentorId: booking.mentorId, rating, comment } });

    // Update mentor average rating
    const reviews = await prisma.review.findMany({ where: { mentorId: booking.mentorId, isVisible: true } });
    const avgRating = reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length;
    await prisma.mentor.update({ where: { id: booking.mentorId }, data: { rating: Math.round(avgRating * 10) / 10 } });

    res.json({ review });
  } catch (e) { res.status(500).json({ error: 'Review failed' }); }
}

async function getNotifications(req, res) {
  try {
    const result = await getUserNotifications(req.user.id, req.query);
    res.json(result);
  } catch (e) { res.status(500).json({ error: 'Failed to get notifications' }); }
}

async function markNotificationRead(req, res) {
  try {
    const updated = await markAsRead(req.params.id, req.user.id);
    if (!updated) return res.status(404).json({ error: 'Notification not found' });
    res.json({ message: 'Marked as read', notification: updated });
  }
  catch (e) { res.status(500).json({ error: 'Failed' }); }
}

async function deleteUserNotification(req, res) {
  try {
    const deleted = await deleteNotification(req.params.id, req.user.id);
    if (!deleted) return res.status(404).json({ error: 'Notification not found' });
    res.json({ message: 'Notification deleted' });
  } catch (e) { res.status(500).json({ error: 'Failed to delete notification' }); }
}

async function getNotificationPrefs(req, res) {
  try {
    const preferences = await getPreferences(req.user.id);
    res.json({ preferences });
  } catch (e) { res.status(500).json({ error: 'Failed to load preferences' }); }
}

async function updateNotificationPrefs(req, res) {
  try {
    const allowed = [
      'emailNotifications',
      'pushNotifications',
      'marketingEmails',
      'accountUpdates',
      'messages',
      'mentorUpdates',
      'chatSounds',
    ];
    const data = {};
    for (const key of allowed) {
      if (typeof req.body[key] === 'boolean') data[key] = req.body[key];
    }
    const preferences = await updatePreferences(req.user.id, data);
    res.json({ preferences });
  } catch (e) { res.status(500).json({ error: 'Failed to update preferences' }); }
}

async function registerUserDevice(req, res) {
  try {
    const { pushSubscription, fcmToken, deviceType = 'web' } = req.body;

    // Support both Web Push subscriptions (new) and FCM tokens (legacy)
    if (!pushSubscription && !fcmToken) {
      return res.status(400).json({ error: 'Push subscription or FCM token required' });
    }

    const tokenValue = fcmToken || (typeof pushSubscription === 'string' ? pushSubscription : JSON.stringify(pushSubscription));
    const device = await registerDevice(req.user.id, tokenValue, deviceType);
    res.json({ device });
  } catch (e) { res.status(500).json({ error: 'Failed to register device' }); }
}

async function removeUserDevice(req, res) {
  try {
    const { pushSubscription, fcmToken } = req.body;
    const tokenValue = fcmToken || (typeof pushSubscription === 'string' ? pushSubscription : JSON.stringify(pushSubscription));
    if (!tokenValue) return res.status(400).json({ error: 'Push subscription or FCM token required' });
    await removeDevice(req.user.id, tokenValue);
    res.json({ message: 'Device removed' });
  } catch (e) { res.status(500).json({ error: 'Failed to remove device' }); }
}

async function getUserNotificationAnalytics(req, res) {
  try {
    const analytics = await getNotificationAnalytics(req.user.id);
    res.json({ analytics });
  } catch (e) { res.status(500).json({ error: 'Failed to load analytics' }); }
}

async function markAllNotificationsRead(req, res) {
  try { await markAllReadForUser(req.user.id); res.json({ message: 'All marked as read' }); }
  catch (e) { res.status(500).json({ error: 'Failed' }); }
}

async function checkUsername(req, res) {
  try {
    const { username } = req.params;
    if (!username || username.length < 3) {
      return res.status(400).json({ available: false, error: 'Username must be at least 3 characters' });
    }
    const available = await isUsernameAvailable(username.toLowerCase());
    res.json({ available, username: username.toLowerCase() });
  } catch (e) { res.status(500).json({ error: 'Username check failed' }); }
}

async function updateUsername(req, res) {
  try {
    const { username } = req.body;
    const result = await setUsername(req.user.id, username);
    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }
    res.json({ message: 'Username updated', username: username.toLowerCase() });
  } catch (e) { res.status(500).json({ error: 'Username update failed' }); }
}

async function submitComplaint(req, res) {
  try {
    const { mentorId, description } = req.body;
    if (!mentorId) return res.status(400).json({ error: 'Mentor ID is required' });
    if (!description) return res.status(400).json({ error: 'Description is required' });

    // Validate mentor exists
    const mentor = await prisma.mentor.findUnique({ where: { id: mentorId } });
    if (!mentor) return res.status(404).json({ error: 'Mentor not found' });

    let proofUrl = null;
    if (req.file) {
      try {
        proofUrl = await uploadDocument(req.file, 'complaints');
      } catch (uploadErr) {
        return res.status(400).json({ error: uploadErr.message || 'File upload failed' });
      }
    }

    const complaint = await prisma.complaint.create({
      data: {
        userId: req.user.id,
        mentorId,
        description,
        proofUrl,
      },
    });

    res.status(201).json({ message: 'Complaint submitted successfully', complaint });
  } catch (e) {
    console.error('Failed to submit complaint:', e);
    res.status(500).json({ error: 'Failed to submit complaint' });
  }
}

async function removeAvatar(req, res) {
  try {
    await prisma.user.update({ where: { id: req.user.id }, data: { avatar: null } });
    await prisma.mentor.updateMany({ where: { userId: req.user.id }, data: { avatar: null } });
    res.json({ message: 'Avatar removed successfully' });
  } catch (e) {
    console.error('Failed to remove avatar:', e);
    res.status(500).json({ error: 'Failed to remove avatar' });
  }
}

async function updateBanner(req, res) {
  try {
    let bannerImageUrl = req.body.bannerUrl;
    if (req.file) {
      bannerImageUrl = await uploadImage(req.file, 'banners');
    }
    if (!bannerImageUrl) {
      return res.status(400).json({ error: 'No banner image uploaded' });
    }

    const bannerPosition = req.body.bannerPosition || '50% 50%';

    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: { bannerImageUrl, bannerPosition },
      select: { id: true, bannerImageUrl: true, bannerPosition: true }
    });

    await prisma.mentor.updateMany({
      where: { userId: req.user.id },
      data: { bannerImageUrl, bannerPosition }
    }).catch(() => {});

    res.json({ success: true, bannerImageUrl: updated.bannerImageUrl, bannerPosition: updated.bannerPosition });
  } catch (err) {
    console.error('updateBanner error:', err);
    res.status(500).json({ error: 'Failed to update banner' });
  }
}

async function removeBanner(req, res) {
  try {
    await prisma.user.update({
      where: { id: req.user.id },
      data: { bannerImageUrl: null }
    });
    await prisma.mentor.updateMany({
      where: { userId: req.user.id },
      data: { bannerImageUrl: null }
    }).catch(() => {});

    res.json({ success: true, message: 'Banner removed' });
  } catch (err) {
    console.error('removeBanner error:', err);
    res.status(500).json({ error: 'Failed to remove banner' });
  }
}

async function getPublicProfileCard(req, res) {
  try {
    const { identifier } = req.params;
    if (!identifier) return res.status(400).json({ error: 'Identifier required' });

    // Look up by id or username
    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { id: identifier },
          { username: identifier.toLowerCase() }
        ]
      },
      select: {
        id: true,
        name: true,
        username: true,
        avatar: true,
        headline: true,
        bio: true,
        currentRole: true,
        currentCompany: true,
        jobTitle: true,
        university: true,
        degree: true,
        graduationYear: true,
        skills: true,
        city: true,
        state: true,
        country: true,
        websiteUrl: true,
        socialLinks: true,
        bannerImageUrl: true,
        bannerPosition: true,
        createdAt: true,
        mentor: {
          select: {
            id: true,
            displayName: true,
            institutionType: true,
            institutionName: true,
            rating: true,
            totalSessions: true,
            pricePerSession: true,
            isActive: true,
            approvalStatus: true,
          }
        }
      }
    });

    if (!user) {
      return res.status(404).json({ error: 'Profile not found' });
    }

    const [followersCount, followingCount, languages, isFollowing] = await Promise.all([
      prisma.userFollow.count({ where: { followingId: user.id } }),
      prisma.userFollow.count({ where: { followerId: user.id } }),
      prisma.userLanguage.findMany({
        where: { userId: user.id },
        orderBy: { displayOrder: 'asc' },
        select: { id: true, languageCode: true, languageName: true, proficiency: true, displayOrder: true }
      }),
      req.user ? prisma.userFollow.findUnique({
        where: { followerId_followingId: { followerId: req.user.id, followingId: user.id } }
      }).then(r => Boolean(r)) : Promise.resolve(false)
    ]);

    const compName = user.currentCompany || (user.mentor?.institutionType === 'COMPANY' ? user.mentor.institutionName : null);
    const uniName = user.university || (user.mentor?.institutionType === 'COLLEGE' ? user.mentor.institutionName : null);

    const [companyOrg, universityOrg] = await Promise.all([
      compName ? resolveOrganization(compName, 'COMPANY') : null,
      uniName ? resolveOrganization(uniName, 'UNIVERSITY') : null,
    ]);

    res.json({
      profile: {
        ...user,
        followersCount,
        followingCount,
        isFollowing,
        languages,
        companyBranding: companyOrg,
        universityBranding: universityOrg,
      }
    });
  } catch (err) {
    console.error('getPublicProfileCard error:', err);
    res.status(500).json({ error: 'Failed to fetch public profile' });
  }
}

async function followUser(req, res) {
  try {
    const targetId = req.params.id;
    if (req.user.id === targetId) {
      return res.status(400).json({ error: 'You cannot follow yourself' });
    }

    const targetUser = await prisma.user.findUnique({ where: { id: targetId }, select: { id: true } });
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    await prisma.userFollow.upsert({
      where: { followerId_followingId: { followerId: req.user.id, followingId: targetId } },
      create: { followerId: req.user.id, followingId: targetId },
      update: {},
    });

    const followersCount = await prisma.userFollow.count({ where: { followingId: targetId } });

    res.json({ success: true, isFollowing: true, followersCount });
  } catch (err) {
    console.error('followUser error:', err);
    res.status(500).json({ error: 'Failed to follow user' });
  }
}

async function unfollowUser(req, res) {
  try {
    const targetId = req.params.id;
    await prisma.userFollow.deleteMany({
      where: { followerId: req.user.id, followingId: targetId }
    });

    const followersCount = await prisma.userFollow.count({ where: { followingId: targetId } });

    res.json({ success: true, isFollowing: false, followersCount });
  } catch (err) {
    console.error('unfollowUser error:', err);
    res.status(500).json({ error: 'Failed to unfollow user' });
  }
}

async function getFollowStatus(req, res) {
  try {
    const targetId = req.params.id;
    const [followersCount, followingCount, isFollowing] = await Promise.all([
      prisma.userFollow.count({ where: { followingId: targetId } }),
      prisma.userFollow.count({ where: { followerId: targetId } }),
      req.user ? prisma.userFollow.findUnique({
        where: { followerId_followingId: { followerId: req.user.id, followingId: targetId } }
      }).then(r => Boolean(r)) : Promise.resolve(false)
    ]);

    res.json({ isFollowing, followersCount, followingCount });
  } catch (err) {
    console.error('getFollowStatus error:', err);
    res.status(500).json({ error: 'Failed to get follow status' });
  }
}

async function getUserLanguages(req, res) {
  try {
    const languages = await prisma.userLanguage.findMany({
      where: { userId: req.user.id },
      orderBy: { displayOrder: 'asc' },
    });
    res.json({ languages });
  } catch (err) {
    console.error('getUserLanguages error:', err);
    res.status(500).json({ error: 'Failed to get languages' });
  }
}

async function updateUserLanguages(req, res) {
  try {
    const { languages } = req.body;
    if (!Array.isArray(languages)) {
      return res.status(400).json({ error: 'Languages must be an array' });
    }

    const VALID_PROFICIENCIES = ['Native', 'Fluent', 'Professional', 'Intermediate', 'Basic'];

    // Deduplicate by languageName
    const seen = new Set();
    const cleanList = [];
    for (let i = 0; i < languages.length; i++) {
      const item = languages[i];
      const name = item.languageName || item.name || (typeof item === 'string' ? item : '');
      const trimmed = name.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const proficiency = VALID_PROFICIENCIES.includes(item.proficiency) ? item.proficiency : 'Fluent';
      cleanList.push({
        userId: req.user.id,
        languageName: trimmed,
        languageCode: item.languageCode || null,
        proficiency,
        displayOrder: typeof item.displayOrder === 'number' ? item.displayOrder : i,
      });
    }

    // Atomic replace
    await prisma.$transaction([
      prisma.userLanguage.deleteMany({ where: { userId: req.user.id } }),
      ...cleanList.map(data => prisma.userLanguage.create({ data }))
    ]);

    // Keep mentor languages array synced as well if user has a mentor profile
    const langNames = cleanList.map(l => l.languageName);
    await prisma.mentor.updateMany({
      where: { userId: req.user.id },
      data: { languages: langNames }
    }).catch(() => {});

    const updated = await prisma.userLanguage.findMany({
      where: { userId: req.user.id },
      orderBy: { displayOrder: 'asc' }
    });

    res.json({ success: true, languages: updated });
  } catch (err) {
    console.error('updateUserLanguages error:', err);
    res.status(500).json({ error: 'Failed to update languages' });
  }
}

module.exports = {
  getProfile,
  updateProfile,
  removeAvatar,
  updateBanner,
  removeBanner,
  getPublicProfileCard,
  followUser,
  unfollowUser,
  getFollowStatus,
  getUserLanguages,
  updateUserLanguages,
  changePassword,
  getBookings,
  getBookingDetail,
  cancelBooking,
  submitReview,
  getNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  deleteUserNotification,
  getNotificationPrefs,
  updateNotificationPrefs,
  registerUserDevice,
  removeUserDevice,
  getUserNotificationAnalytics,
  checkUsername,
  updateUsername,
  submitComplaint,
};

