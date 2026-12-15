/**
 * LinkedIn & Ruth AI Mentor Onboarding Controller
 */

const prisma = require('../config/prisma');
const config = require('../config/env');
const linkedinService = require('../services/linkedin.service');
const ruthMentorService = require('../services/ruthMentor.service');
const { generateAccessToken, generateRefreshToken } = require('../utils/jwt');
const { logAuditEvent } = require('../services/auditLog.service');

/**
 * GET /api/auth/linkedin/url or /api/linkedin/auth-url
 * Returns authorization URL for starting OAuth flow.
 */
async function getAuthUrl(req, res) {
  try {
    const userId = req.user?.id || null;
    const returnPath = ['/onboarding', '/become-a-mentor'].includes(req.query.returnPath) ? req.query.returnPath : '/onboarding';
    const redirectUri = null; // Provider callback is configured by the server, never by a request.

    const url = linkedinService.generateAuthUrl({ userId, returnPath, redirectUri });
    res.json({ url });
  } catch (error) {
    console.error('[LinkedIn Controller] getAuthUrl error:', error.message);
    res.status(500).json({ error: error.message || 'Failed to generate LinkedIn authorization URL' });
  }
}

/**
 * GET /api/auth/linkedin/callback or /api/linkedin/callback
 * Handles OAuth callback from LinkedIn.
 */
async function handleOAuthCallback(req, res) {
  const { code, state, error, error_description } = req.query;

  // The OAuth callback can be hosted on the API domain. Always return to the
  // configured web app; callback URI and request headers are not frontend URLs.
  const frontendBase = new URL(config.frontendUrl || 'http://localhost:3000').origin;

  // 1. Handle user cancellation or provider error
  if (error) {
    console.warn(`[LinkedIn OAuth] OAuth cancelled or failed: ${error} - ${error_description}`);
    const isCancelled = error === 'user_cancelled_authorize' || error === 'access_denied';
    const errorParam = isCancelled ? 'cancelled' : 'oauth_error';
    return res.redirect(`${frontendBase}/onboarding?linkedinError=${errorParam}&message=${encodeURIComponent(error_description || 'LinkedIn authorization cancelled')}`);
  }

  // 2. Validate state parameter (CSRF protection)
  if (!state || !code) {
    console.error('[LinkedIn OAuth] Missing code or state parameter in callback');
    return res.redirect(`${frontendBase}/onboarding?linkedinError=invalid_state`);
  }

  const verifiedState = linkedinService.verifyState(state);
  if (!verifiedState) {
    console.error('[LinkedIn OAuth] Invalid or expired state parameter');
    return res.redirect(`${frontendBase}/onboarding?linkedinError=invalid_state`);
  }

  try {
    // 3. Exchange code for access token
    const tokenData = await linkedinService.exchangeCodeForTokens(code, verifiedState.redirectUri);

    // 4. Fetch userinfo from LinkedIn OpenID Connect API
    const rawUserInfo = await linkedinService.fetchLinkedInProfile(tokenData.access_token);
    const normalized = linkedinService.normalizeLinkedInProfile(rawUserInfo);

    if (!normalized || !normalized.linkedinId) {
      throw new Error('Unable to extract valid profile identifier from LinkedIn response');
    }

    // 5. Identify or provision the HelpMeMan User
    const returnPath = ['/onboarding', '/become-a-mentor'].includes(verifiedState.returnPath) ? verifiedState.returnPath : '/onboarding';
    const refuse = (errorCode, message) => {
      const target = new URL(returnPath, frontendBase);
      target.searchParams.set('linkedinError', errorCode);
      target.searchParams.set('message', message);
      return res.redirect(target.toString());
    };

    let userId = verifiedState.userId;
    let targetUser = null;

    if (userId) {
      targetUser = await prisma.user.findUnique({ where: { id: userId } });
    }

    // Signed-out flow: LinkedIn may only sign in the account it was previously
    // linked to. Matching on email alone would hand any existing account
    // (including admins) to whoever controls a LinkedIn profile with that email.
    if (!targetUser) {
      const connection = await prisma.linkedInConnection.findUnique({
        where: { linkedinUserId: normalized.linkedinId },
        include: { user: true },
      });
      if (connection?.user) {
        const linked = connection.user;
        if (linked.status === 'DELETED' || linked.status === 'DISABLED') {
          return refuse('account_unavailable', 'This account is not available. Please contact support.');
        }
        // LinkedIn is a single factor; it must not bypass 2FA or sign in admins.
        if (linked.twoFactorEnabled || linked.role === 'ADMIN' || linked.role === 'SUPER_ADMIN') {
          return refuse('password_login_required', 'Please sign in with your email and password, then continue with LinkedIn.');
        }
        targetUser = linked;
      } else {
        if (!normalized.email) {
          throw new Error('LinkedIn account did not provide an email address.');
        }
        if (!normalized.emailVerified) {
          return refuse('email_unverified', 'Your LinkedIn email address is not verified. Verify it on LinkedIn or continue manually.');
        }
        const existing = await prisma.user.findUnique({ where: { email: normalized.email.toLowerCase() } });
        if (existing) {
          return refuse('account_exists', 'An account with this email already exists. Please sign in first, then connect LinkedIn.');
        }
      }
    }

    // If still no user, create a new User account for this mentor
    if (!targetUser) {
      targetUser = await prisma.user.create({
        data: {
          name: normalized.name || 'Mentor Candidate',
          email: normalized.email.toLowerCase(),
          passwordHash: '',
          role: 'MENTOR',
          onboardingRole: 'MENTOR',
          avatar: normalized.profileImage || null,
          isEmailVerified: true,
        },
      });
      console.log(`[LinkedIn OAuth] Created new user ${targetUser.id} (${targetUser.email}) from LinkedIn`);
    } else {
      // Ensure mentor role is assigned if not admin
      if (targetUser.role !== 'ADMIN' && targetUser.role !== 'SUPER_ADMIN') {
        targetUser = await prisma.user.update({
          where: { id: targetUser.id },
          data: {
            onboardingRole: 'MENTOR',
            role: 'MENTOR',
            avatar: targetUser.avatar || normalized.profileImage || null,
          },
        });
      }
    }

    userId = targetUser.id;
    require('../services/auth.service').invalidateCachedUser(userId);

    // 6. Save encrypted LinkedIn credentials & normalized profile
    try {
      await linkedinService.saveLinkedInData({
        userId,
        tokens: tokenData,
        normalizedProfile: normalized,
      });
    } catch (saveErr) {
      if (saveErr.code === 'LINKEDIN_ACCOUNT_CONFLICT') {
        return res.redirect(`${frontendBase}/onboarding?linkedinError=account_conflict`);
      }
      throw saveErr;
    }

    // 7. Generate HelpMeMan session tokens for frontend authentication
    const accessToken = generateAccessToken({
      userId: targetUser.id,
      email: targetUser.email,
      role: targetUser.role,
    });
    const refreshToken = generateRefreshToken({
      userId: targetUser.id,
    });

    logAuditEvent({
      action: 'LINKEDIN_AUTH_SUCCESS',
      actorId: targetUser.id,
      req,
      metadata: { linkedinId: normalized.linkedinId, email: targetUser.email },
    }).catch(() => {});

    // 8. Set auth cookies and redirect user to frontend onboarding review
    res.cookie('helpmeman.accessToken', accessToken, {
      maxAge: 30 * 24 * 60 * 60 * 1000,
      httpOnly: false,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    });
    res.cookie('helpmeman.role', targetUser.role, {
      maxAge: 30 * 24 * 60 * 60 * 1000,
      httpOnly: false,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    });

    const redirectUrl = new URL(returnPath, frontendBase);
    redirectUrl.searchParams.set('linkedin', 'success');
    redirectUrl.searchParams.set('token', accessToken);
    redirectUrl.searchParams.set('refreshToken', refreshToken);

    return res.redirect(redirectUrl.toString());
  } catch (err) {
    console.error('[LinkedIn OAuth] Callback processing error:', err.message);
    const safeMsg = err.code === 'LINKEDIN_ACCOUNT_CONFLICT'
      ? 'account_conflict'
      : 'import_failed';
    return res.redirect(`${frontendBase}/onboarding?linkedinError=${safeMsg}`);
  }
}

/**
 * GET /api/linkedin/profile
 * Returns the authenticated user's imported LinkedIn profile.
 */
async function getImportedProfile(req, res) {
  try {
    const data = await linkedinService.getImportedProfile(req.user.id);
    if (!data) {
      return res.json({ connected: false, profile: null });
    }
    res.json(data);
  } catch (error) {
    console.error('[LinkedIn Controller] getImportedProfile error:', error.message);
    res.status(500).json({ error: 'Failed to retrieve imported profile' });
  }
}

/**
 * POST /api/ruth/analyze-mentor
 * Analyzes imported profile data using Ruth AI.
 */
async function analyzeWithRuth(req, res) {
  try {
    const userId = req.user.id;
    let profileData = req.body.profileData;

    // If profileData is not provided in body, load from DB
    if (!profileData) {
      const stored = await prisma.linkedInProfile.findUnique({ where: { userId } });
      if (!stored) {
        return res.status(400).json({ error: 'No profile data found to analyze.' });
      }
      profileData = stored;
    }

    const analysis = await ruthMentorService.analyzeMentorProfile(profileData);
    res.json(analysis);
  } catch (error) {
    console.error('[LinkedIn Controller] analyzeWithRuth error:', error.message);
    res.status(500).json({ error: 'Ruth AI analysis failed' });
  }
}

/**
 * POST /api/mentor/profile/publish
 * Publishes user-confirmed mentor profile with Ruth suggestions.
 */
async function publishMentorProfile(req, res) {
  try {
    const userId = req.user.id;
    const {
      displayName,
      headline,
      bio,
      currentRole,
      company,
      location,
      pricePerSession,
      sessionDuration,
      languages,
      expertise,
      mentoringTopics,
      categorySlug,
      availabilities,
      avatar,
      experienceYears,
    } = require('../utils/mentorApplication').validateMentorApplication(req.body);

    if (!displayName || !bio) {
      return res.status(400).json({ error: 'Display name and bio are required.' });
    }

    // Resolve category
    const slug = categorySlug || 'general-mentorship';
    let category = await prisma.category.findUnique({ where: { slug } });
    if (!category) {
      category = await prisma.category.findFirst({ where: { isActive: true } });
      if (!category) {
        category = await prisma.category.create({
          data: {
            name: 'General Mentorship',
            slug: 'general-mentorship',
            description: 'Cross-functional career mentorship',
          },
        });
      }
    }

    const price = typeof pricePerSession === 'number' ? pricePerSession : (parseInt(pricePerSession, 10) || 0);
    const duration = typeof sessionDuration === 'number' ? sessionDuration : (parseInt(sessionDuration, 10) || 30);
    const langs = Array.isArray(languages) && languages.length > 0 ? languages : ['English'];
    const skillsList = Array.isArray(expertise) ? expertise : [];

    // Parse structured location
    let country = 'India';
    let city = location || 'Online';
    if (location && location.includes(',')) {
      const parts = location.split(',').map(s => s.trim());
      city = parts[0];
      country = parts[parts.length - 1];
    }

    const answers = [
      ['Category', slug], ['Avatar', avatar], ['Display name', displayName], ['Headline', headline], ['Bio', bio],
      ['Current role', currentRole], ['Company', company], ['Location', location],
      ['Expertise', skillsList.join(', ')], ['Mentoring topics', (mentoringTopics || []).join(', ')],
      ['Professional experience (years)', experienceYears], ['Languages', langs.join(', ')],
      ['Price per session (INR)', price], ['Session duration (minutes)', duration],
      ['Availability', JSON.stringify(availabilities || [])],
    ].filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([question, value]) => ({ question, questionKey: `linkedin_${question.toLowerCase().replace(/[^a-z]+/g, '_')}`, answer: String(value), skipped: false }));

    // Profile, submission, schedule and role must succeed together. A bad
    // schedule must not leave behind an application marked as completed.
    let mentor;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        mentor = await prisma.$transaction(async tx => {
          const submitted = await tx.mentorOnboarding.findUnique({ where: { userId } });
          if (submitted?.completed && JSON.stringify(submitted.answers) === JSON.stringify(answers)) {
            const existing = await tx.mentor.findUnique({ where: { userId } });
            if (existing) return existing;
          }
          const existingProfile = await tx.mentorProfile.findUnique({ where: { mentorId: userId } });
          const profileData = {
            name: displayName, preferredName: displayName.split(' ')[0], role: currentRole || null,
            company: company || null, location: location || null, skills: skillsList,
            expertiseTags: skillsList.slice(0, 8), bio, summary: bio,
            experienceYears: experienceYears ?? null,
            onboardingStatus: existingProfile?.onboardingStatus === 'COMPLETED_EMAIL_SENT' ? 'COMPLETED_EMAIL_SENT' : 'COMPLETED',
            completedAt: existingProfile?.completedAt || new Date(),
          };
          const mentorData = {
            displayName, headline: headline || null, bio, avatar: avatar || req.user.avatar || null,
            currentRole: currentRole || null, company: company || null, expertise: skillsList,
            institutionName: company || 'Independent', categoryId: category.id,
            pricePerSession: Math.round(price * 100), sessionDuration: duration,
            location: location || null, city, country, languages: langs, experienceYears: experienceYears ?? null,
          };
          const saved = await tx.mentor.upsert({
            where: { userId },
            // Preserve existing admin approval/rejection on retries or profile edits.
            update: mentorData,
            create: { ...mentorData, userId, institutionType: 'COMPANY', institutionEmail: req.user.email, approvalStatus: 'PENDING', isActive: false },
          });
          await tx.mentorProfile.upsert({
            where: { mentorId: userId }, update: profileData, create: { mentorId: userId, ...profileData },
          });
          await tx.mentorOnboarding.upsert({
            where: { userId }, update: { completed: true, answers, currentQuestion: answers.length },
            create: { userId, completed: true, answers, currentQuestion: answers.length },
          });
          if (Array.isArray(availabilities)) {
            await tx.availability.deleteMany({ where: { mentorId: saved.id } });
            if (availabilities.length) await tx.availability.createMany({
              data: availabilities.map(slot => ({ mentorId: saved.id, dayOfWeek: slot.dayOfWeek, startTime: slot.startTime, endTime: slot.endTime, isActive: true })),
            });
          }
          if (!['ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
            await tx.user.update({ where: { id: userId }, data: { role: 'MENTOR', onboardingRole: 'MENTOR' } });
          }
          await tx.mentorMemory.create({
            data: { mentorId: userId, content: answers.map(a => `${a.question}: ${a.answer}`).join('\n'), metadata: { type: 'linkedin_onboarding_published' } },
          });
          return saved;
        }, { isolationLevel: 'Serializable' });
        break;
      } catch (error) {
        if (error.code !== 'P2034' || attempt === 2) throw error;
      }
    }
    require('../services/auth.service').invalidateCachedUser(userId);
    await require('../services/mentorOnboarding.service').checkAndSendConfirmationEmail(userId);

    logAuditEvent({
      action: 'MENTOR_PROFILE_PUBLISHED',
      actorId: userId,
      req,
      metadata: { mentorId: mentor.id, role: currentRole, company },
    }).catch(() => {});

    console.log(`[Mentor Onboarding] Mentor profile successfully published for user ${userId}`);
    res.json({
      success: true,
      mentor: {
        id: mentor.id,
        approvalStatus: mentor.approvalStatus,
        isActive: mentor.isActive,
        onboardingCompleted: true,
      },
    });
  } catch (error) {
    console.error('[LinkedIn Controller] publishMentorProfile error:', error.message);
    res.status(error.statusCode || 500).json({ error: error.message || 'Failed to submit mentor profile' });
  }
}

/**
 * POST /api/linkedin/disconnect
 * Disconnects LinkedIn and removes sensitive tokens.
 */
async function disconnect(req, res) {
  try {
    const result = await linkedinService.disconnectLinkedIn(req.user.id);
    res.json(result);
  } catch (error) {
    console.error('[LinkedIn Controller] disconnect error:', error.message);
    res.status(500).json({ error: 'Failed to disconnect LinkedIn account' });
  }
}

module.exports = {
  getAuthUrl,
  handleOAuthCallback,
  getImportedProfile,
  analyzeWithRuth,
  publishMentorProfile,
  disconnect,
};
