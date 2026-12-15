const supabase = require('../config/supabase');
const userService = require('./user.service');

// ─── In-memory token cache to avoid repeated Supabase network round-trips ───
// Verified token data is cached for up to 30 seconds. This means a returning
// user's session verification costs one Supabase call every 30s max instead
// of on every single request.
const tokenCache = new Map();
const TOKEN_CACHE_TTL_MS = 30_000; // 30 seconds

function getCachedUser(token) {
  const entry = tokenCache.get(token);
  if (!entry) return null;
  if (Date.now() - entry.ts > TOKEN_CACHE_TTL_MS) {
    tokenCache.delete(token);
    return null;
  }
  return entry.user;
}

function setCachedUser(token, user) {
  // Prevent unbounded memory growth — max 500 cached tokens
  if (tokenCache.size >= 500) {
    const oldest = tokenCache.keys().next().value;
    tokenCache.delete(oldest);
  }
  tokenCache.set(token, { user, ts: Date.now() });
}

function invalidateCachedUser(userId) {
  for (const [token, entry] of tokenCache.entries()) {
    if (entry.user?.id === userId) tokenCache.delete(token);
  }
}

/**
 * Verifies a Supabase Auth access token and returns the synced application user.
 *
 * Strategy:
 * 1. Check in-memory cache — if the same token was verified within the last 30s,
 *    return the cached user immediately (zero network cost).
 * 2. If not cached, call supabase.auth.getUser() to validate remotely.
 * 3. Sync / create the local DB record via findOrCreateUser (with needsUpdate guard).
 * 4. Cache the result before returning.
 *
 * @param {string} token - The Bearer access token sent by the client
 * @returns {Promise<object>} The synced application user record
 */
// Track concurrent authentication promises to deduplicate them
const activePromises = new Map();

/**
 * Verifies a Supabase Auth access token and returns the synced application user.
 *
 * Strategy:
 * 1. Check in-memory cache — if the same token was verified within the last 30s,
 *    return the cached user immediately (zero network cost).
 * 2. Deduplicate concurrent requests verifying the same token concurrently.
 * 3. Call supabase.auth.getUser() to validate remotely.
 * 4. Sync / create the local DB record via findOrCreateUser.
 * 5. Cache the result before returning.
 *
 * @param {string} token - The Bearer access token sent by the client
 * @returns {Promise<object>} The synced application user record
 */
async function verifySession(token) {
  if (!token) {
    throw new Error('Access token is required');
  }

  // ── 1. Local dev bypass for seeded demo accounts ──────────────────────────
  if (process.env.NODE_ENV === 'development' && token.startsWith('demo_')) {
    console.warn('[AUTH] [verifySession] ⚠️ Demo bypass active (dev only):', token);
    const prisma = require('../config/prisma');
    const email = token === 'demo_super_admin_token' ? 'official.diljha@gmail.com' :
                  token === 'demo_admin_token'       ? 'admin@helpmeman.com'        :
                  token === 'demo_mentor_token'      ? 'mentor@helpmeman.com'       :
                  token === 'demo_student_token'     ? 'student@helpmeman.com'      :
                  'student@helpmeman.com';
    const localUser = await prisma.user.findFirst({ where: { email } });
    if (localUser) return localUser;
  }

  // ── 1.5. Custom JWT Verification (for app-issued JWT access tokens) ────────
  let decoded = null;
  try {
    const jwt = require('jsonwebtoken');
    const config = require('../config/env');
    decoded = jwt.verify(token, config.jwtSecret);
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      throw new Error('jwt expired');
    }
    // Token is not a custom app JWT, proceed to Supabase verification...
  }
  // The 2FA tempToken is signed with the same secret. It must only be usable
  // at /2fa/verify and the passkey endpoints, never as a session.
  if (decoded?.is2FAPending) {
    throw new Error('Two-factor verification required');
  }
  try {
    if (decoded && (decoded.userId || decoded.id)) {
      const targetId = decoded.userId || decoded.id;
      const prisma = require('../config/prisma');
      const localUser = await prisma.user.findUnique({ where: { id: targetId } });
      if (localUser) {
        setCachedUser(token, localUser);
        return localUser;
      }
    }
  } catch {
    // Lookup failed; fall through to Supabase verification as before.
  }

  // ── 2. Cache hit — skip Supabase network call entirely ────────────────────
  const cached = getCachedUser(token);
  if (cached) {
    console.log('[AUTH] [verifySession] Cache hit for token. Skipping Supabase request.');
    return cached;
  }

  // ── 3. Promise Coalescing — deduplicate concurrent getUser requests ───────
  if (activePromises.has(token)) {
    console.log('[AUTH] [verifySession] Duplicate verification request in flight. Coalescing.');
    return activePromises.get(token);
  }

  const promise = (async () => {
    try {
      // Re-check cache inside promise in case it hit while queueing
      const innerCached = getCachedUser(token);
      if (innerCached) return innerCached;

      const t0 = Date.now();
      const supabaseConfig = require('../config/env').supabase;
      console.log(`[AUTH] [verifySession] Invoking supabase.auth.getUser. URL: ${supabaseConfig?.url}`);
      
      const { data: { user }, error } = await supabase.auth.getUser(token);
      const elapsed = Date.now() - t0;
      console.log(`[AUTH] [verifySession] supabase.auth.getUser call completed in ${elapsed}ms`);

      if (error) {
        console.error('[AUTH] [verifySession] Supabase returned error:', {
          message: error.message,
          status: error.status,
          name: error.name
        });
        throw new Error(error.message || 'Invalid or expired session');
      }

      if (!user) {
        console.error('[AUTH] [verifySession] Supabase did not return an error but returned null user.');
        throw new Error('Invalid or expired session: user object is null');
      }

      console.log(`[AUTH] [verifySession] Supabase token successfully verified. Email: ${user.email}, Supabase ID: ${user.id}`);

      console.log('[AUTH] [verifySession] Syncing/Creating local database profile...');
      const localUser = await userService.findOrCreateUser(user);
      console.log(`[AUTH] [verifySession] Database sync completed successfully. Local User ID: ${localUser.id}`);

      setCachedUser(token, localUser);
      return localUser;
    } catch (err) {
      console.error('[AUTH] [verifySession] Error during session verification:', err.message);
      throw err;
    } finally {
      activePromises.delete(token);
    }
  })();

  activePromises.set(token, promise);
  return promise;
}

/**
 * Find a Supabase user by email across all pages.
 * Handles pagination properly so users beyond the first 50 are found.
 *
 * @param {string} email
 * @param {object} [client] - Optional custom Supabase client (defaults to config supabase)
 * @returns {Promise<object|null>} The Supabase Auth user record or null
 */
async function findSupabaseUserByEmail(email, client = supabase) {
  if (!email) return null;
  const targetEmail = email.toLowerCase().trim();
  let page = 1;
  const perPage = 1000;
  while (true) {
    const { data, error } = await client.auth.admin.listUsers({ page, perPage });
    if (error) {
      console.warn('[AUTH_SERVICE] listUsers error:', error.message);
      break;
    }
    if (!data?.users || data.users.length === 0) break;
    const found = data.users.find((u) => u.email?.toLowerCase() === targetEmail);
    if (found) return found;
    if (data.users.length < perPage) break;
    page++;
  }
  return null;
}

module.exports = { verifySession, invalidateCachedUser, findSupabaseUserByEmail };

