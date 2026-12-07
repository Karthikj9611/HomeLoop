require('dotenv').config();

const express    = require('express');
const compression = require('compression');
const helmet     = require('helmet');
const mongoose   = require('mongoose');
const cors       = require('cors');
const path       = require('path');
const fs         = require('fs');
const crypto     = require('crypto');
const rateLimit  = require('express-rate-limit');
const bcrypt     = require('bcryptjs');
const multer     = require('multer');
const sharp      = require('sharp');
const { sendEmailWithBrevo, otpEmailTemplate, passwordResetOtpEmailTemplate } = require('./mail');
const dns = require('dns').promises;

// ── Email checks used by signup ──
// 1) Strict format  2) the domain actually exists and can receive mail (MX, or A/AAAA as the
// RFC 5321 fallback). This proves the DOMAIN is real, not that the mailbox exists — only the
// email OTP (/api/user/signup/send-otp → verify-otp) proves that. DNS hiccups fail OPEN
// (never block a real user because DNS timed out); only "no such domain / no mail records" is rejected.
const EMAIL_FORMAT_RE = /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}$/;
const _mxCache = new Map(); // domain -> { ok, at }
const MX_CACHE_MS = 60 * 60 * 1000;
function _dnsWithTimeout(p, ms = 3000) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('dns timeout'), { code: 'ETIMEOUT' })), ms))]);
}
async function emailDomainCanReceiveMail(email) {
  const domain = String(email).split('@')[1].toLowerCase();
  const hit = _mxCache.get(domain);
  if (hit && Date.now() - hit.at < MX_CACHE_MS) return hit.ok;
  const noRecord = (e) => e && (e.code === 'ENOTFOUND' || e.code === 'ENODATA');
  let ok;
  try {
    const mx = await _dnsWithTimeout(dns.resolveMx(domain));
    ok = mx.length > 0 && !(mx.length === 1 && !mx[0].exchange); // "null MX" = domain accepts no mail
  } catch (e) {
    if (noRecord(e)) {
      try {
        const [a, aaaa] = await Promise.allSettled([_dnsWithTimeout(dns.resolve4(domain)), _dnsWithTimeout(dns.resolve6(domain))]);
        const found = (r) => r.status === 'fulfilled' && r.value.length > 0;
        const failedHard = [a, aaaa].some(r => r.status === 'rejected' && !noRecord(r.reason));
        ok = found(a) || found(aaaa) || failedHard;
      } catch (_) { ok = true; }
    } else {
      return true; // timeout / SERVFAIL / resolver down → don't block, don't cache
    }
  }
  _mxCache.set(domain, { ok, at: Date.now() });
  return ok;
}

// ── Env checks ──
if (!process.env.MONGODB_URI)   throw new Error('MONGODB_URI env var is required');
if (!process.env.ALLOWED_ORIGIN) {
  if (process.env.NODE_ENV === 'production') throw new Error('ALLOWED_ORIGIN env var is required in production');
  console.warn('⚠️  ALLOWED_ORIGIN not set — allowing localhost origins only (development only)');
}

if (!process.env.BREVO_API_KEY) {
  console.warn('⚠️  BREVO_API_KEY not set — signup OTP emails will fail to send');
}

const app = express();
app.set('trust proxy', 1); // we're behind Render's proxy; needed for express-rate-limit to key off the real client IP
// contentSecurityPolicy left off for now — index.html/admin.html use inline
// <script> blocks throughout, so a default CSP would break them; enabling it
// properly needs a nonce- or hash-based rework of those pages first.
app.use(compression()); // gzip every response — index.html and JSON API payloads were going out uncompressed
app.use(helmet({ contentSecurityPolicy: false }));
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN || 'https://homeloop.in,https://www.homeloop.in')
  .split(',').map(s => s.trim());
// When ALLOWED_ORIGIN isn't set, ALSO allow localhost / 127.0.0.1 origins (any
// port) so local development works — previously the fallback was only the
// production domains, so on localhost every POST (incl. admin login) was
// rejected with a 500. Only localhost is opened up, never arbitrary websites,
// so this stays safe even if the app is deployed without ALLOWED_ORIGIN and
// without NODE_ENV=production. When ALLOWED_ORIGIN IS set, it is the only list.
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;
const ALLOW_LOCALHOST_DEV = !process.env.ALLOWED_ORIGIN;
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    if (ALLOW_LOCALHOST_DEV && LOCALHOST_ORIGIN_RE.test(origin)) return cb(null, true);
    cb(new Error('Not allowed by CORS'));
  },
  credentials: true,
}));
app.use(express.json({
  limit: '10mb', // 10mb to allow base64 images
}));
app.use(express.static('public', {
  maxAge: '7d', etag: true,
  // HTML pages must always be revalidated, otherwise browsers keep showing an old index.html / admin.html for up to 7 days after a deploy.
  setHeaders: (res, filePath) => { if (/\.html?$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache'); },
}));

// Admin-notification creator (raises the bell icon in admin.html for events
// like a new signup or a new listing). Real implementation lives in admin.js
// and is wired in once that module is required near the bottom of this file
// — declared here as a no-op `let` so routes defined earlier in the file can
// still reference it by closure; by the time any request actually reaches
// them (after app.listen), require('./admin') below has already reassigned
// it to the real function.
let notifyAdmin = async () => {};

 // 4 hours

// ── User Schema ──
const RemarkEntrySchema = new mongoose.Schema({
  remark: { type: String, required: true, trim: true, maxlength: 200 },
  date:   { type: Date, default: Date.now },
}, { _id: false });

const UserSchema = new mongoose.Schema({
  name:      { type: String, trim: true }, // derived as `${firstName} ${lastName}`.trim(), kept for backward compat with existing UI code
  firstName: { type: String, trim: true },
  lastName:  { type: String, trim: true },
  email:     { type: String, trim: true, lowercase: true, sparse: true, unique: true },
  mobile:    { type: String, trim: true, sparse: true, unique: true },
  password:  { type: String, default: '' }, // bcrypt hash — required at signup and login. Accounts created while login was passwordless have '' and must set one via Forgot password.
  // URL of the user's avatar, e.g. '/uploads/<ImageAsset id>' — set at signup
  // (or later via PUT /api/user/me) using the same image pipeline as listing
  // photos. Empty string means "no photo", and the UI falls back to initials.
  profilePhoto: { type: String, trim: true, default: '' },
  // Agent accounts only: service area shown as "Agent Area" when they list a property (Agent Phone = their mobile).
  agentArea: { type: String, trim: true, default: '', maxlength: 120 },
  // Which of the two signup paths the person picked — drives what admin sees
  // and can later drive customer- vs owner-specific UI. Defaults to
  // 'customer' for any pre-existing accounts created before this field existed.
  accountType: { type: String, enum: ['customer', 'owner', 'pg', 'broker', 'agent', 'builder'], default: 'customer' },
  // Manual admin approval gate. Every account starts false on signup; an
  // admin flips it true from the Customers grid (see PATCH /api/users/:id/verify
  // in admin.js). requireVerified (below) blocks all user "submit" routes
  // (new listings, visits, bookings, honest reviews, payment requests/proof)
  // until this is true — login/profile/browsing still work either way.
  isVerified:  { type: Boolean, default: false },
  verifiedAt:  { type: Date, default: null },
  // Admin "Public call" switch (Customers grid). One flag, meaning depends on accountType:
  //  • 'owner'    → every listing THIS owner posted shows its owner number(s) + Navigate link to
  //                 everyone in GET /api/properties (same as turning on each listing's own toggles).
  //  • 'broker'   → same as 'owner': every listing THIS broker posted shows its number(s) to everyone.
  //  • 'customer' → THIS tenant, while logged in, sees owner number(s) + Navigate on EVERY listing.
  //  • 'agent'    → THIS agent, while logged in, sees owner number(s) + Navigate on EVERY listing (no subscription needed).
  publicCall:  { type: Boolean, default: false, index: true },
  // Admin-set subscription date & time for this customer (Customers grid's
  // "Subscription" button). null until an admin sets one — purely a record
  // an admin captures/updates manually; nothing reads or enforces it
  // automatically elsewhere yet.
  subscriptionAt: { type: Date, default: null },
  // Subscription period (From – To) captured by the same button. subscriptionAt
  // is kept in sync with subscriptionFrom for backward compatibility.
  subscriptionFrom: { type: Date, default: null },
  subscriptionTo:   { type: Date, default: null },
  // true once the expiry sweep (admin.js) has switched this user's Public call off and
  // (no logout) for the current subscriptionTo. Reset to false whenever an admin saves
  // a new subscription period, so each period expires exactly once.
  subscriptionExpiryHandled: { type: Boolean, default: false },
  // true once Public call was switched ON automatically at this period's subscriptionFrom (admin.js start sweep).
  // Reset to false whenever an admin saves a new period, so each period switches on exactly once — and an
  // admin who turns Public call OFF by hand during the plan is not overridden again.
  subscriptionStartHandled: { type: Boolean, default: false },
  // BHK type this tenant subscribed for (e.g. '1 BHK'). '' = no restriction (all listings).
  // While the tenant's Public call is ON and this is set, GET /api/properties returns ONLY
  // listings whose property.bhk equals this value (see the viewer lookup in that route).
  subscriptionBhk: { type: String, trim: true, default: '' },
  // ALL subscription plans saved for this user (an admin can add more than one — e.g. a renewal
  // queued behind the running plan). The subscriptionFrom / subscriptionTo / subscriptionBhk /
  // *Handled fields above always mirror the CURRENT plan (running, else next upcoming, else the
  // latest ended) — admin.js keeps them in sync, so every other part of the app works unchanged.
  subscriptions: {
    type: [{
      from: { type: Date, required: true }, to: { type: Date, required: true },
      bhk: { type: String, trim: true, default: '' },          // legacy single BHK (kept in sync = first of bhks)
      bhks: { type: [String], default: [] },                   // multi-select BHK types ([] = all)
      areas: { type: [String], default: [] },                  // optional: only these areas ([] = all)
      bike: { type: Boolean, default: false },                 // legacy flag (= bikeCounts non-empty)
      car: { type: Boolean, default: false },                  // legacy flag (= carCounts non-empty)
      bikeCounts: { type: [String], default: [] },             // optional: allowed bike-parking counts ('0'..'4'); [] = no filter
      carCounts: { type: [String], default: [] },              // optional: allowed car-parking counts ('0'..'4'); [] = no filter
      budgetMin: { type: Number, default: null },              // optional: monthly rent range (price.rent)
      budgetMax: { type: Number, default: null },
      propertyIds: { type: [String], default: [] },            // optional: direct access to these listings (Property.propertyId, e.g. QWR001), in addition to the filters above
    }],
    default: [],
  },
  // Mirror of the CURRENT plan's filters — { bhks, areas, bikeCounts, carCounts, budgetMin, budgetMax, propertyIds } (see GET /api/properties).
  subscriptionFilter: { type: mongoose.Schema.Types.Mixed, default: null },
  // Admin "Block" (Customers grid): blocked accounts are logged out everywhere and refused at login.
  isBlocked: { type: Boolean, default: false, index: true },
  blockedAt: { type: Date, default: null },
  remarks:   { type: [RemarkEntrySchema], default: [] },
  // Admin-selected reason (Customers grid dropdown). '' = none chosen.
  reason:    { type: String, trim: true, maxlength: 100, default: '' },
  // Human-readable unique id, same pattern as Property.propertyId (e.g. USER-000001).
  // This is a *display* identifier, distinct from the Mongo _id. Session docs
  // (UserSession) store this alongside the ObjectId reference — see below.
  userId:    { type: String, unique: true, sparse: true, index: true },
  createdAt: { type: Date, default: Date.now }
});
const User = mongoose.model('User', UserSchema);

// ────────────────────────────────────────────────────────────────────────────
// ── SIGNUP EMAIL OTP ──
// One doc per email, overwritten on every resend. The OTP itself is bcrypt-hashed
// (same pattern as passwords) so a DB read alone doesn't leak a usable code.
// `verified` flips true once the correct OTP is submitted; /api/user/signup checks
// this flag before creating the account. expiresAt carries a Mongo TTL index so
// stale/unverified docs (and used ones, past their window) clean themselves up —
// no cron job needed.
// ────────────────────────────────────────────────────────────────────────────
const OTP_TTL_MS          = 5  * 60 * 1000; // matches "Valid for 5 minutes" in the email template
const OTP_RESEND_COOLDOWN_MS = 30 * 1000;   // minimum gap between sends for the same email
const OTP_MAX_ATTEMPTS     = 5;             // wrong-code guesses allowed before the code is dead

const EmailOtpSchema = new mongoose.Schema({
  email:      { type: String, required: true, lowercase: true, trim: true, unique: true, index: true },
  otpHash:    { type: String, required: true },
  attempts:   { type: Number, default: 0 },
  verified:   { type: Boolean, default: false },
  lastSentAt: { type: Date, default: Date.now },
  expiresAt:  { type: Date, required: true, index: { expires: 0 } }, // TTL: Mongo auto-deletes once this passes
});
const EmailOtp = mongoose.model('EmailOtp', EmailOtpSchema);

// ────────────────────────────────────────────────────────────────────────────
// ── PASSWORD RESET ──
// Same bcrypt-hashed-OTP pattern as signup (EmailOtp), but for an EXISTING
// account. Step 2 also mints a random resetToken (separately hashed) so step 3
// can't be reached by anyone who merely knows the email — the token is proof
// the OTP step actually passed, held only by whoever received the email.
// Kept as its own collection rather than reusing EmailOtp, since that one is
// tied to the "email must NOT already have an account" signup invariant.
// ────────────────────────────────────────────────────────────────────────────
const RESET_OTP_TTL_MS         = 5  * 60 * 1000; // same 5-minute window as signup
const RESET_TOKEN_TTL_MS       = 10 * 60 * 1000; // slightly longer — covers "pick a new password" time
const RESET_RESEND_COOLDOWN_MS = 30 * 1000;
const RESET_MAX_ATTEMPTS       = 5;

const PasswordResetSchema = new mongoose.Schema({
  email:          { type: String, required: true, lowercase: true, trim: true, unique: true, index: true },
  otpHash:        { type: String, required: true },
  attempts:       { type: Number, default: 0 },
  verified:       { type: Boolean, default: false },
  resetTokenHash: { type: String, default: null }, // set once verify-otp succeeds
  lastSentAt:     { type: Date, default: Date.now },
  expiresAt:      { type: Date, required: true, index: { expires: 0 } }, // TTL: re-set to a longer window once verified
});
const PasswordReset = mongoose.model('PasswordReset', PasswordResetSchema);

// Rate limiter for password-reset endpoints — same shape as otpLimiter, since
// a real email goes out on every hit here too.
const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 8,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many requests. Please try again later.' }
});

// Rate limiter for the OTP endpoints specifically — tighter than the general
// auth limiter since each hit sends a real email (Brevo has its own quota/cost).
const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 8,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many OTP requests. Please try again later.' }
});

// Rate limiter for user auth
const userAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many attempts. Please try again later.' }
});

// Rate limiter for profile updates — same cadence as userAuthLimiter but a
// separate bucket, so editing your profile doesn't eat into your login/signup
// attempt quota (or vice versa).
const profileUpdateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many profile updates. Please try again later.' }
});

// ────────────────────────────────────────────────────────────────────────────
// ── USER SESSIONS ──
// Same pattern as admin sessions above, also Mongo-backed: a random token
// handed back on login/signup, sent on later requests as 'x-user-key',
// matched here. Survives restarts and cold starts.
// ────────────────────────────────────────────────────────────────────────────
// Rolling ("sliding") session: every time the logged-in user uses the site the
// expiry is pushed out again, so someone who keeps visiting and never logs out
// stays logged in. They are only signed out by logging out, by a password reset
// / admin "Force logout", or after this many days of NOT visiting at all.
const USER_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days of inactivity
const USER_SESSION_RENEW_AFTER_MS = 24 * 60 * 60 * 1000; // renew at most once a day (keeps DB writes low)

const UserSessionSchema = new mongoose.Schema({
  key:            { type: String, required: true, unique: true, index: true },
  userObjectId:   { type: mongoose.Schema.Types.ObjectId, required: true, index: true }, // Mongo _id — used internally for querying other collections
  userId:         { type: String, default: null, index: true }, // human-readable User.userId (e.g. USER-000001), stored for readability/lookups in the DB
  expiresAt:      { type: Date, required: true, expires: 0 }, // TTL index: Mongo auto-deletes once expiresAt passes
});
const UserSession = mongoose.model('UserSession', UserSessionSchema);

// Takes the full user document so the session can carry both the Mongo _id
// (used internally to query Property/VisitRequest/etc, all of which reference
// users by ObjectId) and the human-readable userId (for admins browsing the
// usersessions collection directly).
async function issueUserSession(user) {
  const key = crypto.randomBytes(32).toString('hex');
  await UserSession.create({
    key,
    userObjectId: user._id,
    userId:       user.userId || null,
    expiresAt:    new Date(Date.now() + USER_SESSION_TTL_MS),
  });
  return key;
}

// True if this user already has a live (unexpired) session on some device —
// used to block a second concurrent login rather than silently evicting the
// first one. Signup never needs this (a brand-new account can't have a prior
// session); only /api/user/login checks it.
async function hasActiveUserSession(userObjectId) {
  const existing = await UserSession.findOne({ userObjectId, expiresAt: { $gt: new Date() } }).lean();
  return !!existing;
}

// Pushes a session's expiry out to a full TTL from now (sliding session).
// Fire-and-forget and throttled to once per RENEW_AFTER window.
function renewUserSession(session) {
  try {
    if (!session) return;
    const left = new Date(session.expiresAt).getTime() - Date.now();
    if (left > USER_SESSION_TTL_MS - USER_SESSION_RENEW_AFTER_MS) return; // renewed recently
    UserSession.updateOne({ _id: session._id }, { expiresAt: new Date(Date.now() + USER_SESSION_TTL_MS) })
      .catch(err => console.error('renewUserSession error:', err.message));
  } catch (e) { /* never break a request over this */ }
}

async function getUserIdFromSession(key) {
  if (!key) return null;
  const session = await UserSession.findOne({ key, expiresAt: { $gt: new Date() } }).lean();
  if (session) renewUserSession(session);
  return session ? String(session.userObjectId) : null;
}

// Same lookup as getUserIdFromSession, but returns both the Mongo _id and the
// human-readable User.userId (e.g. USER-000001) in one query — the session
// doc already stores both (see issueUserSession above), so no extra User
// lookup is needed. Used wherever a created doc should be stamped with both.
async function getSessionUserIds(key) {
  if (!key) return { userId: null, userReadableId: null };
  const session = await UserSession.findOne({ key, expiresAt: { $gt: new Date() } }).lean();
  if (!session) return { userId: null, userReadableId: null };
  renewUserSession(session);
  return { userId: String(session.userObjectId), userReadableId: session.userId || null };
}

// Middleware to protect routes that require a logged-in user.
// Attaches req.userId (ObjectId string) and req.userReadableId (e.g. USER-000001) when the session is valid.
async function requireUser(req, res, next) {
  try {
    const key = (req.headers['x-user-key'] || '').toString();
    const { userId, userReadableId } = await getSessionUserIds(key);
    if (!userId) return res.status(401).json({ message: 'Please log in to continue' });
    req.userId = userId;
    req.userReadableId = userReadableId;
    next();
  } catch (err) {
    console.error('requireUser error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
}

// "Listed by" is locked to the account type (decided here, never by the client):
// owner → Owner, broker → Broker, agent → Agent, builder → Builder.
const ACCT_OWNER_SIDE = ['owner', 'pg', 'broker', 'agent', 'builder']; // account types that can list properties (agent is assigned by admin; builder can sign up)
const LISTED_BY_FOR_ACCOUNT = { owner: 'Owner', pg: 'Owner', broker: 'Broker', agent: 'Agent', builder: 'Builder' };
async function requiredListedBy(userId) {
  const u = await User.findById(userId).select('accountType').lean();
  return (u && LISTED_BY_FOR_ACCOUNT[u.accountType]) || null;
}

// Runs after requireUser. Blocks tenants (accountType 'customer') from
// creating listings — only 'owner' accounts may list a property.
async function requireOwner(req, res, next) {
  try {
    const user = await User.findById(req.userId).select('accountType').lean();
    if (!user || !LISTED_BY_FOR_ACCOUNT[user.accountType]) {
      return res.status(403).json({ message: 'Only property owner, broker, agent or builder accounts can list a property.' });
    }
    next();
  } catch (err) {
    console.error('requireOwner error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
}

// Runs after requireUser. Blocks every "submit" route (new listing, visit
// request, booking, honest review, payment request/proof) until an admin has
// manually verified the account (User.isVerified, flipped via
// PATCH /api/users/:id/verify in admin.js). Browsing, login, and profile
// routes are NOT behind this — only content the user is submitting into the
// system.
async function requireVerified(req, res, next) {
  try {
    const user = await User.findById(req.userId).select('isVerified').lean();
    if (!user || !user.isVerified) {
      return res.status(403).json({
        code: 'NOT_VERIFIED',
        error: 'Your account is pending admin verification. Please wait for confirmation before posting anything.',
        message: 'Your account is pending admin verification. Please wait for confirmation before posting anything.',
      });
    }
    next();
  } catch (err) {
    console.error('requireVerified error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
}

// Same as requireVerified, but OWNER and AGENT accounts are exempt for normal
// (Rent / Lease / Sale / Short Stay) listings: they can post straight away
// without waiting for an admin to verify the account. (The listing itself still
// starts with verified:false, so admin approval of the property before it goes
// public is unchanged.) Exceptions that ALWAYS need an admin-verified account
// (User.isVerified):
//   • broker and builder accounts (any listing)
//   • PG & Coliving listings (basic.status === 'PG') from any non-agent account
// Agents are HomeLoop staff and stay exempt. This is the real gate — the
// frontend check is only for convenience.
const SELF_LISTING_ACCOUNT_TYPES = ['owner', 'agent'];
async function requireVerifiedUnlessOwnerAgent(req, res, next) {
  try {
    const user = await User.findById(req.userId).select('isVerified accountType').lean();
    const isPgListing = ((req.body && req.body.basic && req.body.basic.status) || '') === 'PG';
    const selfListingAllowed = SELF_LISTING_ACCOUNT_TYPES.includes(user && user.accountType)
      && (!isPgListing || user.accountType === 'agent'); // PG & Coliving needs verification, except for agents
    if (user && (user.isVerified || selfListingAllowed)) return next();
    return res.status(403).json({
      code: 'NOT_VERIFIED',
      error: 'Your account is pending admin verification. Please wait for confirmation before posting anything.',
      message: 'Your account is pending admin verification. Please wait for confirmation before posting anything.',
    });
  } catch (err) {
    console.error('requireVerifiedUnlessOwnerAgent error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
}

// Runs after requireUser. Only AGENT accounts (HomeLoop employees) may change an existing
// listing. Owners / brokers / builders must contact support, who edit it for them.
async function requireAgent(req, res, next) {
  try {
    const user = await User.findById(req.userId).select('accountType').lean();
    if (user && user.accountType === 'agent') return next();
    return res.status(403).json({ message: 'Changes can only be made by our team. Please contact support.' });
  } catch (err) {
    console.error('requireAgent error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
}

// Like requireUser, but never blocks the request — just attaches req.userId
// (and req.userReadableId) if a valid session key was sent (null otherwise).
// Used on routes that must still work for guests, e.g. submitting a listing
// while logged out.
async function attachUserIfPresent(req, res, next) {
  try {
    const key = (req.headers['x-user-key'] || '').toString();
    const { userId, userReadableId } = await getSessionUserIds(key);
    req.userId = userId;
    req.userReadableId = userReadableId;
    next();
  } catch (err) {
    console.error('attachUserIfPresent error:', err);
    req.userId = null;
    req.userReadableId = null;
    next();
  }
}

// Strips everything but digits, then drops a leading '91' country code when
// the result is longer than the standard 10-digit Indian mobile number —
// so "9876543210", "+91 98765 43210", and "091-98765-43210" are all treated
// as the same number for uniqueness checks and lookups.
function normalizeMobile(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.length > 10 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length > 10 && digits.startsWith('91')) digits = digits.slice(digits.length - 10);
  return digits;
}

// ── Signup: Step 1 — send email OTP ──
// Called when the person fills in their email on the signup form, before the
// account is actually created. Generates a 6-digit code, bcrypt-hashes it into
// EmailOtp (upsert — a resend just overwrites the previous code), and emails it
// via Brevo. Doesn't require the account to exist yet (it doesn't, at this point).
app.post('/api/user/signup/send-otp', otpLimiter, async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email || !String(email).trim()) return res.status(400).json({ message: 'Email is required' });
    const cleanEmail = String(email).toLowerCase().trim();
    if (!EMAIL_FORMAT_RE.test(cleanEmail)) return res.status(400).json({ message: 'Please enter a valid email address' });
    if (!(await emailDomainCanReceiveMail(cleanEmail))) return res.status(400).json({ message: 'Email domain not found. Please check your email address.' });

    const existingUser = await User.findOne({ email: cleanEmail });
    if (existingUser) return res.status(409).json({ message: 'Account already exists for this email. Please log in.' });

    // Cheap resend-spam guard on top of the IP-based otpLimiter above — stops
    // someone from hammering "resend" for one target email from many IPs.
    const existingOtp = await EmailOtp.findOne({ email: cleanEmail }).lean();
    if (existingOtp && (Date.now() - new Date(existingOtp.lastSentAt).getTime()) < OTP_RESEND_COOLDOWN_MS) {
      return res.status(429).json({ message: 'Please wait a few seconds before requesting another code.' });
    }

    const otp = String(crypto.randomInt(100000, 1000000)); // 6-digit, zero can't lead since randomInt floor is 100000
    const otpHash = await bcrypt.hash(otp, 10);

    await EmailOtp.findOneAndUpdate(
      { email: cleanEmail },
      { email: cleanEmail, otpHash, attempts: 0, verified: false, lastSentAt: new Date(), expiresAt: new Date(Date.now() + OTP_TTL_MS) },
      { upsert: true }
    );

    const mailResult = await sendEmailWithBrevo(cleanEmail, 'Your HomeLoop verification code', otpEmailTemplate(otp));
    if (!mailResult.success) {
      console.error('Failed to send signup OTP email:', mailResult.error);
      return res.status(502).json({ message: 'Could not send the verification email. Please try again in a moment.' });
    }

    return res.json({ message: 'Verification code sent to your email' });
  } catch (err) {
    console.error('Send signup OTP error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
});

// ── Signup: Step 2 — verify the OTP ──
// Marks the EmailOtp doc `verified: true` on a correct code, which /api/user/signup
// below checks before creating the account. Wrong guesses are capped at
// OTP_MAX_ATTEMPTS so the 6-digit space can't just be brute-forced within the
// 5-minute window.
app.post('/api/user/signup/verify-otp', otpLimiter, async (req, res) => {
  try {
    const { email, otp } = req.body || {};
    if (!email || !otp) return res.status(400).json({ message: 'Email and code are required' });
    const cleanEmail = String(email).toLowerCase().trim();

    const record = await EmailOtp.findOne({ email: cleanEmail });
    if (!record) return res.status(400).json({ message: 'Code expired or not found. Please request a new one.' });
    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      return res.status(429).json({ message: 'Too many incorrect attempts. Please request a new code.' });
    }

    const match = await bcrypt.compare(String(otp).trim(), record.otpHash);
    if (!match) {
      record.attempts += 1;
      await record.save();
      return res.status(400).json({ message: 'Incorrect code. Please try again.' });
    }

    record.verified = true;
    await record.save();
    return res.json({ message: 'Email verified' });
  } catch (err) {
    console.error('Verify signup OTP error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
});

// Shared password rule for signup (bcrypt only uses the first 72 bytes, so cap there).
function passwordProblem(pw) {
  if (typeof pw !== 'string' || !pw) return 'Password is required';
  if (pw.length < 6) return 'Password must be at least 6 characters';
  if (Buffer.byteLength(pw, 'utf8') > 72) return 'Password is too long (max 72 characters)';
  return null;
}

// ── User Signup ──
app.post('/api/user/signup', userAuthLimiter, async (req, res) => {
  try {
    const { firstName, lastName, email, mobile, password, confirmPassword, accountType, profilePic } = req.body || {};

    if (!firstName || !String(firstName).trim()) return res.status(400).json({ message: 'First name is required' });
    // Names: English letters only (no spaces/digits/specials); first name 3–30 letters, last name optional (max 30).
    if (!/^[A-Za-z]{1,30}$/.test(String(firstName).trim())) return res.status(400).json({ message: 'Please enter a valid name' });
    // Full-name signup: everything after the first word is sent as lastName (letters + single spaces allowed).
    if (lastName && String(lastName).trim() && !/^[A-Za-z]+( [A-Za-z]+)*$/.test(String(lastName).trim())) return res.status(400).json({ message: 'Please enter a valid name' });
    // Email is optional — only validated when provided.
    const hasEmail = !!(email && String(email).trim());
    if (hasEmail) {
      if (!EMAIL_FORMAT_RE.test(String(email).trim())) return res.status(400).json({ message: 'Please enter a valid email address' });
      if (!(await emailDomainCanReceiveMail(String(email).trim()))) return res.status(400).json({ message: 'Email domain not found. Please check your email address.' });
    }
    if (!mobile    || !String(mobile).trim())    return res.status(400).json({ message: 'Mobile number is required' });
    if (!/^[\d+\-\s]{7,15}$/.test(String(mobile).trim())) return res.status(400).json({ message: 'Please enter a valid mobile number' });

    const pwErr = passwordProblem(password);
    if (pwErr) return res.status(400).json({ message: pwErr });
    if (confirmPassword !== undefined && password !== confirmPassword) return res.status(400).json({ message: 'Passwords do not match' });

    const cleanAccountType = (accountType === 'owner' || accountType === 'pg' || accountType === 'broker' || accountType === 'builder') ? accountType : 'customer';

    const cleanEmail  = hasEmail ? String(email).toLowerCase().trim() : '';
    const cleanMobile = normalizeMobile(mobile);
    if (!/^\d{10}$/.test(cleanMobile)) return res.status(400).json({ message: 'Please enter a valid 10-digit mobile number' });

    const [existingEmail, existingMobile] = await Promise.all([
      hasEmail ? User.findOne({ email: cleanEmail }) : null,
      User.findOne({ mobile: cleanMobile }),
    ]);
    if (existingEmail)  return res.status(409).json({ message: 'Account already exists for this email. Please log in.' });
    if (existingMobile) return res.status(409).json({ message: 'Account already exists for this mobile number. Please log in.' });

    // OTP is no longer required to create the account — email sending can
    // fail (Brevo down, quota, bad key, etc.) and that shouldn't block
    // signup. If the person did go through send-otp/verify-otp and it
    // succeeded, that's honored (and the doc is cleared below); if OTP was
    // skipped, failed to send, entered wrong, or never attempted, the
    // account is still created here.

    // Only trust a photo URL that actually points at an image we generated via
    // /api/upload-images — never store an arbitrary attacker-supplied URL here.
    const cleanProfilePhoto = (typeof profilePic === 'string' && /^\/uploads\/[a-f0-9]{24}$/.test(profilePic.trim()))
      ? profilePic.trim()
      : '';

    const userId = await nextSequenceId('USER');
    const capFirst = s => s.charAt(0).toUpperCase() + s.slice(1);
    const cleanFirstName = capFirst(String(firstName).trim());
    const cleanLastName = lastName ? String(lastName).trim().split(' ').map(capFirst).join(' ') : '';
    const name = `${cleanFirstName} ${cleanLastName}`.trim();
    const passwordHash = await bcrypt.hash(password, 10);
    const user = await User.create({
      firstName: cleanFirstName,
      lastName:  cleanLastName,
      name,
      // Omit the field entirely when no email was given (email index is sparse+unique, so "" would collide)
      ...(hasEmail ? { email: cleanEmail } : {}),
      mobile:    cleanMobile,
      password:  passwordHash,
      accountType: cleanAccountType,
      profilePhoto: cleanProfilePhoto,
      userId,
    });
    const userKey = await issueUserSession(user);
    linkVisitorToUser(req, user._id); // fire-and-forget: tag this device's visitor record with the account
    if (hasEmail) await EmailOtp.deleteOne({ email: cleanEmail }); // one-time use — clear it now that the account exists
    bumpDailyStat('registration'); // fire-and-forget; doesn't block the response
    notifyAdmin({
      type:    'user_registered',
      title:   'New user registered',
      message: `${name} (${cleanAccountType}) signed up — ${user.userId}`,
      meta:    { userId: String(user._id), userReadableId: user.userId, accountType: cleanAccountType },
    }); // fire-and-forget; notifyAdmin swallows its own errors, doesn't block the response
    return res.status(201).json({
      message: 'Account created successfully',
      _id: user._id, userId: user.userId,
      firstName: user.firstName, lastName: user.lastName, name: user.name,
      email: user.email, mobile: user.mobile, accountType: user.accountType,
      profilePhoto: user.profilePhoto || '',
      isVerified: !!user.isVerified,
      userKey,
    });
  } catch (err) {
    console.error('Signup error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
});

// ── User Login ──
app.post('/api/user/login', userAuthLimiter, async (req, res) => {
  try {
    const { mobile, password } = req.body || {};
    if (!mobile || !String(mobile).trim()) return res.status(400).json({ message: 'Please enter your phone number' });
    if (typeof password !== 'string' || !password) return res.status(400).json({ message: 'Please enter your password' });

    // Mobile number + password login.
    const cleanMobile = normalizeMobile(mobile);
    // A malformed value must never reach the query (e.g. '' matching a legacy blank-mobile row).
    if (!/^\d{10}$/.test(cleanMobile)) return res.status(400).json({ message: 'Please enter a valid 10-digit mobile number' });
    const user = await User.findOne({ mobile: cleanMobile });
    if (!user) return res.status(401).json({ message: 'No account found. Please sign up.' });

    // No password on file (account made while login was passwordless, or password cleared):
    // the mobile number itself is the password until they set a new one in Profile.
    const mustChangePassword = !user.password;
    const passwordOk = mustChangePassword
      ? normalizeMobile(password) === cleanMobile
      : await bcrypt.compare(password, user.password);
    if (!passwordOk) return res.status(401).json({ message: 'Incorrect password' });

    // Blocked by admin — checked before the single-device check so they always see this message.
    if (user.isBlocked) {
      return res.status(403).json({ message: 'Your account has been blocked. Please contact support.', code: 'ACCOUNT_BLOCKED' });
    }

    // Single-device login: refuse a second concurrent login instead of
    // silently signing the first device out. The first device stays logged
    // in until it explicitly logs out (or its session expires/TTLs out).
    // Applies to every account type, agents included.
    if (await hasActiveUserSession(user._id)) {
      return res.status(409).json({ message: 'This account is already logged in on another device. Please log out there first.' });
    }

    const userKey = await issueUserSession(user);
    linkVisitorToUser(req, user._id); // fire-and-forget: tag this device's visitor record with the account
    return res.json({
      message: 'Logged in successfully',
      _id: user._id, userId: user.userId,
      firstName: user.firstName, lastName: user.lastName, name: user.name,
      email: user.email, mobile: user.mobile, accountType: user.accountType,
      profilePhoto: user.profilePhoto || '',
      agentArea: user.agentArea || '',
      isVerified: !!user.isVerified,
      mustChangePassword,
      userKey,
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
});

// ── User Logout ──
app.post('/api/user/logout', async (req, res) => {
  try {
    const key = (req.headers['x-user-key'] || '').toString();
    await UserSession.deleteOne({ key });
    res.json({ message: 'Logged out' });
  } catch (err) {
    console.error('User logout error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
});

// ── GET current user profile ──
app.get('/api/user/me', requireUser, async (req, res) => {
  try {
    const user = await User.findById(req.userId).lean();
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({
      _id: user._id, userId: user.userId || '',
      firstName: user.firstName || '', lastName: user.lastName || '', name: user.name || '',
      email: user.email || '', mobile: user.mobile || '',
      profilePhoto: user.profilePhoto || '',
      agentArea: user.agentArea || '',
      accountType: user.accountType || 'customer',
      isVerified: !!user.isVerified,
      subscriptionFrom: user.subscriptionFrom || user.subscriptionAt || null,
      subscriptionTo: user.subscriptionTo || null,
      subscriptionExpired: !!(user.subscriptionTo && new Date(user.subscriptionTo) <= new Date()),
      // true while the plan is running: From has arrived and To hasn't (customers only)
      subscriptionActive: !!((user.accountType || 'customer') === 'customer'
        && (user.subscriptionFrom || user.subscriptionAt) && user.subscriptionTo
        && new Date(user.subscriptionFrom || user.subscriptionAt) <= new Date()
        && new Date(user.subscriptionTo) > new Date()),
      // Changes whenever the effective plan changes (dates, filters, selected property IDs, running/not) — the page compares it on its
      // 60s poll and reloads the listings when it differs, so plan edits / starts / ends show up without a manual refresh.
      subscriptionSig: crypto.createHash('md5').update(JSON.stringify([
        user.subscriptionFrom || user.subscriptionAt || null, user.subscriptionTo || null, !!user.publicCall, user.subscriptionFilter || null,
        !!((user.subscriptionFrom || user.subscriptionAt) && user.subscriptionTo && new Date(user.subscriptionFrom || user.subscriptionAt) <= new Date() && new Date(user.subscriptionTo) > new Date()),
      ])).digest('hex'),
      createdAt: user.createdAt,
    });
  } catch (err) {
    console.error('GET /api/user/me error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
});

// ── UPDATE current user profile (name / email / mobile) ──
app.put('/api/user/me', profileUpdateLimiter, requireUser, requireAgent, async (req, res) => {
  try {
    const { name, email, mobile, profilePhoto, agentArea } = req.body || {};
    const update = {};
    if (agentArea !== undefined) update.agentArea = String(agentArea).trim().slice(0, 120);
    let unsetEmail = false;
    if (name !== undefined) update.name = String(name).trim();
    if (email !== undefined) {
      const cleanEmail = String(email).toLowerCase().trim();
      if (!cleanEmail) { unsetEmail = true; } else {
      if (!/^[^\s@"'<>\\]+@[^\s@"'<>\\]+\.[^\s@"'<>\\]+$/.test(cleanEmail)) return res.status(400).json({ message: 'Please enter a valid email address' });
      const existing = await User.findOne({ email: cleanEmail, _id: { $ne: req.userId } });
      if (existing) return res.status(409).json({ message: 'That email is already in use by another account' });
      update.email = cleanEmail;
      }
    }
    if (mobile !== undefined) {
      const cleanMobile = normalizeMobile(mobile);
      if (!cleanMobile) return res.status(400).json({ message: 'Mobile number cannot be empty' });
      if (!/^\d{10}$/.test(cleanMobile)) return res.status(400).json({ message: 'Please enter a valid 10-digit mobile number' });
      const existing = await User.findOne({ mobile: cleanMobile, _id: { $ne: req.userId } });
      if (existing) return res.status(409).json({ message: 'That mobile number is already in use by another account' });
      update.mobile = cleanMobile;
    }
    if (profilePhoto !== undefined) {
      // Same trust boundary as signup: only accept URLs we generated ourselves
      // via /api/upload-images, or an explicit empty string to remove the photo.
      const cleanPhoto = String(profilePhoto).trim();
      if (cleanPhoto === '' || /^\/uploads\/[a-f0-9]{24}$/.test(cleanPhoto)) {
        update.profilePhoto = cleanPhoto;
      } else {
        return res.status(400).json({ message: 'Invalid profile photo' });
      }
    }
    const user = await User.findByIdAndUpdate(req.userId, unsetEmail ? { ...update, $unset: { email: 1 } } : update, { new: true });
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ message: 'Profile updated', _id: user._id, name: user.name || '', email: user.email || '', mobile: user.mobile || '', profilePhoto: user.profilePhoto || '' });
  } catch (err) {
    console.error('PUT /api/user/me error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
});

// ── CHANGE password ──
app.put('/api/user/password', requireUser, userAuthLimiter, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) return res.status(400).json({ message: 'Current and new password are required' });
    const newPwErr = passwordProblem(newPassword);
    if (newPwErr) return res.status(400).json({ message: newPwErr.replace('Password', 'New password') });

    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    // No password on file → the current "password" is their mobile number.
    const match = user.password
      ? await bcrypt.compare(currentPassword, user.password)
      : normalizeMobile(currentPassword) === user.mobile;
    if (!match) return res.status(401).json({ message: 'Current password is incorrect' });
    if (newPassword === currentPassword || (!user.password && normalizeMobile(newPassword) === user.mobile)) {
      return res.status(400).json({ message: 'New password must be different from your current password' });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();

    // Log out every other active session for this account (e.g. a leaked/
    // stolen session key, or a device you're no longer using) — but not the
    // one making this request, since the frontend keeps using its existing
    // key after a password change rather than rotating to a new one.
    const currentKey = (req.headers['x-user-key'] || '').toString();
    await UserSession.deleteMany({ userObjectId: user._id, key: { $ne: currentKey } });

    res.json({ message: 'Password updated successfully' });
  } catch (err) {
    console.error('PUT /api/user/password error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
});

// ── Forgot password: Step 1 — send email OTP ──
app.post('/api/user/password/forgot', passwordResetLimiter, async (req, res) => {
  const startedAt = Date.now();
  // Floor for the "account not found" (fast) and "account found, OTP sent"
  // (slow — bcrypt hash + DB write + Brevo API round-trip) paths to converge
  // on, so a caller can't distinguish which happened purely by response time.
  // This won't fully mask a slow Brevo response (that path can still run
  // past the floor), but it closes the trivial gap where "not found" would
  // otherwise return near-instantly while "found" always does real work.
  const FORGOT_MIN_RESPONSE_MS = 400;
  const padToFloor = async () => {
    const remaining = FORGOT_MIN_RESPONSE_MS - (Date.now() - startedAt);
    if (remaining > 0) await new Promise(r => setTimeout(r, remaining));
  };

  try {
    const { email } = req.body || {};
    if (!email || !String(email).trim()) return res.status(400).json({ message: 'Email is required' });
    const cleanEmail = String(email).toLowerCase().trim();

    // Generic response either way — unlike signup, we do NOT want to reveal
    // whether an account exists for this email. We just skip the send
    // silently if there's no match — but we still do equivalent-cost dummy
    // work and pad to the same floor as the real path below, so the two
    // cases can't be told apart by response time either.
    const genericResponse = { message: 'If an account exists for that email, a reset code has been sent.' };

    const user = await User.findOne({ email: cleanEmail }).select('_id').lean();
    if (!user) {
      await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10); // match the real path's bcrypt cost
      await padToFloor();
      return res.json(genericResponse);
    }

    const existing = await PasswordReset.findOne({ email: cleanEmail }).lean();
    if (existing && (Date.now() - new Date(existing.lastSentAt).getTime()) < RESET_RESEND_COOLDOWN_MS) {
      return res.status(429).json({ message: 'Please wait a few seconds before requesting another code.' });
    }

    const otp = String(crypto.randomInt(100000, 1000000)); // 6-digit, same as signup OTP
    const otpHash = await bcrypt.hash(otp, 10);

    await PasswordReset.findOneAndUpdate(
      { email: cleanEmail },
      {
        email: cleanEmail, otpHash, attempts: 0, verified: false, resetTokenHash: null,
        lastSentAt: new Date(), expiresAt: new Date(Date.now() + RESET_OTP_TTL_MS),
      },
      { upsert: true }
    );

    const mailResult = await sendEmailWithBrevo(cleanEmail, 'Reset your HomeLoop password', passwordResetOtpEmailTemplate(otp));
    if (!mailResult.success) {
      console.error('Failed to send password reset OTP email:', mailResult.error);
      return res.status(502).json({ message: 'Could not send the reset email. Please try again in a moment.' });
    }
    await padToFloor();

    return res.json(genericResponse);
  } catch (err) {
    console.error('Forgot password error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
});

// ── Forgot password: Step 2 — verify OTP, issue a one-time reset token ──
app.post('/api/user/password/forgot/verify-otp', passwordResetLimiter, async (req, res) => {
  try {
    const { email, otp } = req.body || {};
    if (!email || !otp) return res.status(400).json({ message: 'Email and code are required' });
    const cleanEmail = String(email).toLowerCase().trim();

    const record = await PasswordReset.findOne({ email: cleanEmail });
    if (!record) return res.status(400).json({ message: 'Code expired or not found. Please request a new one.' });
    if (record.attempts >= RESET_MAX_ATTEMPTS) {
      return res.status(429).json({ message: 'Too many incorrect attempts. Please request a new code.' });
    }

    const match = await bcrypt.compare(String(otp).trim(), record.otpHash);
    if (!match) {
      record.attempts += 1;
      await record.save();
      return res.status(400).json({ message: 'Incorrect code. Please try again.' });
    }

    // Mint the token step 3 actually trusts — not the email alone (otherwise
    // step 3 could be raced/hit by anyone who just knows the target email).
    const resetToken = crypto.randomBytes(32).toString('hex');
    record.verified = true;
    record.resetTokenHash = await bcrypt.hash(resetToken, 10);
    record.expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS); // extend TTL to cover the "set new password" step
    await record.save();

    return res.json({ message: 'Code verified', resetToken });
  } catch (err) {
    console.error('Verify reset OTP error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
});

// ── Forgot password: Step 3 — set the new password ──
app.post('/api/user/password/reset', passwordResetLimiter, async (req, res) => {
  try {
    const { email, resetToken, newPassword } = req.body || {};
    if (!email || !resetToken || !newPassword) return res.status(400).json({ message: 'Missing required fields' });
    if (newPassword.length < 6) return res.status(400).json({ message: 'New password must be at least 6 characters' });
    const cleanEmail = String(email).toLowerCase().trim();

    const record = await PasswordReset.findOne({ email: cleanEmail, verified: true });
    if (!record || !record.resetTokenHash) {
      return res.status(400).json({ message: 'Reset session expired. Please start again.' });
    }

    const tokenMatch = await bcrypt.compare(String(resetToken), record.resetTokenHash);
    if (!tokenMatch) return res.status(401).json({ message: 'Invalid or expired reset link. Please start again.' });

    const user = await User.findOne({ email: cleanEmail });
    if (!user) return res.status(404).json({ message: 'Account not found' });

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();

    // Same reasoning as the logged-in change-password route: a stolen/leaked
    // session shouldn't survive a reset. No "current session" to preserve
    // here, so every session for this account is killed.
    await UserSession.deleteMany({ userObjectId: user._id });

    // One-time use — remove the record so the token can't be replayed.
    await PasswordReset.deleteOne({ _id: record._id });

    return res.json({ message: 'Password reset successfully. Please log in with your new password.' });
  } catch (err) {
    console.error('Reset password error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
});

// ────────────────────────────────────────────────────────────────────────────

// ── MongoDB ──
mongoose.connect(process.env.MONGODB_URI)
  .then(() => console.log('✅ MongoDB Connected'))
  .catch(err => console.error('❌ MongoDB error:', err));

// ── Property Schema (nested, matches the listing-submission payload shape) ──
const BasicSchema = new mongoose.Schema({
  status:    { type: String, enum: ['For Sale','For Rent','New Launch','Sold','Booked','Lease','PG','Short Stay'], default: 'For Rent' },
  listedBy:  { type: String, default: 'Owner' },
}, { _id: false });

const LocationSchema = new mongoose.Schema({
  area:    { type: String, required: true },
  city:    { type: String, default: 'Bangalore' },
  address: { type: String, default: '' }, // optional free-text Building Address (never required, hidden from the public API)
  // 6-digit Indian PIN code, captured separately from the free-text address
  // (auto-extracted from it on the frontend, editable by the owner) so
  // listings can be matched/filtered by postcode without regex-parsing
  // the address string on every read.
  pincode: { type: String, default: '' },
  lat:     { type: Number, default: null },
  lng:     { type: Number, default: null },
  mapLink: { type: String, default: '' },
  // Owner's live Google Maps share link, mandatory on new listings. Private:
  // never sent to the public frontend (see PUBLIC_SELECT below).
  currentLocationLink: { type: String, default: '' },
}, { _id: false });

const OwnerSchema = new mongoose.Schema({
  propertyName: { type: String, default: '' }, // optional — Property Name is no longer mandatory
  name:         { type: String, default: '' },
  phone:        { type: String, default: '' },
  email:        { type: String, default: '' },
  altPhone:     { type: String, default: '' },
  caretakerPhone: { type: String, default: '' }, // optional caretaker number (admin form) — private, never sent to the public site
  contactTime:  { type: String, default: '' },
  address:      { type: String, default: '' }, // legacy — older listings stored the owner's address; new ones only store sameAsBuilding
  sameAsBuilding: { type: String, default: null }, // 'Yes' | 'No' — owner staying in the same building as the listing (no address captured)
  agentPhone:   { type: String, default: '' },
  agentArea:    { type: String, default: '' },
  managedBy:     { type: String, default: null, trim: true, maxlength: 100 },  // Broker listings only: who manages the property (public)
  managedByDesc: { type: String, default: null, trim: true, maxlength: 500 },  // Broker listings only: short description of the above (public)
}, { _id: false });

const PriceSchema = new mongoose.Schema({
  rent:         { type: Number, required: true },
  deposit:      { type: Number }, // Not collected for Lease listings (form hides this field) — no default, so it's omitted entirely instead of appearing as null
  monthlyRent:  { type: Number }, // Legacy field — no form sends this anymore (not even Lease); no default so it no longer appears on newly saved listings
  maintenance:  { type: Number }, // Not collected for PG or Short Stay listings (form hides this field for both) — no default, so it's omitted entirely instead of appearing as null
  rentIncrease: { type: String }, // Not collected for PG, Short Stay, or Lease listings — no default, so it's omitted entirely instead of appearing as null
  electricity:  { type: String }, // Not collected for PG, Short Stay, or Lease listings — no default, so it's omitted entirely instead of appearing as null
  water:        { type: String }, // Not collected for PG, Short Stay, or Lease listings — no default, so it's omitted entirely instead of appearing as null
  negotiable:   { type: String }, // 'Yes' | 'No' | not collected for Lease — no default, so it's omitted entirely instead of appearing as null
  brokerage:       { type: String }, // Broker listings only ("Listed by" = Broker): '1 Month rent' | '15 Days rent' | '50% of rent' | '25% of rent' | 'Fixed amount' — no default, omitted for everyone else
  brokerageAmount: { type: Number }, // Broker listings only, and only when brokerage === 'Fixed amount' (₹)
}, { _id: false });

const PropertyDetailsSchema = new mongoose.Schema({
  type:      { type: String },   // propertyType (Apartment/Villa/etc.) — not collected for PG/Short Stay; no default, so omitted entirely for them
  bhk:       { type: String },   // not collected for PG/Short Stay; no default, so omitted entirely for them
  bike:      { type: String, default: '0' },    // bikeparking: count as string, e.g. '0'..'4'
  car:       { type: String, default: '0' },    // carparking:  count as string, e.g. '0'..'4'
  floor:     { type: String }, // Not collected for Short Stay (form hides this field) — no default, so it's omitted entirely instead of appearing as a default value
  flatNo:    { type: String, default: null, trim: true, maxlength: 20 }, // optional flat/unit number (e.g. A-304) — not collected for PG/Short Stay/Plot
  area:      { type: String },   // not collected for PG/Short Stay; no default, so omitted entirely for them
  bathrooms: { type: String }, // Not collected for Short Stay (form hides this field) — no default, so it's omitted entirely instead of appearing as a default value
  toiletType: { type: String }, // Indian / Western / Both — not collected for PG/Short Stay; no default, so omitted entirely for them
  furnish:   { type: String }, // Not collected for Short Stay (form hides this field) — no default, so it's omitted entirely instead of appearing as a default value
  facing:    { type: String }, // Not collected for Short Stay (form hides this field) — no default, so it's omitted entirely instead of appearing as a default value
  age:       { type: String },   // not collected for PG/Short Stay; no default, so omitted entirely for them
  tenant:    { type: String }, // Not collected for Short Stay (form hides this field) — no default, so it's omitted entirely instead of appearing as a default value
  maxPersons: { type: Number, min: 1 }, // No. of persons allowed — optional; omitted when not provided
  kitchenType: { type: String }, // Straight / Parallel / L-Shaped / U-Shaped / Open / Closed / Island / Modular Kitchen — optional
  available: { type: String }, // Not collected for Short Stay (form hides this field) — no default, so it's omitted entirely instead of appearing as null
}, { _id: false });

const AmenitiesSchema = new mongoose.Schema({
  selected: { type: [String], default: [] },
  extra:    { type: String, default: '' },
}, { _id: false });

const TermsSchema = new mongoose.Schema({
  notice:    { type: String, default: null }, // noticePeriod / leaseNotice / pgNotice
  lease:     { type: String }, // leaseDuration (Rent) / leaseDurationVal (Lease) — not collected for PG/Short Stay; no default, so omitted entirely for them
  leaseType: { type: String }, // Lease only: Residential / Commercial / Industrial / Mixed Use — no default, so Rent (and other non-Lease) listings omit this field entirely
  lockIn:    { type: String }, // Lease only: lock-in period — no default, so Rent (and other non-Lease) listings omit this field entirely
}, { _id: false });

const RulesSchema = new mongoose.Schema({
  pets:   { type: String }, // petsAllowed / leasePets — PG's "Pets allowed" field was removed from the form; no default, so it's omitted entirely for PG listings
  nonVeg: { type: String, default: null }, // nonVegAllowed / leaseNonVeg
  gas:    { type: String }, // No longer sent by the Rent form (or any form) — no default, so it's omitted entirely from newly saved listings
}, { _id: false });

const MediaSchema = new mongoose.Schema({
  video:  { type: String, default: '' },
  driveLink: { type: String, default: '' },   // Google Drive / Instagram link, kept separate from the uploaded / YouTube video
  desc:   { type: String, default: '' },
  images: { type: [String], default: [] },
}, { _id: false });

const PgSchema = new mongoose.Schema({
  type:          { type: String, default: null }, // pgPropertyType (Apartment/Independent House/Villa/Studio) — lives here only, property.type is omitted for PG
  gender:        { type: String, default: null },
  room:          { type: String, default: null }, // pgRoomType
  meals:         { type: String, default: null }, // pgMeals
  occupancy:     { type: String, default: null },
  notice:        { type: String, default: null }, // pgNotice — lives here only, not mirrored into terms.notice
  bathroom:      { type: String, default: null },
  toiletType:    { type: String, default: null }, // pgToiletType — Indian / Western / Both
  furnish:       { type: String, default: null }, // pgRoomFurnishing
  food:          { type: String, default: null }, // pgFoodType
  available:     { type: String, default: null }, // pgAvailableFrom — lives here only, not mirrored into property.available
  visitors:      { type: String, default: null }, // pgVisitorPolicy
  gateTime:      { type: String, default: null },
  bike:          { type: String, default: '0' }, // pgBikePark — lives here only, not mirrored into property.bike
  car:           { type: String, default: '0' }, // pgCarPark — lives here only, not mirrored into property.car
  // kitchen, nonVeg — removed along with the "Kitchen access" and "Non-veg
  // allowed" inputs on the PG form. mealCost, beds, pets were removed earlier
  // for the same reason. Any stray values on old documents get dropped the
  // next time that listing is edited (see the full-replace logic in
  // PUT /api/user/listings/:id below).
}, { _id: false });

const ShortStaySchema = new mongoose.Schema({
  type:            { type: String, default: null }, // ssPropertyType (Apartment/Independent House/Villa/Studio) — lives here only, same reasoning as shortStay.furnish
  roomType:        { type: String, default: null }, // ssRoomType (Single/Double/Deluxe/Suite)
  available24hrs:  { type: String, default: null }, // ss24hrs (Yes/No)
  cancellation:    { type: String, default: null }, // ssCancellation
  couplesAllowed:  { type: String, default: null }, // ssCouples (Yes/No)
  furnish:         { type: String, default: null }, // ssFurnish — lives here only, same reasoning as pg.furnish; property.furnish is omitted for Short Stay
}, { _id: false });

// Sell-only fields — the resale-specific data NoBroker/Housing/99acres all
// collect on top of the shared property.* details (type/BHK/floor/area/age
// etc., still used as-is for Sell). Lives here only, same reasoning as
// pg/shortStay above — left unset entirely for non-Sale listings.
const SaleSchema = new mongoose.Schema({
  totalFloors:    { type: String, default: null }, // total floors in the building (property.floor is which floor this unit is on)
  balconies:      { type: String, default: null },
  ownership:      { type: String, default: null }, // Freehold / Leasehold / Co-operative Society / Power of Attorney
  possession:     { type: String, default: null }, // Ready to Move / Under Construction
  possessionDate: { type: String, default: null }, // 'YYYY-MM-DD' — only meaningful when possession is Under Construction; optional either way
  reraRegistered: { type: String, default: null }, // Yes / No
  reraId:         { type: String, default: null }, // optional even when reraRegistered is Yes — some resale sellers won't have it handy
  // ── Added per KR's NoBroker/Housing/99acres comparison — resale trust,
  // legal, and structural details none of the original fields captured. ──
  khataType:       { type: String, default: null }, // A Khata / B Khata / Not Applicable — Bangalore-specific trust signal
  propertyTaxPaid: { type: String, default: null }, // Yes / No — optional, older properties may have irregular records
  loanStatus:      { type: String, default: null }, // Free & Clear / Home Loan Cleared Before Sale / Bank Loan Pending
  ocAvailable:     { type: String, default: null }, // Occupancy Certificate — Yes / No, optional (many pre-2000 buildings lack one)
  ccAvailable:     { type: String, default: null }, // Completion Certificate — Yes / No, optional, same reasoning as ocAvailable
  previousOwners:  { type: String, default: null }, // '0 (First Owner)' / '1' / '2' / '3+' — optional
  projectName:     { type: String, default: null }, // Society/project name, separate from owner.propertyName — optional, independent houses may not have one
  flooring:        { type: String, default: null }, // Vitrified Tiles / Marble / Wooden / Cement / Mosaic — optional, doesn't apply to Plot/Land
  waterSource:     { type: String, default: null }, // Corporation / Borewell / Both — optional
  boundaryWall:    { type: String, default: null }, // Full / Partial / None — optional
  roadWidth:       { type: String, default: null }, // width of the facing road, in feet — optional
  openSides:       { type: String, default: null }, // number of open sides (1-4) — optional
  cornerProperty:  { type: String, default: null }, // Yes / No — optional
  overlooking:     { type: String, default: null }, // comma-joined multi-select: Main Road / Garden-Park / Pool / Club — optional
  areaType:        { type: String, default: null }, // Carpet Area / Super Built-up Area / Built-up Area — clarifies property.area; required for a built (non-land) Sell listing
}, { _id: false });

// ── Counter (atomic per-type sequence for human-readable property IDs) ──
// Using a dedicated collection with $inc (rather than e.g. Property.countDocuments()+1)
// so two simultaneous submissions can never be handed the same number.
const CounterSchema = new mongoose.Schema({
  _id: { type: String, required: true }, // e.g. 'RENT' | 'LEASE' | 'PG'
  seq: { type: Number, default: 0 },
}, { _id: false });
const Counter = mongoose.model('Counter', CounterSchema);

// Generic version of the same atomic-counter trick, reused below for
// visitId (VisitRequest) and userId (User) — same Counter collection,
// keyed by whatever prefix is passed in, so each entity type counts
// independently of the others.
async function nextSequenceId(prefix) {
  const counter = await Counter.findOneAndUpdate(
    { _id: prefix },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return `${prefix}-${String(counter.seq).padStart(6, '0')}`; // e.g. RENT-000123
}

// Property ID prefix by listing type. Broker / Builder win over the status (same idea as
// modelForStatus: a broker-listed PG is still a Broker listing), then the status decides.
//   Rent → RENT001 · PG & Co-living → PG001 · Lease → LEASE001 · Broker (shown as Agent) → AGENT001 · Builder → BUILDER001
// Stored in UPPERCASE on purpose: the subscription "direct access" lookups upper-case the ids they search for.
function propertyIdPrefix(status, listedBy) {
  if (listedBy === 'Broker')  return 'AGENT'; // Broker-tab listings are shown and numbered as Agent (AGENT001, AGENT002 ...)
  if (listedBy === 'Builder') return 'BUILDER';
  if (status === 'Lease')      return 'LEASE';
  if (status === 'PG')         return 'PG';
  return 'RENT'; // everything else: For Rent, For Sale, Short Stay, New Launch, Sold, Booked
}

async function nextPropertyId(status, listedBy) {
  // Each prefix has its own atomic counter (key 'PROPERTY_RENT', 'PROPERTY_PG', ...), so RENT, PG, LEASE,
  // AGENT and BUILDER each count 001, 002, 003 ... independently. $inc is atomic, so two simultaneous
  // submissions can never get the same number. Older random ids (e.g. QWR123) are untouched.
  const prefix = propertyIdPrefix(status, listedBy);
  for (let attempt = 0; attempt < 10; attempt++) {
    const counter = await Counter.findOneAndUpdate(
      { _id: 'PROPERTY_' + prefix },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    const id = `${prefix}${String(counter.seq).padStart(3, '0')}`; // e.g. RENT001, PG012, AGENT104
    // Safety net: skip a number if a listing already carries it (e.g. an id typed in by hand).
    const taken = (await Promise.all(LISTING_MODEL_LIST.map(M => M.exists({ propertyId: id })))).some(Boolean);
    if (!taken) return id;
  }
  throw new Error('Could not allocate a property id for ' + prefix);
}

// ────────────────────────────────────────────────────────────────────────────
// ── LISTING MODELS: split across four collections by category ──
// A listing is stored in exactly one of four collections based on its
// basic.status: 'Lease' → the `lease` collection, 'PG' → the `pg` collection,
// 'Short Stay' → the `hourlyStay` collection, and everything else (For Rent /
// For Sale / New Launch / Sold / Booked) → the `rent` collection. All four
// share the identical schema shape below — only the collection (and therefore
// the Mongoose model) differs — so a listing's category can be switched later
// by moving the document between models (see moveListingIfNeeded below)
// rather than needing a migration.
// ────────────────────────────────────────────────────────────────────────────
function buildListingSchema() {
  const schema = new mongoose.Schema({
    basic:      { type: BasicSchema,            required: true },
    location:   { type: LocationSchema,         required: true },
    owner:      { type: OwnerSchema,            required: true },
    price:      { type: PriceSchema,            required: true },
    property:   { type: PropertyDetailsSchema }, // no default — left unset for PG listings (see property: below), same reasoning as pg/shortStay
    amenities:  { type: AmenitiesSchema,        default: () => ({}) },
    terms:      { type: TermsSchema }, // no default — left unset for PG listings, all PG term data (notice) lives in pg.notice instead
    rules:      { type: RulesSchema }, // no default — left unset for PG listings, which don't collect pets/non-veg rules
    media:      { type: MediaSchema,            default: () => ({}) },
    pg:         { type: PgSchema }, // no default — left unset for non-PG listings so we don't store an all-null subdocument
    shortStay:  { type: ShortStaySchema }, // no default — left unset for non-Short-Stay listings, same reasoning as pg above
    sale:       { type: SaleSchema }, // no default — left unset for non-Sale listings, same reasoning as pg/shortStay above
    // ── Meta (kept top-level / flat — not part of the submitted payload) ──
    propertyId:       { type: String, unique: true, sparse: true, index: true }, // random alphanumeric code, e.g. AAA123
    userId:           { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true }, // owner of this listing, null = posted while logged out
    userReadableId:   { type: String, default: null, index: true }, // human-readable User.userId (e.g. USER-000001), stamped at creation for admin readability — same pattern as UserSession.userId
    verified:         { type: Boolean, default: false },
    promoted:         { type: Boolean, default: false },
    promotedPriority: { type: Number,  default: 0 }, // 0 = not manually ranked yet; sorts to the back of the promoted queue (see rankOf below) until an admin assigns 1, 2, 3...
    booked:           { type: Boolean, default: false }, // once true, listing is hidden from the public site regardless of verified status
    bookedAt:         { type: Date,    default: null  }, // when the listing was last marked booked (set by the booked toggles; null when un-booked). Orders the public Booked section, newest first.
    blocked:          { type: Boolean, default: false }, // admin "Block" (Properties grid): removed from the whole public platform immediately; reversible
    blockedAt:        { type: Date, default: null },
    ownerDirectCall:  { type: Boolean, default: false }, // admin "Public call" toggle on the alt number: when true, GET /api/properties exposes owner.altPhone (as ownerAltPhone)
    ownerPhoneCall:   { type: Boolean, default: false }, // admin "Public call" toggle on the main owner number: when true, GET /api/properties exposes owner.phone (as ownerPhone)
    // Captured from the admin Booked-tab "Booking Details" modal — who the
    // deal was between and when. ownerId / tenantId reference registered
    // Users (picked from the two dropdowns in that modal); the *Name/Phone/
    // Email fields are a snapshot at save-time so the record still reads
    // fine even if that User doc later changes or is deleted.
    bookingDetails: {
      propertyId:  { type: String, default: '' }, // human-readable Property.propertyId code picked in the modal's Property ID dropdown
      ownerId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      ownerName:   { type: String, default: '' },
      ownerPhone:  { type: String, default: '' },
      ownerEmail:  { type: String, default: '' },
      tenantId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      tenantName:  { type: String, default: '' },
      tenantPhone: { type: String, default: '' },
      tenantEmail: { type: String, default: '' },
      bookedOn:    { type: String, default: '' }, // 'YYYY-MM-DD'
      description: { type: String, default: '', trim: true, maxlength: 1000 }, // free-text notes captured with the booking (terms agreed, move-in details, etc.)
      // URLs (from /api/upload-images or /api/upload-documents) for the signed
      // agreement and any supporting ID/proof files — both optional.
      agreementImages: { type: [String], default: [] },
      proofImages:     { type: [String], default: [] },
    },
    views:            { type: Number,  default: 0 },
    visitCount:       { type: Number,  default: 0 }, // # of "Schedule a Visit" requests made for this listing
    bookingCount:     { type: Number,  default: 0 }, // # of direct "Book Now" requests made for this listing (Short Stay only)
    remarks:          { type: [String], default: [] }, // admin-panel notes
    reason:           { type: String, default: '', trim: true, maxlength: 100 }, // admin-selected reason (Properties grid dropdown)
    createdAt:        { type: Date,    default: Date.now },
  });
  schema.index({ createdAt: -1 });
  schema.index({ 'basic.status': 1, createdAt: -1 });
  // Every public GET /api/properties call filters on exactly these two
  // fields (verified:true, booked:{$ne:true}) — without this, that query
  // was a full collection scan on every listing-page load.
  schema.index({ verified: 1, booked: 1, createdAt: -1 });
  return schema;
}

// Explicit 3rd arg pins the exact collection name — 'rent' / 'lease' / 'pg' /
// 'hourlyStay' — instead of Mongoose's default pluralization.
const Rent       = mongoose.model('Rent',       buildListingSchema(), 'rent');
const Lease      = mongoose.model('Lease',      buildListingSchema(), 'lease');
const Pg         = mongoose.model('Pg',         buildListingSchema(), 'pg');
const HourlyStay = mongoose.model('HourlyStay', buildListingSchema(), 'hourlyStay');
// Listings posted with basic.listedBy === 'Broker' live in their own collection,
// whatever their status (Rent/Lease/PG/Sale) — see modelForStatus below.
const Broker     = mongoose.model('Broker',     buildListingSchema(), 'broker');

// Keyed by the same names used for VisitRequest.propertyType (refPath target).
const LISTING_MODELS = { Rent, Lease, Pg, HourlyStay, Broker };
const LISTING_MODEL_LIST = Object.values(LISTING_MODELS);

// A listing's basic.status decides which collection it belongs in.
function modelForStatus(status, listedBy) {
  if (listedBy === 'Broker')   return Broker; // broker-listed → separate collection, regardless of status
  if (status === 'Lease')      return Lease;
  if (status === 'PG')         return Pg;
  if (status === 'Short Stay') return HourlyStay;
  return Rent; // For Rent, For Sale, New Launch, Sold, Booked
}
// Builds the Mongo filter used to decide which listings a logged-in user is
// allowed to see/manage as "their own": either they created it (listing.userId
// matches their account) OR the listing's owner.phone / owner.altPhone matches
// their login mobile number. The second case covers listings that were added
// (e.g. by an admin, or before the owner had an account) without ever being
// linked to that owner's userId — once the real owner signs up/logs in with
// the same mobile number, the listing should still show up for them.
// owner.phone/altPhone are stored as plain 10-digit strings by the listing
// form (see f-ownerPhone/f-ownerAltPhone + isValidIndianMobile on the
// frontend), same shape normalizeMobile() produces, so a direct match works;
// normalizing both sides here just guards against stray old data.
// AGENT accounts are HomeLoop employees: unless { ownOnly: true } is passed, the filter is
// empty ({}), so "my listings" / edit / booked act on EVERY listing in the system.
// (ownOnly is kept for any future destructive action; user delete itself is disabled.)
async function getUserOwnershipFilter(userId, { ownOnly = false } = {}) {
  const or = [{ userId }];
  if (mongoose.Types.ObjectId.isValid(userId)) {
    const user = await User.findById(userId).select('mobile accountType').lean();
    if (user && user.accountType === 'agent' && !ownOnly) return {};
    const mobile = user && user.mobile ? normalizeMobile(user.mobile) : '';
    if (mobile) {
      // Match the login number against the owner's main number, alt number and (for brokers)
      // agent number, tolerating stored formatting such as "+91 98765 43210", "098765-43210" or
      // "98765 43210" by comparing digits only (optional 91/0 prefix, any separators between digits).
      const digitRx = new RegExp('^\\D*(?:(?:91|0)\\D*)?' + mobile.split('').join('\\D*') + '\\D*$');
      or.push({ 'owner.phone': digitRx }, { 'owner.altPhone': digitRx }, { 'owner.agentPhone': digitRx });
    }
  }
  return { $or: or };
}

// Finds a listing by Mongo _id without knowing in advance which of the four
// collections it lives in — tries all four in parallel (a given ObjectId can
// only ever exist in one, since each collection mints its own _ids).
async function findListingById(id, { lean = false } = {}) {
  if (!mongoose.Types.ObjectId.isValid(id)) return { doc: null, model: null, type: null };
  const types = Object.keys(LISTING_MODELS);
  const results = await Promise.all(types.map(t => {
    const q = LISTING_MODELS[t].findById(id);
    return lean ? q.lean() : q;
  }));
  for (let i = 0; i < types.length; i++) {
    if (results[i]) return { doc: results[i], model: LISTING_MODELS[types[i]], type: types[i] };
  }
  return { doc: null, model: null, type: null };
}

// Same idea, scoped to a specific owner — used by the user-owned-listing routes.
// "Owned" here means either userId matches or owner.phone/altPhone matches the
// user's login mobile — see getUserOwnershipFilter().
async function findUserListingById(id, userId, { lean = false } = {}) {
  if (!mongoose.Types.ObjectId.isValid(id)) return { doc: null, model: null, type: null };
  const ownershipFilter = await getUserOwnershipFilter(userId);
  const types = Object.keys(LISTING_MODELS);
  const results = await Promise.all(types.map(t => {
    const q = LISTING_MODELS[t].findOne({ _id: id, ...ownershipFilter });
    return lean ? q.lean() : q;
  }));
  for (let i = 0; i < types.length; i++) {
    if (results[i]) return { doc: results[i], model: LISTING_MODELS[types[i]], type: types[i] };
  }
  return { doc: null, model: null, type: null };
}

// Tries findByIdAndUpdate against each collection in turn, stopping at the
// first hit — used by the admin verified/promoted toggles, which only have
// an _id to go on.
async function updateListingById(id, update, options = { new: true }) {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  for (const M of LISTING_MODEL_LIST) {
    const result = await M.findByIdAndUpdate(id, update, options);
    if (result) return result;
  }
  return null;
}

async function deleteListingById(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  for (const M of LISTING_MODEL_LIST) {
    const deleted = await M.findByIdAndDelete(id);
    if (deleted) return deleted;
  }
  return null;
}

// If an edit changes basic.status into a different category (e.g. Rent →
// Lease), the document needs to move to the matching collection rather than
// just being saved in place. Re-creates it in the target collection with the
// same _id and deletes the original; returns the (possibly new) document.
async function moveListingIfNeeded(doc, currentModel) {
  const targetModel = modelForStatus(doc.basic && doc.basic.status, doc.basic && doc.basic.listedBy);
  if (targetModel === currentModel) {
    await doc.save();
    return doc;
  }
  const plain = doc.toObject();
  const moved = new targetModel(plain); // same _id, since plain._id is preserved
  await moved.save();
  await currentModel.findByIdAndDelete(doc._id);
  return moved;
}

// ── Visit Request Schema (from the "Schedule a Visit" modal) ──
const VisitRequestSchema = new mongoose.Schema({
  // Human-readable unique id, same pattern as Property.propertyId (e.g. VISIT-000001).
  visitId:      { type: String, unique: true, sparse: true, index: true },
  propertyId:   { type: mongoose.Schema.Types.ObjectId, refPath: 'propertyType', required: true, index: true },
  // Which of the three listing collections propertyId points into — stamped
  // at creation (see POST /api/visits) so populate() can resolve it dynamically.
  propertyType: { type: String, enum: ['Rent', 'Lease', 'Pg', 'HourlyStay', 'Broker'], default: 'Rent' },
  userId:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  userReadableId: { type: String, default: null, index: true }, // human-readable User.userId (e.g. USER-000001), stamped at creation for admin readability — same pattern as UserSession.userId
  visitorName:  { type: String, required: true, trim: true },
  visitorPhone: { type: String, required: true, trim: true },
  email:        { type: String, default: '', trim: true, lowercase: true }, // preloaded from the logged-in user's account email
  note:         { type: String, default: '', trim: true },
  visitDate:    { type: String, required: true }, // 'YYYY-MM-DD'
  visitTime:    { type: String, required: true }, // 'HH:MM'
  status:       { type: String, enum: ['Pending', 'Confirmed', 'Cancelled', 'Completed'], default: 'Pending' },
  remarks:      { type: [RemarkEntrySchema], default: [] },
  createdAt:    { type: Date, default: Date.now },
});
VisitRequestSchema.index({ createdAt: -1 });
// Speeds up the duplicate-visit lookup in POST /api/visits (same user + property + date).
VisitRequestSchema.index({ userId: 1, propertyId: 1, visitDate: 1 });
const VisitRequest = mongoose.model('VisitRequest', VisitRequestSchema);

// ── Booking Request Schema (from the "Book Now" modal — Short Stay direct booking) ──
const BookingRequestSchema = new mongoose.Schema({
  // Human-readable unique id, same pattern as VisitRequest.visitId (e.g. BOOKING-000001).
  bookingId:    { type: String, unique: true, sparse: true, index: true },
  propertyId:   { type: mongoose.Schema.Types.ObjectId, refPath: 'propertyType', required: true, index: true },
  // Which listing collection propertyId points into — stamped at creation
  // (see POST /api/bookings) so populate() can resolve it dynamically.
  // In practice this is always 'HourlyStay' today, since Book Now only appears
  // on Short Stay cards, but kept as an enum (matching VisitRequest's pattern)
  // in case direct booking is ever offered on another listing type.
  propertyType: { type: String, enum: ['Rent', 'Lease', 'Pg', 'HourlyStay'], default: 'HourlyStay' },
  userId:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  userReadableId: { type: String, default: null, index: true }, // human-readable User.userId (e.g. USER-000001), stamped at creation for admin readability
  guestName:    { type: String, required: true, trim: true },
  guestPhone:   { type: String, required: true, trim: true },
  email:        { type: String, default: '', trim: true, lowercase: true }, // preloaded from the logged-in user's account email
  note:         { type: String, default: '', trim: true },
  checkinDate:  { type: String, required: true }, // 'YYYY-MM-DD'
  days:         { type: Number, required: true, min: 1 },
  guests:       { type: Number, default: 1, min: 1 },
  status:       { type: String, enum: ['Pending', 'Confirmed', 'Cancelled', 'Completed'], default: 'Pending' },
  remarks:      { type: [RemarkEntrySchema], default: [] },
  createdAt:    { type: Date, default: Date.now },
});
BookingRequestSchema.index({ createdAt: -1 });
// Speeds up the duplicate-booking lookup in POST /api/bookings (same user + property + check-in date).
BookingRequestSchema.index({ userId: 1, propertyId: 1, checkinDate: 1 });
const BookingRequest = mongoose.model('BookingRequest', BookingRequestSchema);

// ── Notification Schema (in-app notifications for logged-in users) ──
// Fired whenever an admin action changes something a user is waiting on:
// a listing gets verified, a submitted Honest Review video gets approved,
// or a Schedule-a-Visit request changes status. Read via GET
// /api/user/notifications and the unread badge polls /unread-count.
const NotificationSchema = new mongoose.Schema({
  userId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  type:      { type: String, enum: ['property_verified', 'review_approved', 'visit_status', 'account_verification', 'payment_verified'], required: true },
  title:     { type: String, required: true },
  message:   { type: String, required: true },
  read:      { type: Boolean, default: false, index: true },
  meta:      { type: mongoose.Schema.Types.Mixed, default: {} }, // e.g. { propertyId, visitId, status }
  createdAt: { type: Date, default: Date.now },
});
NotificationSchema.index({ userId: 1, createdAt: -1 });
const Notification = mongoose.model('Notification', NotificationSchema);

// Best-effort notification creation — never lets a notification failure
// break the admin action that triggered it. No-op if userId is null (e.g.
// a listing posted while logged out has no owner to notify).
// Users are only notified of positive outcomes: property verified, review
// approved, account approved, visit confirmed. Everything else (pending,
// cancelled, completed, rejected, unverified) is dropped here, so every caller
// — including admin.js — is covered without touching each call site.
function shouldNotifyUser(type, meta) {
  const status = String((meta && meta.status) || '').toLowerCase();
  if (type === 'property_verified') return !['unverified', 'rejected'].includes(status);
  if (type === 'review_approved')   return true;
  if (type === 'payment_verified')  return true; // only ever raised on verify; unverify/reject stay silent
  if (type === 'account_verification') return status === 'approved' || status === 'verified';
  if (type === 'visit_status')      return status === 'confirmed';
  return false;
}

async function notifyUser(userId, { type, title, message, meta }) {
  if (!userId) return;
  if (!shouldNotifyUser(type, meta)) return;
  try {
    await Notification.create({ userId, type, title, message, meta: meta || {} });
  } catch (err) {
    console.error('notifyUser error:', err.message);
  }
}

// Extra fields folded into a visit_status notification's meta so the
// frontend can offer an "Add to calendar" action straight off the
// notification, without a follow-up API call. Best-effort — a listing that
// was since deleted just means an emptier calendar event, not a broken
// status-change notification.
async function visitCalendarMeta(visit) {
  try {
    const { doc: property } = await findListingById(visit.propertyId, { lean: true });
    return {
      visitDate:    visit.visitDate,
      visitTime:    visit.visitTime,
      propertyName: (property && property.owner    && property.owner.propertyName) || '',
      propertyArea: (property && property.location && property.location.area)      || '',
      propertyCode: (property && property.propertyId) || '',
    };
  } catch (err) {
    return { visitDate: visit.visitDate, visitTime: visit.visitTime, propertyName: '', propertyArea: '', propertyCode: '' };
  }
}

// ── Helpers ──
function formatPrice(price, status) {
  const num = Number(price);
  let display = '';
  if      (num >= 10000000) display = (num / 10000000).toFixed(2).replace(/\.?0+$/, '') + 'Cr';
  else if (num >= 100000)   display = (num / 100000).toFixed(1).replace(/\.?0+$/, '') + 'L';
  else if (num >= 1000)     display = (num / 1000).toFixed(1).replace(/\.?0+$/, '') + 'K';
  else                      display = String(num);
  if (status === 'Short Stay') display += '/Day';
  else if (['For Rent', 'Lease', 'PG'].includes(status)) display += '/Month';
  return display;
}

// Formats a Date as 'dd-mm-yyyy hh:mm AM/PM' in IST, e.g. '30-06-2026 02:30 PM'.
function formatPostedDateTime(date) {
  const d = new Date(date);
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true
  }).formatToParts(d);
  const get = (type) => parts.find(p => p.type === type)?.value || '';
  const dayPart   = get('day');
  const monthPart = get('month');
  const yearPart  = get('year');
  const hourPart  = get('hour');
  const minPart   = get('minute');
  const ampm      = get('dayPeriod').toUpperCase();
  return `${dayPart}-${monthPart}-${yearPart} ${hourPart}:${minPart} ${ampm}`;
}

// Top-level keys accepted from the client, matching the nested submission shape exactly.
const NESTED_SECTIONS = ['basic','location','owner','price','property','amenities','terms','rules','media','pg','shortStay','sale'];

const URL_FIELDS_BY_SECTION = { location: ['mapLink', 'currentLocationLink'], media: ['video', 'driveLink'] };
// Videos uploaded through POST /api/upload-video are stored in GridFS and served from /videos/<id>.<ext>
// (relative path, same idea as /uploads/<id> for images) — allowed in media.video alongside http(s) links.
const OWN_VIDEO_PATH_RE = /^\/videos\/[a-f0-9]{24}\.(mp4|webm|mov|ogg)$/i;
const MAX_LENGTHS = {
  'owner.propertyName': 200,
  'media.desc':         5000,
  'location.area':      200,
  'location.address':   500,
  'location.pincode':   6,
  'location.currentLocationLink': 500,
  'owner.name':         100,
  'owner.address':      300,
  'owner.contactTime':  100,
  'owner.caretakerPhone': 15,
  'owner.managedBy':      100,
  'owner.managedByDesc':  500,
  // sale.reraId had a client-side maxlength (50) but no server-side check —
  // closing that gap while adding one for the new free-text projectName.
  'sale.reraId':        50,
  'sale.projectName':   120,
};

function capitalizeAddressWords(str) {
  return String(str || '').replace(/(^|[\s,;\/\-(\[])(\p{Ll})/gu, (m, a, b) => a + b.toUpperCase());
}

function validatePropertyFields(fields) {
  // Building Address (location.address) is optional free text. Reject non-string values (they would
  // otherwise blow up Mongoose casting with a 500), strip control characters and tidy whitespace.
  // `fields.location` is the same object the create/edit routes go on to save, so this normalises it in place.
  if (fields.location && fields.location.address !== undefined && fields.location.address !== null) {
    if (typeof fields.location.address !== 'string') return `Field 'location.address' must be text.`;
    fields.location.address = fields.location.address
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    // Start every word with a capital: "9th main, hosapalya, ITI layout" -> "9th Main, Hosapalya, ITI Layout"
    fields.location.address = capitalizeAddressWords(fields.location.address);
  }
  for (const [section, urlKeys] of Object.entries(URL_FIELDS_BY_SECTION)) {
    const obj = fields[section] || {};
    for (const k of urlKeys) {
      const val = obj[k];
      if (val && String(val).trim()) {
        if (section === 'media' && k === 'video' && OWN_VIDEO_PATH_RE.test(String(val).trim())) continue; // our own uploaded video
        let parsed;
        try { parsed = new URL(String(val).trim()); } catch { return `Invalid URL in field '${section}.${k}'.`; }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return `Field '${section}.${k}' must be an http(s) URL.`;
        }
      }
    }
  }
  for (const [path, max] of Object.entries(MAX_LENGTHS)) {
    const [section, key] = path.split('.');
    const val = (fields[section] || {})[key];
    if (val && String(val).length > max)
      return `Field '${path}' must be at most ${max} characters.`;
  }
  const pincode = (fields.location || {}).pincode;
  if (pincode && String(pincode).trim() && !/^\d{6}$/.test(String(pincode).trim()))
    return `Field 'location.pincode' must be a 6-digit PIN code.`;

  const email = (fields.owner || {}).email;
  if (email && String(email).trim() &&
      !/^[^\s@"'<>\\]+@[^\s@"'<>\\]+\.[^\s@"'<>\\]+$/.test(String(email).trim()))
    return `Invalid email address in field 'owner.email'.`;

  const sameAsBuilding = (fields.owner || {}).sameAsBuilding;
  if (sameAsBuilding !== undefined && sameAsBuilding !== null && sameAsBuilding !== '' && !['Yes', 'No'].includes(sameAsBuilding))
    return `Field 'owner.sameAsBuilding' must be Yes or No.`;

  const caretaker = (fields.owner || {}).caretakerPhone;
  if (caretaker && String(caretaker).trim() && !/^[6-9]\d{9}$/.test(String(caretaker).trim()))
    return `Field 'owner.caretakerPhone' must be a valid 10-digit mobile number.`;

  const images = (fields.media || {}).images;
  if (images !== undefined) {
    if (!Array.isArray(images)) return `Field 'media.images' must be an array.`;
    if (images.length > 20) return `Field 'media.images' must have at most 20 images.`;
    for (const img of images) {
      if (typeof img !== 'string' || !img.trim()) return `Field 'media.images' contains an invalid entry.`;
      const val = img.trim();
      if (val.startsWith('/uploads/')) continue; // our own upload endpoint returns relative paths — allow as-is
      let parsed;
      try { parsed = new URL(val); } catch { return `Field 'media.images' contains an invalid URL.`; }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return `Field 'media.images' must contain only http(s) URLs.`;
      }
    }
  }

  return null;
}

// ────────────────────────────────────────────────────────────────────────────
// ── REQUIRED-FIELD ENFORCEMENT ──
// The listing form now marks nearly every field mandatory client-side, but a
// client-side check can always be bypassed (a direct API call, a modified
// request, etc.) — so the same requiredness is enforced again here before
// anything is written to Mongo. Fields intentionally left null for a given
// listing type (e.g. property.bhk for a PG, price.deposit for a Lease — the
// form hides those inputs entirely for that type) are NOT required for that
// type; only fields the form actually shows are enforced, matching the
// per-status field visibility in onFTypeChange() on the frontend.
// ────────────────────────────────────────────────────────────────────────────
function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}
function isEmptyValue(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

// Required for every listing type — area/price.rent are already checked (with a
// type-specific label) right before this runs, so they're deliberately left out
// here to avoid a duplicate message. Property Name, Owner name and Building Address (location.address)
// are optional; in Property Location only Area, Pincode and the Building
// Location Link (currentLocationLink) are mandatory.
const BASE_REQUIRED_FIELDS = [
  ['location.city',     'Location: City'],
  ['location.pincode',  'Location: Pincode'],
  ['location.currentLocationLink', 'Current location link'],
  ['owner.contactTime', 'Preferred contact time'],
  ['owner.sameAsBuilding', 'Owner staying in same building'],
];  // NOTE: media.desc (Description) is intentionally NOT required

// Extra fields required only for the listing types whose form section
// actually shows them.
const TYPE_REQUIRED_FIELDS = {
  'For Rent': [
    ['price.deposit',      'Security deposit'],
    ['price.negotiable',   'Price negotiable'],
    ['property.type',      'Property type'],
    ['property.bhk',       'BHK'],
    ['property.floor',     'Floor'],
    ['property.area',      'Area (sqft)'],
    ['property.age',       'Age of property'],
    ['property.available', 'Available from'],
    ['terms.lease',        'Lease duration'],
    ['rules.pets',         'Pets allowed'],
    ['rules.nonVeg',       'Non-veg allowed'],
  ],
  'Lease': [
    ['property.type',      'Property type'],
    ['property.bhk',       'BHK'],
    ['property.floor',     'Floor'],
    ['property.area',      'Area (sqft)'],
    ['property.available', 'Available from'],
    ['terms.leaseType',    'Lease type'],
    ['rules.pets',         'Pets allowed'],
    ['rules.nonVeg',       'Non-veg allowed'],
  ],
  'PG': [
    ['price.deposit', 'Security deposit'],
    ['pg.type',      'Property type'],
    ['pg.meals',     'Meals'],
    ['pg.occupancy', 'Occupancy available'],
    ['pg.bathroom',  'Attached bathroom'],
    ['pg.furnish',   'Room furnishing'],
    ['pg.available', 'Available from'],
    ['pg.visitors',  'Visitor policy'],
    ['pg.food',      'Food type'],
  ],
  'Short Stay': [
    ['shortStay.type',           'Property type'],
    ['shortStay.available24hrs', 'Available 24 hours'],
    ['shortStay.cancellation',   'Free cancellation window'],
    ['shortStay.couplesAllowed', 'Unmarried couples allowed'],
    ['shortStay.furnish',        'Furnishing'],
  ],
  // "Sell" listings — deliberately a smaller set than 'For Rent': no
  // deposit (nothing to hold as a security deposit on a sale), no
  // lease/rent terms, no pets/non-veg house rules. price.negotiable IS
  // still collected by the Sell form (see onFTypeChange in index.html) but
  // isn't enforced here, same as it isn't for 'For Rent'. Sale-specific
  // fields (ownership, possession, RERA, total floors, balconies) mirror
  // what NoBroker/Housing/99acres collect for a resale listing.
  // NOTE: the Sell form no longer has the Sale Details / Legal & Ownership /
  // Structure & Site sections, so the sale.* fields (ownership, possession,
  // RERA, khata, loan status, total floors, balconies) are no longer required.
  'For Sale': [
    ['property.type',      'Property type'],
    ['property.bhk',       'BHK'],
    ['property.floor',     'Floor'],
    ['property.area',      'Area (sqft)'],
    ['property.age',       'Age of property'],
    // Added per KR's NoBroker/Housing/99acres comparison. khataType and
    // loanStatus are core resale-trust questions (mirrors ownership/
    // possession above); areaType clarifies which area figure was entered.
    // OC/CC, property tax status, previous owners, project name, and the
    // structural details (flooring/water/boundary/road width/open sides/
    // corner/overlooking) are deliberately left optional — same reasoning
    // as reraId above, many legit resale listings won't have a tidy answer.
  ],
};

// Returns a list of human-readable labels for every required field that's
// missing/empty for this listing's status — empty array means nothing's missing.
function findMissingRequiredFields(fields, status) {
  let required = BASE_REQUIRED_FIELDS.concat(TYPE_REQUIRED_FIELDS[status] || []);
  // A Sell listing marked "Plot / Land" has no BHK, floor, age, total-floors,
  // or balcony count — nothing's built on it yet. Same fields the Sell form
  // hides for Plot/Land in onSellPropertyTypeChange() on the frontend.
  if (status === 'For Sale' && (fields.property || {}).type === 'Plot / Land') {
    // Nothing's built on vacant land — no floor plan, no flooring, no
    // Carpet/Super-Built-up distinction, and nothing for a municipal body
    // to certify occupancy/completion against. Matches the frontend's
    // onSellPropertyTypeChange() field hiding for the same property type.
    const landExempt = new Set(['property.bhk', 'property.floor', 'property.age', 'sale.totalFloors', 'sale.balconies', 'sale.areaType']);
    required = required.filter(([path]) => !landExempt.has(path));
  }
  if ((fields.basic || {}).listedBy === 'Agent') {
    required.push(['owner.agentPhone', 'Agent phone number'], ['owner.agentArea', 'Agent name']);
  }
  // Broker listings use the same form as Owner listings — no separate brokerage-fee fields are required.
  const missing = required.filter(([path]) => isEmptyValue(getPath(fields, path)));
  const labels = missing.map(([, label]) => label);
  const images = (fields.media || {}).images;
  if (!Array.isArray(images) || images.length === 0) labels.push('Property images');
  return labels;
}

// ── Rate limiter ──
const listingLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many listing submissions. Please try again later.' }
});

// Separate bucket for editing/deleting existing listings, so those don't
// compete with an owner's new-listing creation quota above.
const listingWriteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many listing changes. Please try again later.' }
});

// ── POST /api/properties ──
app.post('/api/properties', listingLimiter, requireUser, requireOwner, requireVerifiedUnlessOwnerAgent, async (req, res) => {
  try {
    const body = req.body || {};
    const fields = NESTED_SECTIONS.reduce((acc, k) => {
      acc[k] = (body[k] && typeof body[k] === 'object') ? body[k] : {};
      return acc;
    }, {});

    { const _lb = await requiredListedBy(req.userId);
      if (_lb === 'Agent') { // agents (employees) list on behalf of others: they choose Owner / Broker / Builder / Agent; a Broker pick lands in the Brokers tab
        if (!['Owner', 'Broker', 'Builder', 'Agent'].includes(fields.basic.listedBy)) fields.basic.listedBy = 'Agent';
      } else {
        if (_lb) fields.basic.listedBy = _lb; // owner / broker / builder accounts stay locked to their own type
        if (fields.owner) { delete fields.owner.managedBy; delete fields.owner.managedByDesc; } // Managed By: agent accounts only
      }
    }
    if (fields.basic.listedBy === 'Builder') fields.basic.status = 'For Sale'; // Builder listings are always Sell (Managed By tab)
    const validationError = validatePropertyFields(fields);
    if (validationError) return res.status(400).json({ message: validationError });

    fields.basic = Object.assign({ status: 'For Rent', listedBy: 'Owner' }, fields.basic);
    fields.media.displayPrice = undefined; // not part of media; computed separately below

    const status = fields.basic.status;

    // Fields required by every listing type, with a type-appropriate label in the error message
    // (price.rent doubles as "monthly rent" for Rent, "lease amount" for Lease, "monthly charge" for PG,
    // "per day rate" for Short Stay).
    const priceLabel = status === 'Lease'      ? 'price.rent (lease amount)'
                      : status === 'PG'         ? 'price.rent (monthly charge)'
                      : status === 'Short Stay' ? 'price.rent (per day rate)'
                      : status === 'For Sale'   ? 'price.rent (expected price)'
                      :                           'price.rent (monthly rent)';
    if (!fields.location.area ||
        fields.price.rent === undefined || fields.price.rent === null || fields.price.rent === '') {
      return res.status(400).json({ message: `location.area and ${priceLabel} are required.` });
    }

    // Fields required only for specific listing types.
    if (status === 'PG' && (!fields.pg.gender || !fields.pg.room)) {
      return res.status(400).json({ message: 'pg.gender and pg.room are required for PG listings.' });
    }
    if (status === 'Lease' && !fields.terms.lease) {
      return res.status(400).json({ message: 'terms.lease (lease duration) is required for Lease listings.' });
    }
    if (status === 'Short Stay' && !fields.shortStay.roomType) {
      return res.status(400).json({ message: 'shortStay.roomType is required for Short Stay listings.' });
    }

    // Every other field the form shows for this listing type must be filled
    // in too — reject the whole request rather than silently storing nulls.
    const missingFields = findMissingRequiredFields(fields, status);
    if (missingFields.length) {
      return res.status(400).json({ message: `Please fill in all required fields: ${missingFields.join(', ')}.` });
    }

    const displayPrice = formatPrice(fields.price.rent, status);
    const propertyId = await nextPropertyId(status, (fields.basic || {}).listedBy);

    const ListingModel = modelForStatus(status, (fields.basic || {}).listedBy); // Rent, Lease, Pg, HourlyStay, or Broker — decided by basic.status / basic.listedBy
    const prop = new ListingModel({
      propertyId,
      userId:         req.userId || null, // links the listing to its creator when logged in
      userReadableId: req.userReadableId || null, // e.g. USER-000001, for admin readability
      basic:     fields.basic,
      location:  fields.location,
      owner:     fields.owner,
      price:     fields.price,
      // property/terms/rules are Rent/Lease concepts — PG data lives entirely
      // in `pg` below, and Short Stay doesn't collect terms.notice or
      // rules.nonVeg (no such fields on the Short Stay form), so terms/rules
      // stay unset for both PG and Short Stay listings instead of storing
      // duplicate/blank values (e.g. property.bike mirroring pg.bike,
      // terms.notice mirroring pg.notice, or an all-null rules object).
      property:  status === 'PG' ? undefined : fields.property,
      amenities: fields.amenities,
      // Sale listings don't collect lease/rent terms (notice period, lease
      // duration) or pets/non-veg house rules — same reasoning as PG/Short
      // Stay, just for a different reason (nothing to rent out).
      terms:     (status === 'PG' || status === 'Short Stay' || status === 'For Sale') ? undefined : fields.terms,
      rules:     (status === 'PG' || status === 'Short Stay' || status === 'For Sale') ? undefined : fields.rules,
      media:     fields.media,
      pg:        status === 'PG' ? fields.pg : undefined,
      shortStay: status === 'Short Stay' ? fields.shortStay : undefined,
      sale:      status === 'For Sale' ? fields.sale : undefined,
      // Every new listing (including a clone of an existing one) starts with Public call OFF;
      // only an admin switches it on, from the Properties grid. Never taken from the request body.
      ownerPhoneCall:  false,
      ownerDirectCall: false,
    });
    await prop.save();

    const saved = prop.toObject();
    saved.displayPrice = displayPrice;

    notifyAdmin({
      type:    'property_listed',
      title:   'New property listed',
      message: `${fields.owner.propertyName || 'Untitled'} — ${fields.location.area || ''} (${status}), ${propertyId}`,
      meta:    { propertyId, mongoId: String(saved._id), status, userId: req.userId || null },
    }); // fire-and-forget; notifyAdmin swallows its own errors, doesn't block the response

    res.status(201).json({ message: 'Property added successfully!', property: saved });
  } catch (err) {
    console.error('POST /api/properties error:', err);
    res.status(500).json({ message: 'Error saving property' });
  }
});

// ── GET /api/properties ──
app.get('/api/properties', attachUserIfPresent, async (req, res) => {
  try {
    // Default limit bumped from 100 → 2000: the frontend calls this endpoint
    // with no query params at all (a single `fetch('/api/properties')` on
    // page load) and uses the result as its *entire* in-memory dataset for
    // rendering, searching, sorting, and building filter-dropdown options
    // (pincodes, localities, etc). With more than 100 verified listings, the
    // old default silently cut off everything past the 100th (by promoted →
    // promotedPriority → newest order) — those listings' pincodes could
    // never appear in the Pincode filter no matter what. 2000 comfortably
    // covers real-world scale for this site while still bounding worst-case
    // query size; raise further (or add real pagination + a dedicated
    // lightweight distinct-pincodes endpoint) if the catalog outgrows this.
    const { status, q, limit = 2000, skip = 0, booked } = req.query;
    // Default: only available listings (verified, not booked) — same as before.
    // ?booked=true flips this to fetch the booked ones instead, so the frontend
    // can show a separate "Booked" section per type without ever mixing the two.
    const filter = booked === 'true'
      ? { booked: true, blocked: { $ne: true } }
      : { booked: { $ne: true }, blocked: { $ne: true } }; // Agent listings go live as soon as they are submitted (not-yet-verified ones carry verified:false and the frontend shows a "Yet to verify" tag); Broker/Builder listings need admin verification first (see visibility gate below); they disappear once marked booked or blocked
    if (status && typeof status === 'string') filter['basic.status'] = status;
    // Visibility gate: admin-verified listings are always public. NOT-yet-verified listings go live (with the
    // "Yet to verify" tag) ONLY when posted by an Agent AND not PG & Coliving. Owner / Broker / Builder / PG & Coliving listings stay hidden until admin verifies them.
    // Legacy docs with no basic.listedBy count as Owner (schema default), so they need verification too. Uses $and so the q-search $or below can't overwrite it.
    filter.$and = (filter.$and || []).concat([{ $or: [{ verified: true }, { 'basic.listedBy': 'Agent', 'basic.status': { $ne: 'PG' } }] }]);

    // Logged-in tenant with admin "Public call" ON → owner numbers on listings (applied below).
    // If the tenant also subscribed for ONE BHK type, ONLY that BHK's listings are loaded at all.
    let _viewerPublicCall = false;
    let _viewerOwnerPublic = false;
    let _viewerIsAgent = false; // agent account with admin Public call ON: call details on every listing, no plan filters
    let _viewerIsAgentAcct = false; // ANY logged-in agent account (HomeLoop employee): gets the COMPLETE listing, hidden fields included (owner, address, lat/lng, map links…)
    let _viewerBhk = '';
    let _viewerOwnerSide = false; // owner / broker / builder account: their OWN listings get the full gallery (last photo + video tour)
    let _viewerMobile = '';
    let _viewerSub = null;    // current plan's filters (multi-BHK / areas / parking / budget)
    let _viewerSubFrom = null;   // when this tenant's subscription starts / ends (page uses them to reset "Viewed")
    let _viewerSubTo = null;
    let _singleUnlocked = null; // Set of listing ids this user unlocked via a verified Single Property Plan payment
    if (req.userId) {
      const _viewer = await User.findById(req.userId).select('mobile publicCall accountType subscriptionBhk subscriptionFilter subscriptionFrom subscriptionAt subscriptionTo subscriptionExpiryHandled subscriptionStartHandled').lean();
      if (_viewer && (_viewer.accountType || 'customer') === 'customer') {
        _viewerSubFrom = _viewer.subscriptionFrom || _viewer.subscriptionAt || null;
        _viewerSubTo = _viewer.subscriptionTo || null;
      }
      _viewerIsAgentAcct = !!(_viewer && _viewer.accountType === 'agent');
      _viewerOwnerSide = !!(_viewer && ACCT_OWNER_SIDE.includes(_viewer.accountType) && _viewer.accountType !== 'agent');
      _viewerMobile = (_viewer && _viewer.mobile) ? normalizeMobile(_viewer.mobile) : '';
      _viewerIsAgent = !!(_viewer && _viewer.accountType === 'agent' && _viewer.publicCall); // admin Public call toggle on an agent = works like a subscription, but no plan/filters/subscription record
      // owner / pg / builder / broker with admin Public call ON: call details + navigate on THEIR OWN listings only
      _viewerOwnerPublic = !!(_viewer && ACCT_OWNER_SIDE.includes(_viewer.accountType) && _viewer.accountType !== 'agent'); // own listings always behave like Public call (no admin toggle needed)
      _viewerPublicCall = !!(_viewer && _viewer.publicCall && (_viewer.accountType || 'customer') === 'customer');
      // Plan just started but the 1-minute start sweep hasn't switched Public call on yet → treat it as ON now.
      if (_viewer && !_viewerPublicCall && (_viewer.accountType || 'customer') === 'customer' && !_viewer.subscriptionStartHandled) {
        const _sf = _viewer.subscriptionFrom || _viewer.subscriptionAt, _st = _viewer.subscriptionTo, _n = new Date();
        if (_sf && _st && new Date(_sf) <= _n && new Date(_st) > _n) _viewerPublicCall = true;
      }
      // Plan just ended but the 1-minute expiry sweep hasn't switched Public call off yet → treat it as OFF now.
      // (Once the sweep has handled it, publicCall is the admin's switch again — a manual re-enable still works.)
      if (_viewerPublicCall && _viewer.subscriptionTo && new Date(_viewer.subscriptionTo) <= new Date() && !_viewer.subscriptionExpiryHandled) {
        _viewerPublicCall = false;
      }
      if (_viewerPublicCall && _viewer) {
        _viewerSub = _viewer.subscriptionFilter || {};
        const _bl = (_viewerSub.bhks && _viewerSub.bhks.length) ? _viewerSub.bhks : (_viewer.subscriptionBhk ? [String(_viewer.subscriptionBhk).trim()] : []);
        _viewerBhk = _bl.join(', ');
      }
    }
    // Subscription filters (all optional; each one only narrows). BHK match is tolerant of case / spacing
    // ("1 BHK", "1BHK", "1 bhk"). PG / Short Stay (no BHK) are excluded when a BHK list is set.
    if (_viewerPublicCall && _viewerSub) {
      const _esc = (x) => String(x).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const _bhkList = _viewerBhk ? _viewerBhk.split(',').map(x => x.trim()).filter(Boolean) : [];
      const _subCond = {};   // plan filters; combined with the direct property IDs below
      if (_bhkList.length) {
        _subCond['property.bhk'] = new RegExp('^\\s*(?:' + _bhkList.map(b => _esc(b).replace(/\s+/g, '\\s*')).join('|') + ')\\s*$', 'i');
      }
      const _areas = (_viewerSub.areas || []).map(a => String(a).trim()).filter(Boolean);
      if (_areas.length) _subCond['location.area'] = { $in: _areas.map(a => new RegExp('^\\s*' + _esc(a).replace(/\s+/g, '\\s+') + '\\s*$', 'i')) };
      // parking counts are stored as strings ('0'..'4'); each selected count is allowed. Legacy plans (bike/car true) = any parking.
      const _cnt = (a) => (Array.isArray(a) ? a : []).map(x => String(x).trim()).filter(x => /^[0-4]$/.test(x));
      const _bikeC = _cnt(_viewerSub.bikeCounts), _carC = _cnt(_viewerSub.carCounts);
      if (_bikeC.length) _subCond['property.bike'] = { $in: _bikeC };
      else if (_viewerSub.bike) _subCond['property.bike'] = { $exists: true, $nin: ['0', ''] };
      if (_carC.length) _subCond['property.car'] = { $in: _carC };
      else if (_viewerSub.car) _subCond['property.car'] = { $exists: true, $nin: ['0', ''] };
      const _bMin = Number(_viewerSub.budgetMin), _bMax = Number(_viewerSub.budgetMax);
      const _rent = {};
      if (_viewerSub.budgetMin != null && _viewerSub.budgetMin !== '' && isFinite(_bMin)) _rent.$gte = _bMin;
      if (_viewerSub.budgetMax != null && _viewerSub.budgetMax !== '' && isFinite(_bMax)) _rent.$lte = _bMax;
      if (Object.keys(_rent).length) _subCond['price.rent'] = _rent;
      // Direct access: listings whose propertyId is on the plan are ALWAYS included (still only verified / not booked / not blocked).
      // With other filters set → filters OR ids; with only ids → just those listings.
      const _pids = [...new Set((Array.isArray(_viewerSub.propertyIds) ? _viewerSub.propertyIds : []).map(x => String(x).trim().toUpperCase()).filter(Boolean))];
      if (_pids.length) {
        const _byId = { propertyId: { $in: _pids } };
        filter.$and = (filter.$and || []).concat([Object.keys(_subCond).length ? { $or: [_subCond, _byId] } : _byId]);
      } else {
        Object.assign(filter, _subCond);
      }
    }

    if (q && typeof q === 'string') {
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ 'owner.propertyName': re }, { 'location.area': re }, { 'media.desc': re }];
    }

    // Internal/admin-only fields — never read by the public frontend
    // NOTE: userId is fetched (needed for the per-owner Public call lookup below) but
    // deleted from every doc before the response is sent.
    // Booked listings: bookingDetails stays private EXCEPT bookedOn (a plain date),
    // which is only read below to order the Booked section and then deleted.
    const _bdExcl = booked === 'true'
      ? ['propertyId','ownerId','ownerName','ownerPhone','ownerEmail','tenantId','tenantName','tenantPhone','tenantEmail','description','agreementImages','proofImages']
          .map(f => '-bookingDetails.' + f).join(' ')
      : '-bookingDetails';
    // Agent accounts (HomeLoop employees) get the complete listing — every form field, including the
    // ones that are hidden from the public. Only admin-internal notes (remarks) and booking records stay private.
    const AGENT_SELECT = '-remarks -__v ' + _bdExcl;
    const PUBLIC_SELECT = _viewerIsAgentAcct ? AGENT_SELECT :
      '-remarks -userReadableId -__v ' + _bdExcl + ' ' +
      // Owner PII that only ever populated hidden form inputs in the read-only
      // detail view (VIEW_ALWAYS_HIDDEN_GROUPS on the frontend). owner.phone is
      // excluded too — Call/WhatsApp now read owner.agentPhone only (dynamically),
      // so the owner's personal number never needs to leave the server.
      // owner.propertyName excluded too (client-side search no longer matches on
      // it — search now matches area/BHK only). owner.agentPhone is kept for
      // Call/WhatsApp.
      '-owner.name -owner.propertyName -owner.email -owner.contactTime -owner.address -owner.sameAsBuilding -owner.agentArea -owner.managedBy -owner.managedByDesc ' +
      // Location detail that's likewise only used to fill the always-hidden
      // full-address/lat-lng/Google-Maps-link form groups.
      // NOTE: location.address is intentionally *not* excluded at the query
      // level anymore — see the pincode-backfill step below, which needs it
      // to derive a pincode for listings that never got location.pincode set
      // directly. It's deleted from each doc right after that, so the full
      // address still never reaches the public response.
      // lat/lng/mapLink are fetched too, only to build navigateUrl for listings whose
      // owner number(s) are public (see below); they're deleted from every doc after that.
      '';

    // If a status was requested, we already know exactly which single
    // collection to query. Otherwise we need to fan out to all four and
    // merge, since listings now live in separate rent/lease/pg/hourlyStay collections.
    const modelsToQuery = (status && typeof status === 'string')
      ? [modelForStatus(status), Broker]
      : LISTING_MODEL_LIST;

    const docArrays = await Promise.all(
      modelsToQuery.map(M => M.find(filter).select(PUBLIC_SELECT).lean())
    );
    let docs = docArrays.flat();

    // Admin "Public call" (User.publicCall) — applied in-memory to this response only; nothing is
    // written to listing docs. Both rules set the same two per-listing flags (ownerPhoneCall /
    // ownerDirectCall), and both run before the navigateUrl / owner-number steps below, which key off them.
    //
    // 1) Owner switch: listings posted by an owner account with publicCall on are public to EVERYONE.
    //    (Direct query on the small set of switched-on owners — cheaper than an $in over every listing owner.)
    //    An OWNER whose running subscription plan lists specific Property IDs gets Public call on ONLY for those listings
    //    (no IDs on the plan, or a manual switch with no running plan = all of that owner's listings).
    const _pubOwners = new Map();   // ownerId -> null (all listings) | Set of propertyIds
    const _pubOwnerByMobile = new Map();   // owner account's 10-digit mobile -> ownerId (matches listings an agent posted with the owner's number)
    const _l10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
    {
      const _nowO = new Date();
      (await User.find({ publicCall: true, accountType: { $in: ACCT_OWNER_SIDE.filter(t => t !== 'agent') } })
        .select('_id accountType mobile subscriptionFrom subscriptionAt subscriptionTo subscriptionFilter').lean()).forEach(u => {
        if (u.accountType === 'owner' && _l10(u.mobile).length === 10) _pubOwnerByMobile.set(_l10(u.mobile), String(u._id));
        const _from = u.subscriptionFrom || u.subscriptionAt;
        const _ids = (u.accountType === 'owner' && u.subscriptionFilter && Array.isArray(u.subscriptionFilter.propertyIds)) ? u.subscriptionFilter.propertyIds : [];
        const _running = _from && u.subscriptionTo && new Date(_from) <= _nowO && new Date(u.subscriptionTo) > _nowO;
        _pubOwners.set(String(u._id), (_ids.length && _running) ? new Set(_ids.map(x => String(x).trim().toUpperCase())) : null);
      });
    }
    if (_pubOwners.size) {
      docs.forEach(d => {
        let _oid = (d.userId && _pubOwners.has(String(d.userId))) ? String(d.userId) : null;
        if (!_oid && d.owner) _oid = _pubOwnerByMobile.get(_l10(d.owner.phone)) || _pubOwnerByMobile.get(_l10(d.owner.altPhone)) || null;
        if (!_oid) return;
        const _only = _pubOwners.get(_oid);
        if (_only && !_only.has(String(d.propertyId || '').toUpperCase())) return;
        // Logged-out visitors must log in first: no owner numbers / navigate link are sent to them,
        // only a flag so the page can show the Call / WhatsApp / Navigate icons that ask for login.
        if (!req.userId) { d.contactNeedsLogin = true; return; }
        d.ownerPhoneCall = true; d.ownerDirectCall = true;
      });
    }

    // 2) Tenant switch: if the logged-in viewer is a tenant account with publicCall on, EVERY listing
    //    is public for THIS viewer only (the response is then private/uncached — see Cache-Control below).
    // (_viewerPublicCall is resolved above, before the query.)
    if (_viewerPublicCall) docs.forEach(d => { d.ownerPhoneCall = true; d.ownerDirectCall = true; });

    // 3) Agent switch: a logged-in AGENT whose admin Public call toggle is ON gets owner numbers, navigate
    //    and live-location link on EVERY listing — like a subscription, but no subscription record and
    //    no plan filters (agents always see all listings). Toggle OFF → normal behaviour.
    if (_viewerIsAgent) docs.forEach(d => { d.ownerPhoneCall = true; d.ownerDirectCall = true; });

    // 3b) Owner-side switch: an owner / pg / builder / broker with Public call ON gets call details + navigate
    //     ONLY on listings that are theirs (posted from their account, or their login mobile is the owner / alt / agent number).
    if (_viewerOwnerPublic && req.userId) {
      const _m10 = String(_viewerMobile || '').replace(/\D/g, '').slice(-10);
      docs.forEach(d => {
        const o = d.owner || {};
        const mine = (d.userId && String(d.userId) === String(req.userId)) ||
          (_m10.length === 10 && [o.phone, o.altPhone, o.agentPhone].some(n => n && String(n).replace(/\D/g, '').slice(-10) === _m10));
        if (mine) { d.ownerPhoneCall = true; d.ownerDirectCall = true; }
      });
    }

    // 4) Single Property Plan: a logged-in user whose ₹150 payment for a listing was verified gets that ONE
    //    listing's owner number(s) + Navigate/location link — nothing else changes for other listings.
    if (req.userId && !_viewerIsAgentAcct) {
      const _paid = await PaymentRequest.find({ userId: req.userId, purpose: 'single_property', status: 'verified', propertyId: { $ne: null } }).select('propertyId').lean();
      if (_paid.length) {
        _singleUnlocked = new Set(_paid.map(p => String(p.propertyId)));
        docs.forEach(d => { if (_singleUnlocked.has(String(d._id))) { d.ownerPhoneCall = true; d.ownerDirectCall = true; d.singleUnlocked = true; } });
      }
    }

    // Backfill location.pincode from the free-text address for listings that
    // never got an explicit pincode saved (older/imported listings). Mirrors
    // the same "last 6-digit run in the address" pattern the frontend used
    // to rely on client-side via getPropertyPincode() — except that fallback
    // never actually worked in production, because location.address was
    // excluded from this response entirely, so the frontend had nothing to
    // parse. Doing it here, before address is stripped below, means every
    // listing with a parseable pincode in its address now surfaces it: the
    // Pincode filter dropdown, "near me" priority-boost, and pincode search
    // all fed off this field and were silently missing these listings.
    await warmShortLinks(docs); // resolve short Google Maps links once so cards get a position
    await warmGeo(docs);        // area-centre fallback for listings that still have no position
    docs.forEach(doc => {
      if (!doc.location) return;
      if (!doc.location.pincode) {
        const matches = String(doc.location.address || '').match(/\b\d{6}\b/g);
        if (matches) doc.location.pincode = matches[matches.length - 1];
      }
      // Listings with a public owner number (admin "Public call" on) also get a
      // ready-made Google Maps directions link so visitors can navigate to the
      // property. Only the link is sent — never the raw address/lat/lng.
      const _own = doc.owner || {};
      const _pub = (doc.ownerPhoneCall && String(_own.phone || '').trim()) || (doc.ownerDirectCall && String(_own.altPhone || '').trim());
      if (_pub) {
        // Same priority as the admin Navigate button: the pasted Building Location Link first,
        // then lat/lng, then the address. Full google.com/maps links carrying coordinates become
        // turn-by-turn directions; short links (maps.app.goo.gl) are passed through as-is.
        const _bl = String(doc.location.currentLocationLink || '').trim();
        let _blUrl = '';
        if (/^https?:\/\//i.test(_bl)) {
          _blUrl = _bl;
          try {
            const dec = decodeURIComponent(_bl);
            const m = dec.match(/[?&](?:q|query|destination|ll)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/)
                   || dec.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/)
                   || dec.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
            if (m && /(^|\.)google\.[a-z.]+\/maps/i.test(_bl.replace(/^https?:\/\//i, ''))) {
              _blUrl = `https://www.google.com/maps/dir/?api=1&destination=${m[1]},${m[2]}&travelmode=driving`;
            }
          } catch (_) {}
        }
        const lat = parseFloat(doc.location.lat), lng = parseFloat(doc.location.lng);
        const parts = [doc.location.address, doc.location.area, doc.location.city, doc.location.pincode].filter(Boolean);
        if (_blUrl) {
          doc.navigateUrl = _blUrl;
        } else if (!isNaN(lat) && !isNaN(lng) && (lat !== 0 || lng !== 0)) {
          doc.navigateUrl = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;
        } else if (parts.length) {
          doc.navigateUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(parts.join(', '))}&travelmode=driving`;
        } else if (/^https?:\/\//i.test(String(doc.location.mapLink || ''))) {
          doc.navigateUrl = String(doc.location.mapLink);
        }
        // Exact position for the card's distance pill + a signed token for /api/properties/road-distance. Only listings whose owner contact is public (same gate as navigateUrl, which already exposes this destination).
        // Source order matches the admin Navigate button: Building Location Link first (full Google Maps links
        // carry coordinates; short maps.app.goo.gl links don't), then the saved lat/lng.
        { const _c = resolveDocPosition(doc);
          if (_c && _c.exact) { doc.location.distLat = _c.lat; doc.location.distLng = _c.lng; doc.distTok = distToken(doc._id, req.userId); }
          else if (_c) { doc.location.distLat = Math.round(_c.lat * 100) / 100; doc.location.distLng = Math.round(_c.lng * 100) / 100; doc.distApprox = true; } // area centre only
        }
      }
      // Contact not public (and viewer is not an agent account): NO position is sent, so no distance pill is shown.
      // Agent accounts receive the complete listing (lat/lng) above, so they still get a distance on every listing.
      // Full free-text address itself is still never sent to the public
      // frontend — only the derived pincode above survives past this point.
      // Pasted Google Maps link (owner's live location) — ONLY for a logged-in tenant whose
      // subscription / Public call is active. Everyone else never receives it.
      if ((_viewerPublicCall || _viewerIsAgent || (_singleUnlocked && _singleUnlocked.has(String(doc._id)))) && /^https?:\/\//i.test(String(doc.location.currentLocationLink || '').trim())) {
        doc.currentLocationLink = String(doc.location.currentLocationLink).trim();
      }
      if (_viewerIsAgentAcct) return; // agent accounts keep the full address, lat/lng and map links
      // Building Address: besides agent accounts, ONLY the listing's own owner gets it — a logged-in owner-side
      // account whose mobile matches this listing's owner / alt / agent number. Nobody else ever receives it.
      const _addrKeep = doc.location.address;
      let _ownerAddr = false;
      if (_viewerOwnerSide && _viewerMobile && _addrKeep) {
        const _d10 = x => String(x || '').replace(/\D/g, '').slice(-10);
        const _oo = doc.owner || {};
        _ownerAddr = [_oo.phone, _oo.altPhone, _oo.agentPhone].some(n => n && _d10(n) === _viewerMobile.slice(-10));
      }
      delete doc.location.address;
      if (_ownerAddr) doc.location.address = _addrKeep;
      delete doc.location.lat;
      delete doc.location.lng;
      delete doc.location.mapLink;
      delete doc.location.currentLocationLink;
    });

    // Sort/paginate in memory across the merged set (same ordering as before:
    // promoted first, then promotedPriority, then newest).
    // 0 (the schema default) and any missing/null value both mean "an admin
    // hasn't manually ranked this one yet" — treat those as the lowest
    // possible priority (Infinity) so a freshly-promoted listing lands at
    // the back of the promoted queue, behind every listing an admin has
    // explicitly set to 1, 2, 3..., rather than jumping to the front.
    const rankOf = (p) => (p && p > 0) ? p : Infinity;
    // Booked section: most recently booked first (today → past). Date used is
    // when it was marked booked (bookedAt), else the admin-entered booked-on date,
    // else the listing's created date for older records that have neither.
    const _bookedTime = (d) => {
      const t = new Date(d.bookedAt || (d.bookingDetails && d.bookingDetails.bookedOn) || d.createdAt).getTime();
      return isNaN(t) ? 0 : t;
    };
    if (booked === 'true') {
      docs.forEach(d => { d._bookedSort = _bookedTime(d); });
      docs.sort((a, b) => b._bookedSort - a._bookedSort);
    } else docs.sort((a, b) =>
      (Number(b.promoted) - Number(a.promoted)) ||
      (rankOf(a.promotedPriority) - rankOf(b.promotedPriority)) ||
      (new Date(b.createdAt) - new Date(a.createdAt))
    );
    docs = docs.slice(Number(skip), Number(skip) + Number(limit));

    // promotedPriority is now intentionally left on each doc (unlike the rest
    // of PUBLIC_SELECT's exclusions): the frontend needs it to order listings
    // within the Promoted section to match the priority set in admin, not
    // just group promoted vs. non-promoted.

    // Attach id + computed displayPrice + posted label; the nested shape itself
    // (basic/location/owner/price/property/amenities/terms/rules/media/pg)
    // is returned as-is and read directly by the frontend.
    // owner.phone / owner.altPhone are fetched (no longer excluded above) but never
    // sent as-is: each only leaves the server as top-level ownerPhone / ownerAltPhone,
    // and only when an admin switched on that number's "Public call" toggle
    // (ownerPhoneCall / ownerDirectCall respectively).
    docs.forEach(doc => {
      const alt  = String((doc.owner && doc.owner.altPhone) || '').trim();
      const main = String((doc.owner && doc.owner.phone) || '').trim();
      // Listing posted by (or registered to the mobile number of) the logged-in owner-side viewer → ownListing:true,
      // so the frontend unlocks the last photo + video tour for him. Only a boolean leaves the server.
      if (_viewerOwnerSide && req.userId) {
        const _digits = s => String(s || '').replace(/\D/g, '').slice(-10);
        doc.ownListing = (doc.userId && String(doc.userId) === String(req.userId)) ||
          !!(_viewerMobile && [main, alt, doc.owner && doc.owner.agentPhone].some(n => n && _digits(n) === _viewerMobile.slice(-10)));
      }
      doc.ownerDirectCall = !!doc.ownerDirectCall && !!alt;
      doc.ownerPhoneCall  = !!doc.ownerPhoneCall  && !!main;
      if (doc.ownerDirectCall) doc.ownerAltPhone = alt;
      if (doc.ownerPhoneCall)  doc.ownerPhone = main;
      // Caretaker number: fetched above, but only leaves the server (as top-level ownerCaretakerPhone)
      // when a main/alt number is public for this viewer; otherwise it stays private.
      const care = String((doc.owner && doc.owner.caretakerPhone) || '').trim();
      if (care && (doc.ownerPhoneCall || doc.ownerDirectCall)) doc.ownerCaretakerPhone = care;
      if (doc.owner && !_viewerIsAgentAcct) { delete doc.owner.altPhone; delete doc.owner.phone; delete doc.owner.caretakerPhone; }
      delete doc.userId; // internal — only used above for the per-owner Public call lookup
    });

    const mapped = docs.map(doc => ({
      ...doc,
      id:           String(doc._id),
      displayPrice: formatPrice((doc.price || {}).rent, (doc.basic || {}).status),
      posted:       doc.createdAt
                      ? formatPostedDateTime(doc.createdAt)
                      : 'Recently',
      verified:     !!doc.verified,
      booked:       !!doc.booked,
      // Effective "booked on" time (ISO) — the frontend keeps the Booked section in this order.
      ...(booked === 'true' ? { bookedAt: new Date(doc._bookedSort || 0).toISOString() } : {}),
    }));
    if (booked === 'true') mapped.forEach(m => { delete m.bookingDetails; delete m._bookedSort; });

    // Guest/normal responses: public listing data only, already scrubbed of PII — cached briefly to avoid
    // a redundant DB hit on quick back/forward navigation. A response that includes owner numbers for an
    // entitled tenant is private + uncached, and every response varies by session key so a shared cache
    // can never hand one viewer's response to another.
    res.vary('x-user-key');
    res.set('Cache-Control', (_viewerPublicCall || _viewerIsAgent || _viewerOwnerPublic || _viewerIsAgentAcct || _singleUnlocked) ? 'private, no-store' : 'private, max-age=30');
    // bhkFilter: which BHK restriction was applied for this viewer ('' = none) — handy for checking in DevTools → Network.
    res.json({ properties: mapped, total: mapped.length, bhkFilter: _viewerBhk, subscriptionFrom: _viewerSubFrom, subscriptionTo: _viewerSubTo, agentPublicCall: !!_viewerIsAgent, ownerPublicCall: !!_viewerOwnerPublic });
  } catch (err) {
    console.error('GET /api/properties error:', err);
    res.status(500).json({ message: 'Error fetching properties' });
  }
});

// ── POST /api/properties/:id/view (public: record one view of a listing) ──
// Called once per browser per listing. Dedup is now server-side via
// PropertyView (propertyId + visitorFingerprint(req), see above) rather than
// trusting the frontend's localStorage "seen" set — localStorage is empty in
// every fresh incognito window, so a device could inflate a listing's count
// just by opening it privately under the old, client-only dedup. This is
// what admin's per-listing / reset-all views actions operate on.

/* ── Bike/road distance from the visitor to listings ────────────────────────────────────────────────
   POST /api/properties/road-distance  { lat, lng, items:[{id, tok}] }  (tok = distTok from the viewer's own list response)  →  { distances: { <id>: km } }
   Exact coordinates stay on the server: it reads each listing's Building Location Link (then lat/lng),
   asks an OSRM-compatible routing service for the bike route length, and returns ONLY the distance
   rounded to 0.1 km, and only for listings the viewer is entitled to contact (signed token). Routing service is configurable (ROUTING_BASE_URL); default is the
   public OSM bike server — for heavy traffic point it at your own OSRM/ORS instance. Listings that
   can't be routed are simply omitted (the frontend keeps its straight-line estimate). */
const ROUTING_BASE_URL = (process.env.ROUTING_BASE_URL || 'https://routing.openstreetmap.de/routed-bike').replace(/\/+$/, '');
const DIST_SECRET = process.env.DIST_SECRET || crypto.randomBytes(32).toString('hex');
function distToken(id, viewerId) { return crypto.createHmac('sha256', DIST_SECRET).update(String(id) + '|' + String(viewerId || 'guest')).digest('hex').slice(0, 24); }
const _roadCache = new Map(); // `${userLat3},${userLng3}|${id}` -> { km, t }
const ROAD_CACHE_TTL = 6 * 60 * 60 * 1000;
function coordsFromMapUrl(str) {
  let d = String(str || '');
  try { d = decodeURIComponent(d); } catch (_) {}
  const m = d.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) || d.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) || d.match(/[?&](?:q|query|destination|ll|center)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/);
  return m ? { lat: parseFloat(m[1]), lng: parseFloat(m[2]) } : null;
}
// Short Google links (maps.app.goo.gl/…, goo.gl/maps/…) carry no coordinates in their text. Open each ONE time,
// follow the redirect and read the coordinates from the final URL; kept in memory (failures retried after 10 min).
const SHORT_MAP_RE = /^https?:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs)/i;
const _shortLinkCache = new Map(); // url -> { c: {lat,lng}|null, t }
async function resolveShortMapLink(url) {
  const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 4000);
  let c = null;
  try {
    const r = await fetch(url, { redirect: 'follow', signal: ac.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; HomeLoop/1.0)', 'Accept-Language': 'en' } });
    c = coordsFromMapUrl(r.url);
    if (!c) c = coordsFromMapUrl(String(await r.text()).slice(0, 300000));
  } catch (_) { /* network/timeout → cached as unresolved for a while */ }
  finally { clearTimeout(to); }
  _shortLinkCache.set(url, { c, t: Date.now() });
  return c;
}
async function warmShortLinks(docs) {
  const todo = new Set();
  (docs || []).forEach(d => {
    const lk = String(d && d.location && d.location.currentLocationLink || '').trim();
    if (!SHORT_MAP_RE.test(lk)) return;
    const hit = _shortLinkCache.get(lk);
    if (hit && (hit.c || Date.now() - hit.t < 10 * 60 * 1000)) return;
    todo.add(lk);
  });
  if (!todo.size) return;
  await Promise.race([Promise.all([...todo].slice(0, 40).map(resolveShortMapLink)), new Promise(r => setTimeout(r, 5000))]);
}
// ── Area-level fallback position ──────────────────────────────────────────────────────────────────────
// Listings with no usable coordinates (no/unparseable location link, no lat/lng) get the centre of their AREA
// (e.g. "Harlur, Bengaluru") from OpenStreetMap Nominatim — looked up once per area, one request per ~1.1 s
// (Nominatim's usage policy), cached in memory and in geo-cache.json so restarts don't repeat it. The card then shows an
// approximate "~N km" (rounded position, no token, no road routing).
const GEO_CACHE_FILE = path.join(__dirname, 'geo-cache.json');
const _geoCache = new Map(); // key -> { c:{lat,lng}|null, t }
try { Object.entries(JSON.parse(fs.readFileSync(GEO_CACHE_FILE, 'utf8'))).forEach(([k, v]) => _geoCache.set(k, v)); } catch (_) {}
let _geoSaveTimer = null;
function _geoSaveSoon() { if (_geoSaveTimer) return; _geoSaveTimer = setTimeout(() => { _geoSaveTimer = null; try { fs.writeFileSync(GEO_CACHE_FILE, JSON.stringify(Object.fromEntries(_geoCache))); } catch (_) {} }, 2000); }
function geoKey(loc) {
  loc = loc || {};
  const area = String(loc.area || '').trim().toLowerCase();
  const city = String(loc.city || 'Bengaluru').trim().toLowerCase();
  const pin = String(loc.pincode || '').trim();
  if (!area && !pin) return '';
  return 'v2|' + area + '|' + city + '|' + pin; // "v2": ignores earlier, less strict lookups already stored in geo-cache.json
}
const _geoQueue = []; let _geoRunning = false; const _geoFailUntil = new Map();
function _geoEnqueue(key, loc) { if (!_geoQueue.some(x => x.key === key)) _geoQueue.push({ key, loc }); if (!_geoRunning) _geoRun(); }
async function _geoRun() {
  _geoRunning = true;
  while (_geoQueue.length) {
    const { key, loc } = _geoQueue.shift();
    try {
      const blr = !loc.city || /bengaluru|bangalore/i.test(String(loc.city));
      const variants = [];
      if (loc.area && loc.pincode) variants.push([loc.area, loc.pincode, loc.city || 'Bengaluru', 'Karnataka', 'India']);
      if (loc.area) variants.push([loc.area, loc.city || 'Bengaluru', 'Karnataka', 'India']);
      if (loc.pincode) variants.push([loc.pincode, loc.city || 'Bengaluru', 'Karnataka', 'India']);
      let c = null, ok = false;
      for (const v of variants) {
        const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 6000);
        const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=in&q=' + encodeURIComponent(v.join(', '))
          + (blr ? '&viewbox=77.35,13.25,77.85,12.70&bounded=1' : ''); // Bengaluru listings: only accept matches inside the city box
        const r = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': 'HomeLoop/1.0 (property listings distance)', 'Accept-Language': 'en' } });
        clearTimeout(to);
        if (!r.ok) { ok = false; break; }
        ok = true;
        const j = await r.json();
        if (Array.isArray(j) && j[0] && isFinite(parseFloat(j[0].lat))) { c = { lat: parseFloat(j[0].lat), lng: parseFloat(j[0].lon) }; break; }
        await new Promise(res => setTimeout(res, 1100)); // stay under 1 request/second
      }
      if (ok) { _geoCache.set(key, { c, t: Date.now() }); _geoSaveSoon(); } else { _geoFailUntil.set(key, Date.now() + 5 * 60 * 1000); }
    } catch (_) { _geoFailUntil.set(key, Date.now() + 5 * 60 * 1000); }
    await new Promise(res => setTimeout(res, 1100));
  }
  _geoRunning = false;
}
// Queue every area that still lacks a position; wait briefly (max ~3 s) so the first response already has the first few.
async function warmGeo(docs) {
  const wait = [];
  const seen = new Set();
  (docs || []).forEach(d => {
    const loc = d && d.location; if (!loc || listingCoordsFromLoc(loc)) return;
    const key = geoKey(loc); if (!key || seen.has(key)) return; seen.add(key);
    const hit = _geoCache.get(key);
    if (hit && (hit.c || Date.now() - hit.t < 7 * 24 * 3600 * 1000)) return;
    if ((_geoFailUntil.get(key) || 0) > Date.now()) return;
    _geoEnqueue(key, { area: loc.area, city: loc.city, pincode: loc.pincode });
    wait.push(key);
  });
  if (!wait.length) return;
  const t0 = Date.now();
  while (Date.now() - t0 < 3000 && wait.some(k => !_geoCache.has(k))) await new Promise(res => setTimeout(res, 150));
}
function areaCoordsFromCache(loc) { const h = _geoCache.get(geoKey(loc)); return h && h.c ? h.c : null; }
// Position for a card: { lat, lng, exact } — exact from link/lat/lng, otherwise the area centre (exact:false).
function resolveDocPosition(doc) {
  const c = listingCoordsFromLoc(doc && doc.location);
  if (c) return { lat: c.lat, lng: c.lng, exact: true };
  const a = areaCoordsFromCache(doc && doc.location);
  return a ? { lat: a.lat, lng: a.lng, exact: false } : null;
}
function listingCoordsFromLoc(loc) {
  loc = loc || {};
  const lk = String(loc.currentLocationLink || '').trim();
  if (/^https?:\/\//i.test(lk)) {
    const c = coordsFromMapUrl(lk) || (SHORT_MAP_RE.test(lk) && _shortLinkCache.get(lk) && _shortLinkCache.get(lk).c) || null;
    if (c) return c;
  }
  const la = parseFloat(loc.lat), ln = parseFloat(loc.lng);
  if (!isNaN(la) && !isNaN(ln) && (la !== 0 || ln !== 0)) return { lat: la, lng: ln };
  return null;
}
const roadDistanceLimiter = rateLimit({
  windowMs: 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many requests. Please try again later.' }
});
app.post('/api/properties/road-distance', roadDistanceLimiter, attachUserIfPresent, async (req, res) => {
  try {
    const uLat = Number(req.body && req.body.lat), uLng = Number(req.body && req.body.lng);
    if (!isFinite(uLat) || !isFinite(uLng) || Math.abs(uLat) > 90 || Math.abs(uLng) > 180) return res.status(400).json({ message: 'Invalid position' });
    // Only listings the viewer's own list response marked as contact-public carry a valid token (signed per listing + viewer).
    const ids = [...new Set((Array.isArray(req.body.items) ? req.body.items : [])
      .filter(it => it && typeof it.id === 'string' && typeof it.tok === 'string' && mongoose.isValidObjectId(it.id) && it.tok === distToken(it.id, req.userId))
      .map(it => it.id))].slice(0, 60);
    if (!ids.length || typeof fetch !== 'function') return res.json({ distances: {} });
    const cellKey = uLat.toFixed(4) + ',' + uLng.toFixed(4); // ~11 m
    const out = {}; const now = Date.now(); const todo = [];
    ids.forEach(id => { const c = _roadCache.get(cellKey + '|' + id); if (c && now - c.t < ROAD_CACHE_TTL) { if (c.km != null) out[id] = c.km; } else todo.push(id); });
    if (todo.length) {
      // Same public-visibility rules as GET /api/properties: never reveal anything about hidden/booked/blocked listings.
      const filter = { _id: { $in: todo }, booked: { $ne: true }, blocked: { $ne: true },
        $or: [{ verified: true }, { 'basic.listedBy': 'Agent', 'basic.status': { $ne: 'PG' } }] };
      const arrays = await Promise.all(LISTING_MODEL_LIST.map(M => M.find(filter).select('location.lat location.lng location.currentLocationLink').lean()));
      await warmShortLinks(arrays.flat());
      const pts = arrays.flat().map(d => ({ id: String(d._id), c: listingCoordsFromLoc(d.location) })).filter(x => x.c);
      for (let i = 0; i < pts.length; i += 90) {
        const chunk = pts.slice(i, i + 90);
        const coords = [uLng + ',' + uLat].concat(chunk.map(x => x.c.lng + ',' + x.c.lat)).join(';');
        const url = ROUTING_BASE_URL + '/table/v1/driving/' + coords + '?sources=0&annotations=distance';
        const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 8000);
        try {
          const r = await fetch(url, { signal: ac.signal });
          const j = r.ok ? await r.json() : null;
          const row = j && j.code === 'Ok' && j.distances && j.distances[0];
          if (row) chunk.forEach((x, k) => {
            const m = row[k + 1];
            const km = (typeof m === 'number' && isFinite(m)) ? Math.round(m / 100) / 10 : null; // route length, 0.1 km resolution
            _roadCache.set(cellKey + '|' + x.id, { km, t: now });
            if (km != null) out[x.id] = km;
          });
        } catch (_) { /* routing service down/slow → frontend keeps the straight-line estimate */ }
        finally { clearTimeout(to); }
      }
      if (_roadCache.size > 20000) _roadCache.clear();
    }
    res.json({ distances: out });
  } catch (err) {
    console.error('road-distance error:', err.message);
    res.status(500).json({ message: 'Could not compute distances' });
  }
});

const viewLimiter = rateLimit({
  windowMs: 60 * 1000, max: 60,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many requests. Please try again later.' }
});

app.post('/api/properties/:id/view', viewLimiter, attachUserIfPresent, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid property id' });
    }

    // Guests count too: a logged-out visitor is deduped by device fingerprint
    // (visitorFingerprint(req) — same device-signature/IP+UA fallback used by
    // /api/stats/visit), so re-opening the same listing from the same device
    // doesn't re-inflate the count, but a genuinely new guest visit does. A
    // logged-in user is instead deduped by their account, so the same person
    // opening this listing from a second browser/device/incognito window
    // still counts as just the one view already on file for them, matching
    // PropertyViewer's one-row-per-user list below exactly.
    // Agent accounts (HomeLoop employees) browse listings as part of their job: their opens must
    // never raise the view count, today's total, or show up in the "Viewed by" list. Return the
    // current count untouched.
    if (req.userId) {
      const _vu = await User.findById(req.userId).select('accountType').lean();
      if (_vu && _vu.accountType === 'agent') {
        let _cur = null;
        for (const M of LISTING_MODEL_LIST) { _cur = await M.findById(req.params.id).select('views').lean(); if (_cur) break; }
        if (!_cur) return res.status(404).json({ message: 'Property not found' });
        return res.json({ views: _cur.views || 0 });
      }
    }

    const fingerprint = req.userId ? `user:${req.userId}` : visitorFingerprint(req);
    if (req.userId) linkVisitorToUser(req, req.userId); // fire-and-forget: tag this device's visitor record with the account

    // Try to claim this (propertyId, fingerprint) pair. The unique index
    // rejects a repeat with E11000 — that's how we know this person has
    // already been counted for this listing, on any device.
    let isNewView = true;
    try {
      await PropertyView.create({ propertyId: req.params.id, fingerprint });
    } catch (err) {
      if (err && err.code === 11000) {
        isNewView = false;
      } else {
        throw err;
      }
    }

    let updated = null;
    for (const M of LISTING_MODEL_LIST) {
      updated = isNewView
        ? await M.findByIdAndUpdate(req.params.id, { $inc: { views: 1 } }, { new: true })
        : await M.findById(req.params.id);
      if (updated) break;
    }
    if (!updated) return res.status(404).json({ message: 'Property not found' });

    // Same dedup as the per-listing `views` counter above — only a genuinely
    // new view bumps today's total, so this lines up with the "Views" column
    // and its reset buttons rather than counting repeat page loads.
    if (isNewView) await bumpDailyStat('propertyView');

    // Record/refresh this as a named view for the "viewed by" list — only for
    // logged-in users, since a guest has no identity to attach. Upserted on
    // (propertyId, userId) so repeat views by the same user don't pile up
    // duplicate rows — each user appears once, with their name/photo and
    // lastViewedAt kept current. Best-effort: a failure here must never
    // break the (already-recorded) numeric view count above.
    if (req.userId) {
      try {
        const viewer = await User.findById(req.userId).select('name profilePhoto accountType').lean();
        if (viewer) {
          // findOneAndUpdate returns the PRE-update doc by default, so `prev` tells us when this
          // user last opened this listing — used below to count a first view of the day.
          const doUpsert = () => PropertyViewer.findOneAndUpdate(
            { propertyId: req.params.id, userId: req.userId },
            {
              $set: {
                userName: viewer.name || '',
                userPhoto: viewer.profilePhoto || '',
                userAccountType: (ACCT_OWNER_SIDE.includes(viewer.accountType)) ? 'owner' : 'customer',
                lastViewedAt: new Date(),
              },
              $setOnInsert: { firstViewedAt: new Date() },
            },
            { upsert: true }
          );
          let prev = null;
          try {
            prev = await doUpsert();
          } catch (e) {
            // Two requests from the same user racing each other can both try to
            // insert; the unique index rejects the loser with E11000. The row
            // now exists, so just retry once as a plain update — never a 2nd row.
            if (e && e.code === 11000) prev = await doUpsert(); else throw e;
          }
          // A repeat view (already counted in the all-time `views`) still counts toward TODAY's
          // total the first time this user opens this listing on a given day, so the daily
          // number matches the "Today's property views" popup (which lists by last-viewed date).
          if (!isNewView && (!prev || !prev.lastViewedAt || dateStrInTz(new Date(prev.lastViewedAt)) !== todayStr())) {
            await bumpDailyStat('propertyView');
          }
        }
      } catch (viewerErr) {
        console.error('PropertyViewer upsert error:', viewerErr.message);
      }
    }

    res.json({ views: updated.views });
  } catch (err) {
    console.error('POST /api/properties/:id/view error:', err);
    res.status(500).json({ message: 'Error recording view' });
  }
});

// ── GET /api/properties/:id/viewers ("viewed by" modal) ──
// Returns the named list of logged-in users who've viewed this listing (most
// recent first). Guest/anonymous views are not represented here (see
// PropertyViewer above) — only the overall count on the property document
// includes those. Open to guests as well as logged-in visitors — browsing
// listings and the "Viewed by" list are both login-free (see the dismissible
// auth prompt in index.html's INIT block).
// With logged-out visitors no longer counted in POST /view above, a "guest"
// entry here only ever means a view recorded before that change shipped —
// there is no path to a new one from this point on.
app.get('/api/properties/:id/viewers', attachUserIfPresent, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid property id' });
    }
    // AGENT accounts (HomeLoop employees), and owner/pg/builder/broker accounts with admin Public call on (own listings only), also get each viewer's mobile number so they can call them.
    // Everyone else (guests, tenants, owners) gets exactly the same response as before — no numbers.
    let _isAgent = false;
    if (req.userId) {
      const _me = await User.findById(req.userId).select('accountType publicCall').lean();
      // Agents always; owner-side accounts (owner / pg / builder / broker) only when admin enabled Public call for them.
      if (_me && _me.accountType === 'agent') {
        _isAgent = true;
      } else if (_me && _me.publicCall === true && ACCT_OWNER_SIDE.includes(_me.accountType)) {
        // Only for THEIR OWN listing (userId match, or their mobile as owner/alt/agent number).
        const { doc: _own } = await findUserListingById(req.params.id, req.userId, { lean: true });
        _isAgent = !!_own;
      }
    }
    const rawViewers = await PropertyViewer.find({ propertyId: req.params.id })
      .sort({ lastViewedAt: -1 })
      .limit(1000)
      .select('userId userName userPhoto userAccountType firstViewedAt lastViewedAt')
      .lean();

    // Hide agent accounts (HomeLoop employees) from the list — including rows saved before agent views
    // stopped being recorded. Each hidden agent also had at most one counted view, so take it off the total.
    let _agentHidden = 0;
    if (rawViewers.length) {
      const _agentIds = new Set((await User.find({ _id: { $in: [...new Set(rawViewers.map(v => String(v.userId)))] }, accountType: 'agent' }).select('_id').lean()).map(u => String(u._id)));
      if (_agentIds.size) {
        _agentHidden = _agentIds.size;
        for (let i = rawViewers.length - 1; i >= 0; i--) if (_agentIds.has(String(rawViewers[i].userId))) rawViewers.splice(i, 1);
      }
    }

    // Safety net: one entry per user account, no matter what's in the DB.
    // Rows are already newest-first, so the first one seen per user is the latest.
    const seenUsers = new Set();
    const viewers = [];
    for (const v of rawViewers) {
      const key = String(v.userId);
      if (seenUsers.has(key)) continue;
      seenUsers.add(key);
      viewers.push(v);
      if (viewers.length >= 200) break;
    }

    const { doc: property } = await findListingById(req.params.id, { lean: true });
    const totalViews = property ? Math.max(0, (property.views || 0) - _agentHidden) : 0;

    // Agents only: look up the viewers' mobile numbers in ONE query (never stored on PropertyViewer, so a
    // changed number is always current).
    let _mobiles = {};
    if (_isAgent && viewers.length) {
      const _users = await User.find({ _id: { $in: viewers.map(v => v.userId) } }).select('mobile').lean();
      _users.forEach(u => { _mobiles[String(u._id)] = u.mobile || ''; });
    }
    res.set('Cache-Control', _isAgent ? 'private, no-store' : 'no-cache');

    res.json({
      viewers: viewers.map(v => ({
        userId:       String(v.userId),
        name:         v.userName || 'HomeLoop user',
        photo:        v.userPhoto || '',
        // Rows saved before this field existed have no value stored — the
        // schema default ('customer') only applies to new documents, not
        // retroactively, so fall back to it here too.
        accountType:  v.userAccountType === 'owner' ? 'owner' : 'customer',
        firstViewed:  v.firstViewedAt,
        lastViewed:   v.lastViewedAt,
        ...(_isAgent ? { mobile: _mobiles[String(v.userId)] || '' } : {}),
      })),
      namedCount: viewers.length,
      totalViews,
      // Lets the frontend show "+N more anonymous views" instead of implying
      // the named list below is the complete picture.
      unnamedViews: Math.max(0, totalViews - viewers.length),
    });
  } catch (err) {
    console.error('GET /api/properties/:id/viewers error:', err);
    res.status(500).json({ message: 'Error fetching viewers' });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// ── GET /property/:id — server-rendered OG preview + SPA shell ──
// WhatsApp/FB/Google crawlers don't run JS, so a plain fetch of `/` only ever
// sees the generic HomeLoop title/description — never a specific listing's
// photo/price/area, no matter what query string or path was shared. This
// route reads the same index.html served at `/`, swaps in listing-specific
// <title>/description/OG/Twitter tags server-side (so the crawler sees them
// in the initial HTML), then sends it as-is — the page's existing client JS
// still runs identically afterwards and opens the listing modal itself (see
// the path-based deep-link check added to the DOMContentLoaded handler in
// index.html). openWhatsApp() in index.html builds links in this
// `/property/:id` form now instead of the old `?property=` query string;
// old `?property=` links still open the right listing client-side (unchanged
// logic) but won't get a rich preview, since that only happens server-side here.
// Falls back to the untouched generic shell for a bad/unverified/booked id,
// so a stale or malformed link just degrades to the normal homepage instead
// of erroring.
// ────────────────────────────────────────────────────────────────────────────
const INDEX_HTML_PATH = path.join(__dirname, 'public', 'index.html');

// Cached in memory so /property/:id doesn't re-read this ~850KB file from
// disk on every request — it only changes on deploy, so we read it once
// (lazily, on the first request that needs it) and reuse the string after.
let _indexHtmlCache = null;

function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

app.get('/property/:id', async (req, res, next) => {
  let html;
  try {
    if (_indexHtmlCache === null) {
      _indexHtmlCache = await fs.promises.readFile(INDEX_HTML_PATH, 'utf8');
    }
    html = _indexHtmlCache;
  } catch (readErr) {
    console.error('GET /property/:id — could not read index.html:', readErr.message);
    return next(); // let the 404/static handlers deal with it, same as any other unmatched route
  }

  try {
    const { id } = req.params;
    // Rich per-listing OG/Twitter preview injection is disabled — WhatsApp
    // share links should render as plain text + link, not a preview card.
    // The block below (title/description/OG/Twitter tag swap) is kept but
    // never runs; `html` stays as the untouched generic index.html shell,
    // so no crawler-visible listing image/title/description goes out here.
    if (false && mongoose.Types.ObjectId.isValid(id)) {
      // Same public-visibility rule as GET /api/properties: only verified,
      // non-booked listings are eligible for a rich preview.
      const results = await Promise.all(
        LISTING_MODEL_LIST.map(M => M.findOne({ _id: id, verified: true, booked: { $ne: true }, blocked: { $ne: true } }).lean())
      );
      const doc = results.find(Boolean);

      if (doc) {
        const area   = (doc.location && doc.location.area) || 'Bangalore';
        const status = (doc.basic && doc.basic.status) || 'For Rent';
        // doc.property.bhk already stores the full label from the post-form
        // dropdown (e.g. "1 RK", "1 BHK", "2 BHK") — don't re-append " BHK"
        // or it doubles up as "1 BHK BHK".
        const bhk    = (doc.property && doc.property.bhk) ? `${doc.property.bhk} ` : '';
        const type   = (doc.property && doc.property.type)
          ? `${doc.property.type} `
          : (status === 'PG' ? 'PG ' : status === 'Short Stay' ? 'Stay ' : 'Property ');
        const price  = formatPrice((doc.price || {}).rent, status);
        // status is already phrased as "For Rent" for that case, so a bare
        // "for ${status}" reads as "for For Rent" — only prefix "for" when
        // status isn't already leading with it.
        const statusPhrase = /^for\b/i.test(status) ? status : `for ${status}`;

        const title = `${bhk}${type}${statusPhrase} in ${area}, Bangalore \u2013 \u20B9${price} | HomeLoop`;
        // Login is mandatory, so the owner-written description (which can contain phone numbers etc.)
        // is NOT put in the public share preview — only a generic line built from non-sensitive fields.
        const descSource = `${bhk}${type}available ${statusPhrase} in ${area}, Bangalore. Log in to HomeLoop to view photos, price and contact details.`;
        const description = String(descSource).replace(/\s+/g, ' ').trim().slice(0, 200);

        const firstImage = (doc.media && Array.isArray(doc.media.images) && doc.media.images[0]) || '';
        // media.images entries are relative paths served by GET /uploads/:id
        // (e.g. "/uploads/123-abc.webp") — OG needs an absolute URL, so
        // resolve against this request's own host.
        const origin = `${req.protocol}://${req.get('host')}`;
        const imageUrl = firstImage ? `${origin}${firstImage}` : `${origin}/og-default.png`;
        // NOTE: add a real /public/og-default.png (1200x630 recommended) as
        // the fallback preview image for listings with no photos yet — a
        // missing file here just means those previews show no image.
        const pageUrl = `${origin}/property/${id}`;

        const safeTitle = escapeHtmlAttr(title);
        const safeDesc  = escapeHtmlAttr(description);
        const safeImage = escapeHtmlAttr(imageUrl);
        const safeUrl   = escapeHtmlAttr(pageUrl);

        html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${safeTitle}</title>`);
        html = html.replace(/<meta name="description" content="[^"]*"\s*\/?>/i,
          `<meta name="description" content="${safeDesc}" />`);

        const ogTags = `
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDesc}" />
  <meta property="og:image" content="${safeImage}" />
  <meta property="og:url" content="${safeUrl}" />
  <meta property="og:site_name" content="HomeLoop" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDesc}" />
  <meta name="twitter:image" content="${safeImage}" />
</head>`;
        html = html.replace('</head>', ogTags);
      }
      // Unverified/booked/nonexistent id → doc is null, generic shell goes out untouched below.
    }

    // Listing data (price, verified, booked) can change, so don't let a CDN
    // or browser cache a preview that goes stale.
    res.set('Cache-Control', 'no-cache');
    res.send(html);
  } catch (err) {
    console.error('GET /property/:id error:', err);
    res.set('Cache-Control', 'no-cache');
    res.send(html); // still serve the generic shell rather than a hard error page
  }
});

// ── POST /api/visits (Schedule a Visit modal) ──
const visitLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many visit requests. Please try again later.' }
});

app.post('/api/visits', visitLimiter, requireUser, requireVerified, async (req, res) => {
  try {
    const { propertyId, visitorName, visitorPhone, email, note, visitDate, visitTime } = req.body || {};

    if (!propertyId || !mongoose.Types.ObjectId.isValid(propertyId)) {
      return res.status(400).json({ message: 'A valid propertyId is required' });
    }
    if (!visitorName || !String(visitorName).trim()) {
      return res.status(400).json({ message: 'Your name is required' });
    }
    if (!visitorPhone || !String(visitorPhone).trim()) {
      return res.status(400).json({ message: 'Your phone number is required' });
    }
    if (!visitDate || !/^\d{4}-\d{2}-\d{2}$/.test(visitDate)) {
      return res.status(400).json({ message: 'A valid visit date is required' });
    }
    if (!visitTime || !/^\d{2}:\d{2}$/.test(visitTime)) {
      return res.status(400).json({ message: 'A valid visit time is required' });
    }

    const { doc: property, model: propertyModel, type: propertyType } = await findListingById(propertyId, { lean: true });
    if (!property || property.blocked) return res.status(404).json({ message: 'Property not found' });

    // Block a second visit request from the same user for the same property on the
    // same date — regardless of the time slot chosen. A previously cancelled request
    // doesn't count, so the user can still rebook after cancelling.
    if (req.userId) {
      const duplicate = await VisitRequest.findOne({
        userId:     req.userId,
        propertyId,
        visitDate,
        status: { $ne: 'Cancelled' },
      }).lean();
      if (duplicate) {
        return res.status(409).json({ message: 'You already have a visit request for this property on this date. Please choose a different date, or cancel your existing request first.' });
      }
    }

    const visitId = await nextSequenceId('VISIT');

    const visit = await VisitRequest.create({
      visitId,
      propertyId,
      propertyType,
      userId:         req.userId || null,
      userReadableId: req.userReadableId || null, // e.g. USER-000001, for admin readability
      visitorName:  String(visitorName).trim(),
      visitorPhone: String(visitorPhone).trim(),
      email:        email ? String(email).trim().toLowerCase() : '',
      note:         note ? String(note).trim().slice(0, 1000) : '',
      visitDate,
      visitTime,
    });

    // Bump the property's visit-request counter. $inc is atomic, so concurrent
    // requests for the same property can't race and undercount each other.
    const updatedProperty = await propertyModel.findByIdAndUpdate(
      propertyId,
      { $inc: { visitCount: 1 } },
      { new: true, select: 'visitCount' }
    ).lean();

    // Also raise the admin-facing bell notification (separate from the
    // notifyUser call above) — this is what feeds the Appointments tab's
    // "new appointment" alert for admins/sub-admins.
    notifyAdmin({
      type:    'appointment_booked',
      title:   'New appointment requested',
      message: `${String(visitorName).trim()} requested a visit for ${(property.owner && property.owner.propertyName) || 'a property'} on ${visitDate} at ${visitTime}`,
      meta:    { mongoId: String(visit._id), visitId: visit.visitId, propertyCode: property.propertyId || '', userId: req.userId || null },
    }); // fire-and-forget; notifyAdmin swallows its own errors, doesn't block the response

    res.status(201).json({
      message: 'Visit request saved',
      visit,
      visitCount: updatedProperty ? updatedProperty.visitCount : undefined,
    });
  } catch (err) {
    console.error('POST /api/visits error:', err);
    res.status(500).json({ message: 'Error saving visit request' });
  }
});

// ── POST /api/bookings (Book Now modal — Short Stay direct booking) ──
const bookingLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many booking requests. Please try again later.' }
});

app.post('/api/bookings', bookingLimiter, requireUser, requireVerified, async (req, res) => {
  try {
    const { propertyId, guestName, guestPhone, email, note, checkinDate, days, guests } = req.body || {};

    if (!propertyId || !mongoose.Types.ObjectId.isValid(propertyId)) {
      return res.status(400).json({ message: 'A valid propertyId is required' });
    }
    if (!guestName || !String(guestName).trim()) {
      return res.status(400).json({ message: 'Your name is required' });
    }
    if (!guestPhone || !String(guestPhone).trim()) {
      return res.status(400).json({ message: 'Your phone number is required' });
    }
    if (!checkinDate || !/^\d{4}-\d{2}-\d{2}$/.test(checkinDate)) {
      return res.status(400).json({ message: 'A valid check-in date is required' });
    }
    const daysNum = parseInt(days, 10);
    if (!daysNum || daysNum < 1) {
      return res.status(400).json({ message: 'Number of days must be at least 1' });
    }
    const guestsNum = parseInt(guests, 10) || 1;

    const { doc: property, model: propertyModel, type: propertyType } = await findListingById(propertyId, { lean: true });
    if (!property || property.blocked) return res.status(404).json({ message: 'Property not found' });
    if (propertyType !== 'HourlyStay') {
      return res.status(400).json({ message: 'Direct booking is only available for Short Stay listings.' });
    }

    // Block a second booking from the same user for the same property on the
    // same check-in date. A previously cancelled booking doesn't count, so the
    // user can still rebook after cancelling.
    if (req.userId) {
      const duplicate = await BookingRequest.findOne({
        userId:      req.userId,
        propertyId,
        checkinDate,
        status: { $ne: 'Cancelled' },
      }).lean();
      if (duplicate) {
        return res.status(409).json({ message: 'You already have a booking for this property on this check-in date. Please choose a different date, or cancel your existing booking first.' });
      }
    }

    const bookingId = await nextSequenceId('BOOKING');

    const booking = await BookingRequest.create({
      bookingId,
      propertyId,
      propertyType,
      userId:         req.userId || null,
      userReadableId: req.userReadableId || null, // e.g. USER-000001, for admin readability
      guestName:  String(guestName).trim(),
      guestPhone: String(guestPhone).trim(),
      email:      email ? String(email).trim().toLowerCase() : '',
      note:       note ? String(note).trim().slice(0, 1000) : '',
      checkinDate,
      days:   daysNum,
      guests: guestsNum,
    });

    // Bump the property's booking counter. $inc is atomic, so concurrent
    // requests for the same property can't race and undercount each other.
    const updatedProperty = await propertyModel.findByIdAndUpdate(
      propertyId,
      { $inc: { bookingCount: 1 } },
      { new: true, select: 'bookingCount' }
    ).lean();

    res.status(201).json({
      message: 'Booking confirmed',
      booking,
      bookingCount: updatedProperty ? updatedProperty.bookingCount : undefined,
    });
  } catch (err) {
    console.error('POST /api/bookings error:', err);
    res.status(500).json({ message: 'Error saving booking' });
  }
});

// ── GET /api/user/my-visits (visit requests the logged-in user has made) ──
app.get('/api/user/my-visits', requireUser, async (req, res) => {
  try {
    const docs = await VisitRequest.find({ userId: req.userId })
      .sort({ createdAt: -1 })
      .populate('propertyId', 'owner.propertyName location.area')
      .lean();
    res.json({ visits: docs });
  } catch (err) {
    console.error('GET /api/user/my-visits error:', err);
    res.status(500).json({ message: 'Error fetching your visit requests' });
  }
});

// ── GET /api/user/notifications (logged-in user's notification feed) ──
app.get('/api/user/notifications', requireUser, async (req, res) => {
  try {
    // Read notifications are no longer kept: this also sweeps up any that were
    // marked read before deletion-on-read existed.
    await Notification.deleteMany({ userId: req.userId, read: true });
    const notifications = await Notification.find({ userId: req.userId })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    const unreadCount = await Notification.countDocuments({ userId: req.userId, read: false });
    res.json({ notifications, unreadCount });
  } catch (err) {
    console.error('GET /api/user/notifications error:', err);
    res.status(500).json({ message: 'Error fetching notifications' });
  }
});

// ── GET /api/user/notifications/unread-count (lightweight — polled for the nav badge) ──
app.get('/api/user/notifications/unread-count', requireUser, async (req, res) => {
  try {
    const unreadCount = await Notification.countDocuments({ userId: req.userId, read: false });
    res.json({ unreadCount });
  } catch (err) {
    console.error('GET /api/user/notifications/unread-count error:', err);
    res.status(500).json({ message: 'Error fetching unread count' });
  }
});

// ── PATCH /api/user/notifications/:id/read (marks a single notification as read — and deletes it) ──
// Once a notification has been read it has served its purpose, so it is removed
// from the database instead of being kept with read:true.
app.patch('/api/user/notifications/:id/read', requireUser, async (req, res) => {
  try {
    const notif = await Notification.findOneAndDelete({ _id: req.params.id, userId: req.userId });
    if (!notif) return res.status(404).json({ message: 'Notification not found' });
    res.json({ message: 'Marked as read and deleted' });
  } catch (err) {
    console.error('PATCH /api/user/notifications/:id/read error:', err);
    res.status(500).json({ message: 'Error marking notification as read' });
  }
});

// ── PATCH /api/user/notifications/read-all (marks every notification as read — and deletes them) ──
app.patch('/api/user/notifications/read-all', requireUser, async (req, res) => {
  try {
    await Notification.deleteMany({ userId: req.userId });
    res.json({ message: 'All notifications marked as read and deleted' });
  } catch (err) {
    console.error('PATCH /api/user/notifications/read-all error:', err);
    res.status(500).json({ message: 'Error marking notifications as read' });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// ── USER-OWNED LISTINGS ──
// These three routes are the only way a regular (non-admin) user can read,
// edit, or delete listings tied to their own account. Every query below
// filters by { _id, userId: req.userId } together — never by _id alone — so
// a user can only ever touch a property that has THEIR userId stamped on it.
// Listings posted while logged out (userId: null) are not user-editable by
// anyone; only the admin panel can manage those.
// ────────────────────────────────────────────────────────────────────────────

// ── GET /api/user/my-listings ──
app.get('/api/user/my-listings', requireUser, async (req, res) => {
  try {
    const ownershipFilter = await getUserOwnershipFilter(req.userId);
    const docArrays = await Promise.all(LISTING_MODEL_LIST.map(M => M.find(ownershipFilter).lean()));
    const docs = docArrays.flat().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const mapped = docs.map(doc => {
      const { bookingDetails, ...rest } = doc; // admin-only booking record — never shown in user-facing UI
      return {
        ...rest,
        id:           String(doc._id),
        bookedOn:     (bookingDetails && bookingDetails.bookedOn) || null, // plain date only (bookingDetails itself stays private)
        bookedByUs:   !!(bookingDetails && bookingDetails.tenantId), // booked through us = admin saved booking details with a tenant (flag only; the record stays private)
        displayPrice: formatPrice((doc.price || {}).rent, (doc.basic || {}).status),
      };
    });

    res.json({ properties: mapped, total: mapped.length });
  } catch (err) {
    console.error('GET /api/user/my-listings error:', err);
    res.status(500).json({ message: 'Error fetching your listings' });
  }
});

// ── PUT /api/user/listings/:id (edit a listing the user owns) ──
app.put('/api/user/listings/:id', listingWriteLimiter, requireUser, requireAgent, async (req, res) => {
  try {
    const { doc: prop, model: currentModel } = await findUserListingById(req.params.id, req.userId);
    if (!prop) return res.status(404).json({ message: 'Listing not found, or you do not have permission to edit it' });

    const body = req.body || {};
    const fields = NESTED_SECTIONS.reduce((acc, k) => {
      acc[k] = (body[k] && typeof body[k] === 'object') ? body[k] : {};
      return acc;
    }, {});

    // Broker accounts stay locked to 'Broker' on edit; owners can change it.
    // Agents (employees) edit other people's listings too: their account type must NOT overwrite listedBy, and they may change it to Owner / Broker / Builder / Agent.
    if (body.basic && typeof body.basic === 'object') { const _lb = await requiredListedBy(req.userId); if (_lb === 'Agent') { if (!['Owner', 'Broker', 'Builder', 'Agent'].includes(fields.basic.listedBy)) delete fields.basic.listedBy; /* agent accounts may change "Listed by" to any valid value */ } else if (_lb) fields.basic.listedBy = _lb; if (fields.basic.listedBy === 'Builder') fields.basic.status = 'For Sale'; /* Builder listings are always Sell */ }

    // Only validate/apply sections the client actually sent something for,
    // so a partial edit (e.g. just price) doesn't get wiped by empty objects.
    const sentSections = NESTED_SECTIONS.filter(k => body[k] && typeof body[k] === 'object');
    const fieldsForValidation = {};
    for (const k of sentSections) fieldsForValidation[k] = fields[k];
    const validationError = validatePropertyFields(fieldsForValidation);
    if (validationError) return res.status(400).json({ message: validationError });

    // pg / shortStay are always sent in full by the form on every submit
    // (create or edit) — there's no partial-field editing UI for them like
    // there is for, say, price or amenities. So for these two, replace the
    // section outright rather than merging over the existing stored object.
    // This is what actually drops stale/legacy keys (e.g. old mealCost/beds/
    // pets values on older PG listings) the next time the owner saves an edit,
    // instead of carrying them forward forever via Object.assign.
    const FULL_REPLACE_SECTIONS = new Set(['pg', 'shortStay']);
    for (const section of sentSections) {
      prop[section] = FULL_REPLACE_SECTIONS.has(section)
        ? fields[section]
        : Object.assign({}, prop[section]?.toObject ? prop[section].toObject() : prop[section], fields[section]);
    }

    // property/terms/rules are Rent/Lease concepts, not PG ones — if this
    // listing is (or is being changed into) a PG, drop all three so no
    // duplicate/stale data lingers alongside `pg`, which already carries
    // everything the PG form collects. Short Stay doesn't collect
    // terms.notice or rules.nonVeg either, so drop just those two for it.
    const effectiveStatus = (fields.basic && fields.basic.status) || (prop.basic || {}).status;
    if (effectiveStatus === 'PG') {
      prop.property = undefined;
      prop.terms = undefined;
      prop.rules = undefined;
    } else if (effectiveStatus === 'Short Stay') {
      prop.terms = undefined;
      prop.rules = undefined;
    }

    const effectiveListedBy = (fields.basic && fields.basic.listedBy) || (prop.basic || {}).listedBy;
    if (effectiveListedBy !== 'Broker' && effectiveListedBy !== 'Agent' && prop.price) { // brokerage applies to Broker and Agent listings
      prop.price.brokerage = undefined;
      prop.price.brokerageAmount = undefined;
    }

    const savedDoc = await moveListingIfNeeded(prop, currentModel);
    const saved = savedDoc.toObject();
    saved.displayPrice = formatPrice((saved.price || {}).rent, (saved.basic || {}).status);

    res.json({ message: 'Listing updated successfully', property: saved });
  } catch (err) {
    console.error('PUT /api/user/listings/:id error:', err);
    res.status(500).json({ message: 'Error updating listing' });
  }
});

// ── PATCH /api/user/owners/name (agents only: rename the owner on a set of listings) ──
// Body: { ids: [listingId, ...], name }. The agent's owner list groups listings by owner mobile
// number; this sets owner.name on every listing in that group so the name is consistent everywhere.
app.patch('/api/user/owners/name', listingWriteLimiter, requireUser, requireAgent, async (req, res) => {
  try {
    const name = String((req.body || {}).name || '').replace(/\s+/g, ' ').trim();
    const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.filter(id => mongoose.Types.ObjectId.isValid(id)).slice(0, 500) : [];
    if (name.length < 2 || name.length > 80) return res.status(400).json({ message: 'Owner name must be 2–80 characters.' });
    if (!ids.length) return res.status(400).json({ message: 'No listings given.' });
    let updated = 0;
    for (const M of LISTING_MODEL_LIST) {
      const r = await M.updateMany({ _id: { $in: ids } }, { $set: { 'owner.name': name } });
      updated += (r && (r.modifiedCount != null ? r.modifiedCount : r.nModified)) || 0;
    }
    res.json({ message: 'Owner name updated', name, updated });
  } catch (err) {
    console.error('PATCH /api/user/owners/name error:', err);
    res.status(500).json({ message: 'Error updating owner name' });
  }
});

// ── PATCH /api/user/listings/:id/booked (owner: toggle booked flag on their own listing) ──
// Mirrors the admin booked toggle (admin.js), but scoped to the requesting
// owner — findOneAndUpdate is always filtered by { _id, userId } together so
// an owner can never flip this for a listing that isn't theirs. Once true,
// the listing is excluded from GET /api/properties (booked: { $ne: true }
// filter there) and disappears from the public site, same as the admin toggle.
app.patch('/api/user/listings/:id/booked', listingWriteLimiter, requireUser, requireAgent, async (req, res) => {
  try {
    const { booked } = req.body || {};
    if (typeof booked !== 'boolean') {
      return res.status(400).json({ message: 'booked must be a boolean' });
    }
    const ownershipFilter = await getUserOwnershipFilter(req.userId);
    let updated = null;
    for (const M of LISTING_MODEL_LIST) {
      updated = await M.findOneAndUpdate({ _id: req.params.id, ...ownershipFilter }, { booked, bookedAt: booked ? new Date() : null }, { new: true });
      if (updated) break;
    }
    if (!updated) return res.status(404).json({ message: 'Listing not found, or you do not have permission to update it' });
    res.json({ message: 'Booked status updated', booked: updated.booked });
  } catch (err) {
    console.error('PATCH /api/user/listings/:id/booked error:', err);
    res.status(500).json({ message: 'Error updating booked status' });
  }
});

// ── Agent: verify / unverify ANY listing straight from the property view ──
// Same effect as the admin panel's PATCH /api/properties/:id/verified (flips Property.verified,
// which removes the "Yet to verify" tag and notifies the owner on false → true), but open to
// AGENT accounts only (requireAgent). The WhatsApp message to the owner is built and opened on
// the client (wa.me link), so nothing extra is needed here.
app.patch('/api/user/listings/:id/verified', listingWriteLimiter, requireUser, requireAgent, async (req, res) => {
  try {
    const { verified } = req.body || {};
    if (typeof verified !== 'boolean') {
      return res.status(400).json({ message: 'verified must be a boolean' });
    }
    const before = await findListingById(req.params.id, { lean: true });
    if (!before.doc) return res.status(404).json({ message: 'Listing not found' });
    const prop = await updateListingById(req.params.id, { verified }, { new: true });
    if (!prop) return res.status(404).json({ message: 'Listing not found' });

    if (verified === true && !before.doc.verified && prop.userId) {
      await notifyUser(prop.userId, {
        type: 'property_verified',
        title: 'Listing verified',
        message: `Your ${prop.basic.status} listing "${prop.owner.propertyName}" in ${prop.location.area} is now verified \u2014 the Unverified tag has been removed from it.`,
        meta: { propertyId: prop.propertyId, mongoId: String(prop._id) },
      });
    }
    res.json({ message: 'Verified status updated', verified: !!prop.verified });
  } catch (err) {
    console.error('PATCH /api/user/listings/:id/verified error:', err);
    res.status(500).json({ message: 'Error updating verified status' });
  }
});

// ── Agent: promote / un-promote ANY listing, and set its Promoted Priority, from the property view ──
// Same effect as the admin panel's PATCH /api/properties/:id/promoted and /promoted-priority,
// open to AGENT accounts only (requireAgent). Un-promoting clears the priority position.
app.patch('/api/user/listings/:id/promoted', listingWriteLimiter, requireUser, requireAgent, async (req, res) => {
  try {
    const { promoted } = req.body || {};
    if (typeof promoted !== 'boolean') {
      return res.status(400).json({ message: 'promoted must be a boolean' });
    }
    const prop = await updateListingById(req.params.id, promoted ? { promoted } : { promoted, promotedPriority: 0 }, { new: true });
    if (!prop) return res.status(404).json({ message: 'Listing not found' });
    res.json({ message: 'Promoted status updated', promoted: !!prop.promoted, promotedPriority: prop.promotedPriority != null ? prop.promotedPriority : 0 });
  } catch (err) {
    console.error('PATCH /api/user/listings/:id/promoted error:', err);
    res.status(500).json({ message: 'Error updating promoted status' });
  }
});

app.patch('/api/user/listings/:id/promoted-priority', listingWriteLimiter, requireUser, requireAgent, async (req, res) => {
  try {
    const { promotedPriority } = req.body || {};
    if (typeof promotedPriority !== 'number' || !Number.isInteger(promotedPriority) || promotedPriority < 0) {
      return res.status(400).json({ message: 'Priority must be a whole number, 0 or higher (0 = unranked, 1 = first place)' });
    }
    // Two promoted listings can't share a position (0 = unranked is exempt).
    if (promotedPriority > 0) {
      const clashes = await Promise.all(LISTING_MODEL_LIST.map(M =>
        M.findOne({ promoted: true, promotedPriority, _id: { $ne: req.params.id } }).select('propertyId').lean()));
      const clash = clashes.find(Boolean);
      if (clash) return res.status(409).json({ message: `Position ${promotedPriority} is already used by ${clash.propertyId || 'another listing'}. Choose a different position.` });
    }
    const prop = await updateListingById(req.params.id, { promotedPriority }, { new: true });
    if (!prop) return res.status(404).json({ message: 'Listing not found' });
    res.json({ message: 'Promoted position updated', promotedPriority: prop.promotedPriority });
  } catch (err) {
    console.error('PATCH /api/user/listings/:id/promoted-priority error:', err);
    res.status(500).json({ message: 'Error updating promoted position' });
  }
});

// Deleting listings is disabled for every user account (owner, broker, agent, builder).
// Only the admin panel (admin.js) can remove a listing.
app.delete('/api/user/listings/:id', requireUser, (req, res) => {
  res.status(403).json({ message: 'Listings cannot be deleted. Please contact support.' });
});

const reviewSchema = new mongoose.Schema({
  userId:      { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  userKey:     { type: String, required: true, index: true },
  userName:    { type: String, required: true },
  userPhoto:   { type: String, trim: true, default: '' },
  accountType: { type: String, enum: ['customer', 'owner', 'pg', 'broker', 'agent', 'builder'], default: 'customer' },
  rating:      { type: Number, required: true, min: 1, max: 5 },
  text:        { type: String, required: true, maxlength: 500 },
  createdAt:   { type: Date, default: Date.now }
});

const Review = mongoose.model('Review', reviewSchema);

// GET /api/reviews?page=1&limit=10
// Public — no auth required to read reviews.
app.get('/api/reviews', async (req, res) => {
  try {
    const page  = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 50);
    const skip  = (page - 1) * limit;

    const [reviews, total, avgResult, starBuckets] = await Promise.all([
      // userKey is the reviewer's login session key — never send it to the public.
      Review.find({}).select('-userKey').sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Review.countDocuments({}),
      Review.aggregate([{ $group: { _id: null, avg: { $avg: '$rating' } } }]),
      Review.aggregate([{ $group: { _id: '$rating', count: { $sum: 1 } } }])
    ]);

    const ratingCounts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    starBuckets.forEach(b => { if (ratingCounts[b._id] !== undefined) ratingCounts[b._id] = b.count; });

    res.json({
      reviews,
      total,
      avgRating: avgResult[0]?.avg || 0,
      ratingCounts
    });
  } catch (err) {
    console.error('GET /api/reviews error:', err.message);
    res.status(500).json({ error: 'Could not load reviews' });
  }
});

// GET /api/reviews/mine — tells the client whether the logged-in user has
// already posted a review, so the form can be hidden/shown correctly on load
// (not just right after a successful submit in the same session).
app.get('/api/reviews/mine', async (req, res) => {
  try {
    const userKey = req.headers['x-user-key'];
    if (!userKey) return res.json({ hasReviewed: false });

    const userId = await getUserIdFromSession(userKey);
    if (!userId) return res.json({ hasReviewed: false });

    const existing = await Review.findOne({ userId }).lean();
    res.json({ hasReviewed: !!existing, review: existing || null });
  } catch (err) {
    console.error('GET /api/reviews/mine error:', err.message);
    res.status(500).json({ error: 'Could not check review status' });
  }
});

// Rate limiter for review submission — the one-review-per-user check below
// already stops repeat spam from the same account, but this caps attempts
// (e.g. account-cycling) the same way every other write route here does.
const reviewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many review submissions. Please try again later.' }
});

// Same cadence as reviewLimiter, separate bucket — honest reviews are a
// distinct collection/feature from the star reviews above.
const honestReviewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many submissions. Please try again later.' }
});

// POST /api/reviews — requires a logged-in user (x-user-key header).
// Mirrors the same auth pattern used by your other /api/user/... routes.
app.post('/api/reviews', reviewLimiter, async (req, res) => {
  try {
    const userKey = req.headers['x-user-key'];
    if (!userKey) return res.status(401).json({ error: 'Please log in to leave a review' });

    const userId = await getUserIdFromSession(userKey);
    if (!userId) return res.status(401).json({ error: 'Invalid or expired session' });

    const user = await User.findById(userId);
    if (!user) return res.status(401).json({ error: 'Invalid or expired session' });

    if (!user.isVerified) {
      return res.status(403).json({
        code: 'NOT_VERIFIED',
        error: 'Your account is pending admin verification. Please wait for confirmation before posting anything.',
      });
    }

    const rating = Number(req.body.rating);
    const text = (req.body.text || '').trim();
    if (!rating || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Rating must be between 1 and 5' });
    }
    if (!text || text.length > 500) {
      return res.status(400).json({ error: 'Review text must be 1–500 characters' });
    }

    const existing = await Review.findOne({ userId: user._id });
    if (existing) {
      return res.status(409).json({ error: 'You have already posted a review' });
    }

    const review = await Review.create({
      userId: user._id,
      userKey,
      userName: user.name || 'HomeLoop user',
      userPhoto: user.profilePhoto || '',
      accountType: user.accountType || 'customer',
      rating,
      text
    });

    notifyAdmin({
      type:    'review_posted',
      title:   'New review posted',
      message: `${user.name || 'A user'} left a ${rating}★ review`,
      meta:    { mongoId: String(review._id), userId: String(user._id) },
    }); // fire-and-forget; notifyAdmin swallows its own errors, doesn't block the response

    res.status(201).json({ review });
  } catch (err) {
    console.error('POST /api/reviews error:', err.message);
    res.status(500).json({ error: 'Could not save review' });
  }
});

// ── Honest Reviews (video testimonials shown as a "Shorts" style row) ──
// Two ways cards get in here, both go live immediately (no manage/approve
// UI exists on the site yet):
//  1) Admin adds one directly via POST /api/honest-reviews.
//  2) A logged-in user submits their own YouTube link via
//     POST /api/honest-reviews/submit.
// The `status` field (pending/approved/rejected) and the admin-only
// /api/honest-reviews/all, PUT, DELETE routes are kept so a moderation
// step can be reintroduced later without a schema change.
const honestReviewSchema = new mongoose.Schema({
  videoUrl:  { type: String, required: true },       // real YouTube/video link opened on click
  thumbUrl:  { type: String, required: true },        // thumbnail image shown on the card
  caption:   { type: String, required: true, maxlength: 120 },  // overlay text on the thumbnail
  title:     { type: String, required: true, maxlength: 120 }, // e.g. "Priya & Rohan — 2BHK in Indiranagar"
  meta:      { type: String, default: '', maxlength: 80 },     // e.g. "Moved in April 2026"
  verifiedLabel: { type: String, default: 'Verified tenant' },
  order:     { type: Number, default: 0 },             // lower shows first
  active:    { type: Boolean, default: true },
  status:    { type: String, enum: ['pending', 'approved', 'rejected'], default: 'approved', index: true },
  userId:    { type: mongoose.Schema.Types.ObjectId, default: null },   // set only for user-submitted videos
  userName:  { type: String, default: '' },
  createdAt: { type: Date, default: Date.now }
});

const HonestReview = mongoose.model('HonestReview', honestReviewSchema);

// Pulls the video ID out of the common YouTube URL shapes so we can build a
// thumbnail automatically for user submissions (they won't have one to give
// us). Returns null if the link isn't a YouTube URL we recognize.
function extractYouTubeId(url) {
  try {
    const u = new URL(String(url).trim());
    const host = u.hostname.replace(/^www\./, '');
    if (host === 'youtu.be') return u.pathname.slice(1).split('/')[0] || null;
    if (host === 'youtube.com' || host === 'm.youtube.com') {
      if (u.pathname === '/watch') return u.searchParams.get('v');
      const shortsMatch = u.pathname.match(/^\/shorts\/([^/?]+)/);
      if (shortsMatch) return shortsMatch[1];
      const embedMatch = u.pathname.match(/^\/embed\/([^/?]+)/);
      if (embedMatch) return embedMatch[1];
    }
    return null;
  } catch {
    return null;
  }
}

// GET /api/honest-reviews — public, powers the homepage video row.
// Only approved + active cards are ever shown to regular visitors.
app.get('/api/honest-reviews', attachUserIfPresent, async (req, res) => {
  try {
    const reviews = await HonestReview.find({ active: true, status: 'approved' })
      .sort({ order: 1, createdAt: -1 })
      .lean();
    res.vary('x-user-key');
    res.set('Cache-Control', 'private, no-store'); // never let a browser/CDN keep a copy
    res.json({ reviews });
  } catch (err) {
    console.error('GET /api/honest-reviews error:', err.message);
    res.status(500).json({ error: 'Could not load honest reviews' });
  }
});

// GET /api/honest-reviews/mine — a logged-in user checking the status of
// the video(s) they've submitted (pending / approved / rejected).
app.get('/api/honest-reviews/mine', requireUser, async (req, res) => {
  try {
    const reviews = await HonestReview.find({ userId: req.userId }).sort({ createdAt: -1 }).lean();
    res.json({ reviews });
  } catch (err) {
    console.error('GET /api/honest-reviews/mine error:', err.message);
    res.status(500).json({ error: 'Could not load your submissions' });
  }
});

// POST /api/honest-reviews/submit — any logged-in user can submit their own
// YouTube video. Goes live immediately (no manage/approve UI exists yet on
// the site) — if moderation is added back later, flip `active`/`status`
// below to false/'pending' and reintroduce an approve step.
app.post('/api/honest-reviews/submit', honestReviewLimiter, requireUser, requireVerified, async (req, res) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) return res.status(401).json({ error: 'Invalid or expired session' });

    const videoUrl = (req.body.videoUrl || '').trim();
    const title = (req.body.title || '').trim();
    const caption = (req.body.caption || '').trim();

    const videoId = extractYouTubeId(videoUrl);
    if (!videoId) {
      return res.status(400).json({ error: 'Please paste a valid YouTube video link' });
    }
    if (!title) return res.status(400).json({ error: 'Please give your video a short title' });

    const review = await HonestReview.create({
      videoUrl,
      thumbUrl: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
      caption: caption || title,
      title: title.slice(0, 120),
      meta: `Submitted by ${user.name || 'a HomeLoop user'}`,
      verifiedLabel: 'Verified user',
      active: false,
      status: 'pending',
      userId: user._id,
      userName: user.name || ''
    });

    notifyAdmin({
      type:    'honest_review_submitted',
      title:   'New honest review submitted',
      message: `${user.name || 'A user'} submitted a video testimonial: "${title.slice(0, 60)}"`,
      meta:    { mongoId: String(review._id), userId: String(user._id) },
    }); // fire-and-forget; notifyAdmin swallows its own errors, doesn't block the response

    res.status(201).json({ review, message: 'Thanks! Your video has been submitted for review and will go live once approved.' });
  } catch (err) {
    console.error('POST /api/honest-reviews/submit error:', err.message);
    res.status(500).json({ error: 'Could not submit your video' });
  }
});

// ── Referrals (Refer & Earn modal — "refer a tenant directly" form) ──
// Same cadence as the other write-route limiters above, own bucket.
const referralLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many referrals submitted. Please try again later.' }
});

const referralSchema = new mongoose.Schema({
  userId:         { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true }, // null when referred while logged out
  userReadableId: { type: String, default: null, index: true }, // e.g. USER-000001, for admin readability
  referrerName:   { type: String, required: true, trim: true },
  referrerPhone:  { type: String, required: true, trim: true },
  tenantName:     { type: String, required: true, trim: true },
  tenantPhone:    { type: String, required: true, trim: true, index: true }, // dedup is enforced in the route below, not via a DB-level unique index — see comment there for why
  status:         { type: String, enum: ['Pending', 'Rewarded', 'Rejected'], default: 'Pending' },
  createdAt:      { type: Date, default: Date.now },
});
referralSchema.index({ createdAt: -1 });
const Referral = mongoose.model('Referral', referralSchema);

// POST /api/referrals — "Refer & Earn" modal's direct-refer form. Works for
// guests too (the ₹1,000 reward just won't have an account to credit until
// they log in) — attachUserIfPresent stamps userId when a session exists,
// same pattern as POST /api/upload-images, and leaves it null otherwise.
app.post('/api/referrals', referralLimiter, attachUserIfPresent, async (req, res) => {
  try {
    const { referrerName, referrerPhone, tenantName, tenantPhone } = req.body || {};

    if (!referrerName || !String(referrerName).trim()) {
      return res.status(400).json({ message: 'Your name is required' });
    }
    if (!referrerPhone || !/^\d{10}$/.test(normalizeMobile(referrerPhone))) {
      return res.status(400).json({ message: 'A valid 10-digit phone number is required' });
    }
    if (!tenantName || !String(tenantName).trim()) {
      return res.status(400).json({ message: "Tenant's name is required" });
    }
    if (!tenantPhone || !/^\d{10}$/.test(normalizeMobile(tenantPhone))) {
      return res.status(400).json({ message: "A valid 10-digit tenant phone number is required" });
    }

    const normalizedReferrerPhone = normalizeMobile(referrerPhone);
    const normalizedTenantPhone   = normalizeMobile(tenantPhone);

    if (normalizedReferrerPhone === normalizedTenantPhone) {
      return res.status(400).json({ message: "You can't refer yourself.", selfReferral: true });
    }

    // Dedup on tenant number, but a Rejected referral (bad number, fraud,
    // etc.) shouldn't permanently block that tenant from being referred
    // again — only an active (Pending/Rewarded) referral counts as a
    // duplicate. That "not Rejected" condition can't be expressed as a
    // MongoDB partial-unique index (partialFilterExpression only supports
    // equality/$exists/$gt(e)/$lt(e)/$type, not $ne/$in), so this check —
    // not a DB-level unique constraint — is the actual dedup guarantee.
    // The referralLimiter above keeps concurrent-duplicate races rare
    // enough not to need one.
    const existing = await Referral.findOne({
      tenantPhone: normalizedTenantPhone,
      status: { $ne: 'Rejected' },
    });
    if (existing) {
      return res.status(409).json({ message: 'This tenant has already been referred.', duplicate: true });
    }

    const referral = await Referral.create({
      userId:         req.userId,
      userReadableId: req.userReadableId || null,
      referrerName:   String(referrerName).trim(),
      referrerPhone:  normalizedReferrerPhone,
      tenantName:     String(tenantName).trim(),
      tenantPhone:    normalizedTenantPhone,
    });

    notifyAdmin({
      type:    'referral_submitted',
      title:   'New referral submitted',
      message: `${referral.referrerName} referred ${referral.tenantName}`,
      meta:    { mongoId: String(referral._id), userId: req.userId || null },
    }); // fire-and-forget; notifyAdmin swallows its own errors, doesn't block the response

    res.status(201).json({ message: 'Thanks! We\'ll reach out to your referral shortly.', referral });
  } catch (err) {
    console.error('POST /api/referrals error:', err.message);
    res.status(500).json({ message: 'Could not save your referral. Please try again.' });
  }
});

// ── Partners (shown in the About Us modal's "Our Partners" row) ──
const partnerSchema = new mongoose.Schema({
  name:       { type: String, required: true, maxlength: 80 },
  role:       { type: String, required: true, maxlength: 80 },  // e.g. "Legal Advisor"
  phone:      { type: String, default: '', maxlength: 20 },
  email:      { type: String, default: '', maxlength: 120 },
  location:   { type: String, default: '', maxlength: 80 },     // e.g. "Indiranagar, Bengaluru"
  avatarText: { type: String, default: '', maxlength: 4 },      // optional override; frontend derives initials from name if blank
  photoUrl:   { type: String, default: '', trim: true },        // optional headshot — '/uploads/<ImageAsset id>' from /api/upload-partner-photo; falls back to avatarText initials when blank
  order:      { type: Number, default: 0 },                      // lower shows first
  active:     { type: Boolean, default: true },
  createdAt:  { type: Date, default: Date.now }
});

const Partner = mongoose.model('Partner', partnerSchema);

// GET /api/partners — public, powers the About Us modal's partners row.
app.get('/api/partners', attachUserIfPresent, async (req, res) => {
  try {
    const partners = await Partner.find({ active: true })
      .sort({ order: 1, createdAt: 1 })
      .lean();
    res.vary('x-user-key');
    res.set('Cache-Control', 'private, no-store'); // never let a browser/CDN keep a copy
    res.json({ partners });
  } catch (err) {
    console.error('GET /api/partners error:', err.message);
    res.status(500).json({ error: 'Could not load partners' });
  }
});

// ── Festive wishes (greeting popup on the public site, managed from admin → Wishes tab) ──
// Each wish is a greeting image shown as a popup on every page load between its
// startDate and endDate (inclusive, 'YYYY-MM-DD'). imageUrl is '/uploads/<ImageAsset id>'
// from admin.js's POST /api/admin/upload-wish-image — nothing else is accepted there.
const wishSchema = new mongoose.Schema({
  title:     { type: String, required: true, trim: true, maxlength: 80 },   // admin-side label, e.g. "Diwali 2026"
  imageUrl:  { type: String, default: '', trim: true },   // required for greetings (checked in admin.js); optional thumbnail for property promos
  alt:       { type: String, default: '', trim: true, maxlength: 140 },     // accessibility text; falls back to title on the site
  startDate: { type: String, required: true },
  endDate:   { type: String, required: true },
  active:    { type: Boolean, default: true },
  // 'greeting' = plain festive image; 'property' = promo popup for one listing (opens its detail view)
  kind:        { type: String, enum: ['greeting', 'property'], default: 'greeting' },
  propertyRef: { type: String, default: '', trim: true },                    // first promoted listing _id (24-hex) — kept for older wishes
  propertyRefs: { type: [String], default: [] },                             // every promoted listing _id, in display order (max 10)
  ctaText:     { type: String, default: '', trim: true, maxlength: 40 },     // button label on a property promo
  createdAt: { type: Date, default: Date.now }
});
wishSchema.index({ active: 1, endDate: 1, startDate: 1 });
const Wish = mongoose.model('Wish', wishSchema);

// GET /api/wishes/active — public. Returns wishes whose date window is at (or within a
// day and a half of) today, newest-starting first. The browser makes the exact call with
// the visitor's own local date (same as before this moved to the admin panel), so the
// extra cushion just stops a visitor in another time zone from missing their "today".
app.get('/api/wishes/active', async (req, res) => {
  try {
    const now  = Date.now();
    const from = dateStrInTz(new Date(now - 36 * 3600 * 1000));
    const to   = dateStrInTz(new Date(now + 36 * 3600 * 1000));
    const wishes = await Wish.find({ active: true, endDate: { $gte: from }, startDate: { $lte: to } })
      .sort({ startDate: -1, createdAt: -1 })
      .select('title imageUrl alt startDate endDate kind propertyRef propertyRefs ctaText')
      .lean();
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ wishes });
  } catch (err) {
    console.error('GET /api/wishes/active error:', err.message);
    res.status(500).json({ wishes: [] });
  }
});

// Accepts any number of images (multipart/form-data, field name 'images'), converts
// each to WebP (max 1200px on the long edge, quality 80) via sharp, and saves
// the resulting bytes as a document in MongoDB (not the local disk — Render's
// filesystem is wiped on every restart/redeploy/free-tier spin-down, but Mongo
// data persists, and this way no extra paid service or third-party account is
// needed). Each image is served back from GET /uploads/:id. Files never touch
// disk — multer holds them in memory, sharp re-encodes buffer-to-buffer, which
// also strips any embedded scripts/metadata that might be hiding in a
// malicious "image" upload.
// ────────────────────────────────────────────────────────────────────────────
const ImageAssetSchema = new mongoose.Schema({
  data:        { type: Buffer, required: true },
  contentType: { type: String, required: true, default: 'image/webp' },
  createdAt:   { type: Date, default: Date.now },
});
const ImageAsset = mongoose.model('ImageAsset', ImageAssetSchema);

// ── Photo / video download gate ──
// Viewing stays public (listing pages need it), but SAVING is agent-only:
//   • GET /uploads/:id?download=1 and /videos/:id?download=1 need an AGENT session (x-user-key header)
//     and are served as attachments. The site's agent-only Download button uses these.
//   • Opening a photo/video URL directly as a page (address bar, new tab, iframe) is refused,
//     which is what "Save as…" relies on. <img>/<video> embeds and the site's own fetches are unaffected.
// Screenshots / dev-tools capture of what is on screen can't be blocked by any website.
async function mediaDownloadGate(req, res, isMedia, filename) {
  const wantsDownload = req.query.download === '1';
  const dest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
  const navigating = ['document', 'iframe', 'embed', 'object'].includes(dest);
  res.vary('Sec-Fetch-Dest');
  if (!wantsDownload && !(navigating && isMedia)) return true;
  let agent = false;
  try {
    const { userId } = await getSessionUserIds((req.headers['x-user-key'] || '').toString());
    if (userId) { const u = await User.findById(userId).select('accountType').lean(); agent = !!u && u.accountType === 'agent'; }
  } catch (e) { /* treated as not-agent */ }
  if (!agent || !wantsDownload) {
    res.status(403).json({ message: 'Only agent accounts can download photos and videos.' });
    return false;
  }
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  return true;
}

// Public — anyone viewing a listing needs to load these, no auth required.
// Cached hard since each id's bytes never change (a re-upload creates a new id).
app.get('/uploads/:id', async (req, res) => {
  try {
    // Most callers still pass a bare ObjectId (property photos, profile
    // photos, payment screenshots), but the Booking Details agreement/proof
    // uploads (admin.js) now append a .pdf/.webp suffix so the client can
    // tell content types apart from the URL alone — strip it here before
    // the lookup so both forms resolve to the same document.
    const rawId = req.params.id.replace(/\.[a-zA-Z0-9]+$/, '');
    const img = await ImageAsset.findById(rawId).lean();
    if (!img) return res.status(404).end();
    const _imgExt = (img.contentType.split('/')[1] || 'bin').split(';')[0];
    if (!(await mediaDownloadGate(req, res, /^image\//.test(img.contentType), `homeloop-${rawId}.${_imgExt}`))) return;
    res.set('Content-Type', img.contentType);
    res.set('Cache-Control', req.query.download === '1' ? 'private, no-store' : 'public, max-age=31536000, immutable');
    res.send(Buffer.isBuffer(img.data) ? img.data : Buffer.from(img.data.buffer || img.data));
  } catch (err) {
    // Malformed/non-ObjectId id, etc. — just 404 rather than 500.
    res.status(404).end();
  }
});

// ── CLOUDINARY (optional) ──
// Set CLOUDINARY_URL (cloudinary://<api_key>:<api_secret>@<cloud_name>, copied from the Cloudinary dashboard) — or
// CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET — in the environment to send NEW listing
// images and videos to Cloudinary (the saved value is the https URL, which media.images / media.video already accept).
// With the variables unset — or if a Cloudinary call fails — the existing MongoDB (/uploads/<id>) and GridFS
// (/videos/<id>.<ext>) paths run exactly as before, and everything already uploaded keeps being served from them.
// Uses Cloudinary's signed REST upload (Node 18+ fetch/FormData) — no extra npm package needed.
function cloudinaryConfig() {
  let cloud = process.env.CLOUDINARY_CLOUD_NAME, key = process.env.CLOUDINARY_API_KEY, secret = process.env.CLOUDINARY_API_SECRET;
  if ((!cloud || !key || !secret) && process.env.CLOUDINARY_URL) {
    const m = /^cloudinary:\/\/([^:\s]+):([^@\s]+)@([^/?\s]+)/.exec(process.env.CLOUDINARY_URL.trim());
    if (m) { key = key || m[1]; secret = secret || m[2]; cloud = cloud || m[3]; }
  }
  return (cloud && key && secret) ? { cloud, key, secret } : null;
}
function cloudinaryEnabled() {
  return !!cloudinaryConfig()
    && typeof fetch === 'function' && typeof FormData === 'function' && typeof Blob === 'function';
}
// Today's date (India time) as YYYY-MM-DD — new uploads go into a per-day sub-folder, e.g. HomeLoop/images/2026-12-01
// (Cloudinary creates the folder automatically on the first upload of the day).
function cloudinaryDayFolder(base) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return `${base}/${day}`;
}
async function cloudinaryUpload(buffer, { resourceType = 'image', folder = 'HomeLoop', contentType = 'application/octet-stream' } = {}) {
  const { cloud, key, secret } = cloudinaryConfig();
  const timestamp = Math.floor(Date.now() / 1000);
  const toSign = `folder=${folder}&timestamp=${timestamp}`; // params sorted alphabetically, then the secret appended
  const signature = crypto.createHash('sha1').update(toSign + secret).digest('hex');
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: contentType }), resourceType === 'video' ? 'video' : 'image');
  form.append('folder', folder);
  form.append('timestamp', String(timestamp));
  form.append('api_key', key);
  form.append('signature', signature);
  const resp = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/${resourceType}/upload`, { method: 'POST', body: form });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.secure_url) throw new Error('Cloudinary upload failed: ' + ((data.error && data.error.message) || resp.status));
  return data; // .secure_url is the https link to store
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB per file (Cloudinary Free plan image limit), no cap on file count
  fileFilter: (req, file, cb) => {
    const ok = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif'].includes(file.mimetype);
    cb(ok ? null : new Error('Only image files are allowed'), ok);
  },
});

const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many upload requests. Please try again later.' }
});

app.post('/api/upload-images', uploadLimiter, attachUserIfPresent, upload.array('images'), async (req, res) => {
  try {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ message: 'No images uploaded' });

    const urls = [];
    for (const file of files) {
      const webpBuffer = await sharp(file.buffer)
        .rotate() // honor EXIF orientation before stripping metadata
        .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer();

      if (cloudinaryEnabled()) {
        try {
          const r = await cloudinaryUpload(webpBuffer, { resourceType: 'image', folder: cloudinaryDayFolder('HomeLoop/images'), contentType: 'image/webp' });
          urls.push(r.secure_url);
          continue;
        } catch (cErr) { console.error('Cloudinary image upload failed, falling back to MongoDB:', cErr.message); }
      }
      const doc = await ImageAsset.create({ data: webpBuffer, contentType: 'image/webp' });
      urls.push(`/uploads/${doc._id}`);
    }

    res.status(201).json({ message: 'Images uploaded successfully', urls });
  } catch (err) {
    console.error('POST /api/upload-images error:', err);
    res.status(500).json({ message: 'Error uploading images' });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// ── VIDEO TOUR UPLOADS ──
// Property video tours can now be uploaded as a file (in addition to pasting a YouTube/Vimeo
// link). Videos are far larger than the photos above and MongoDB documents cap at 16 MB, so
// they go into GridFS (chunked storage in the same database — still no disk, still survives
// Render restarts). They are served from GET /videos/:id.<ext> with HTTP Range support so
// <video> can seek / start playing before the whole file has downloaded. The resulting path
// (e.g. /videos/64f...a1.mp4) is what gets saved in media.video, exactly like a pasted link.
// ────────────────────────────────────────────────────────────────────────────
const VIDEO_CHUNK_BYTES = 1024 * 1024; // max bytes per open-ended range response (browser asks for the next chunk itself)
const VIDEO_MAX_BYTES = 100 * 1024 * 1024; // 100 MB per video (Cloudinary Free plan video limit) — keep in sync with index.html / admin.html
const VIDEO_EXT_BY_TYPE = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/ogg': 'ogg' };
const VIDEO_TYPE_BY_EXT = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogg: 'video/ogg' };

let _videoBucket = null;
function getVideoBucket() {
  if (!_videoBucket) _videoBucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'videos' });
  return _videoBucket;
}

// The client-supplied mimetype is just a claim — check the file's own signature too, so a
// renamed .exe / .html can't be stored and served back as "video".
function looksLikeVideo(buf, ext) {
  if (!buf || buf.length < 12) return false;
  if (ext === 'mp4' || ext === 'mov') return buf.slice(4, 8).toString('latin1') === 'ftyp' || ['moov', 'mdat', 'wide', 'free'].includes(buf.slice(4, 8).toString('latin1'));
  if (ext === 'webm') return buf[0] === 0x1A && buf[1] === 0x45 && buf[2] === 0xDF && buf[3] === 0xA3;
  if (ext === 'ogg')  return buf.slice(0, 4).toString('latin1') === 'OggS';
  return false;
}

const uploadVideo = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: VIDEO_MAX_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = Object.prototype.hasOwnProperty.call(VIDEO_EXT_BY_TYPE, file.mimetype);
    cb(ok ? null : new Error('Only video files (MP4, WebM, MOV, OGG) are allowed'), ok);
  },
});

const videoUploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many video uploads. Please try again later.' }
});

// Same account rules as creating a listing: logged in, and an owner/broker/agent/builder account.
// Video Tour is open to every listing account type (owner, PG, broker, builder, agent) — requireOwner enforces that.
app.post('/api/upload-video', videoUploadLimiter, requireUser, requireOwner, uploadVideo.single('video'), async (req, res) => {
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ message: 'No video uploaded' });
    const ext = VIDEO_EXT_BY_TYPE[file.mimetype];
    if (!looksLikeVideo(file.buffer, ext)) return res.status(400).json({ message: 'That file does not look like a valid video' });

    if (cloudinaryEnabled()) {
      try {
        const r = await cloudinaryUpload(file.buffer, { resourceType: 'video', folder: cloudinaryDayFolder('HomeLoop/videos'), contentType: file.mimetype });
        return res.status(201).json({ message: 'Video uploaded successfully', url: r.secure_url });
      } catch (cErr) { console.error('Cloudinary video upload failed, falling back to GridFS:', cErr.message); }
    }

    const stream = getVideoBucket().openUploadStream(`${Date.now()}.${ext}`, {
      contentType: file.mimetype,
      metadata: { userId: req.userId, userReadableId: req.userReadableId || null, uploadedAt: new Date() },
    });
    await new Promise((resolve, reject) => {
      stream.on('error', reject);
      stream.on('finish', resolve);
      stream.end(file.buffer);
    });

    res.status(201).json({ message: 'Video uploaded successfully', url: `/videos/${stream.id}.${ext}` });
  } catch (err) {
    console.error('POST /api/upload-video error:', err);
    res.status(500).json({ message: 'Error uploading video' });
  }
});

// Public — anyone viewing a listing needs to play it. Supports Range requests (seeking / iOS Safari
// refuses to play video from a server that ignores them). Bytes never change per id → cache hard.
app.get('/videos/:id', async (req, res) => {
  try {
    const rawId = req.params.id.replace(/\.[a-zA-Z0-9]+$/, '');
    if (!mongoose.Types.ObjectId.isValid(rawId)) return res.status(404).end();
    const _id = new mongoose.Types.ObjectId(rawId);
    const [file] = await getVideoBucket().find({ _id }).limit(1).toArray();
    if (!file) return res.status(404).end();
    const _vExt = (req.params.id.match(/\.([a-zA-Z0-9]+)$/) || [])[1] || 'mp4';
    if (!(await mediaDownloadGate(req, res, true, `homeloop-${rawId}.${_vExt}`))) return;

    const total = file.length;
    let start = 0, end = total - 1, status = 200;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m || (m[1] === '' && m[2] === '')) { res.set('Content-Range', `bytes */${total}`); return res.status(416).end(); }
      if (m[1] === '') { start = Math.max(0, total - parseInt(m[2], 10)); }          // "last N bytes"
      else { start = parseInt(m[1], 10); if (m[2] !== '') end = Math.min(parseInt(m[2], 10), total - 1);
             else end = Math.min(total - 1, start + VIDEO_CHUNK_BYTES - 1); } // open-ended (bytes=N-): send one chunk, not the whole file, so parallel cards don't hog connections / GridFS
      if (start > end || start >= total) { res.set('Content-Range', `bytes */${total}`); return res.status(416).end(); }
      status = 206;
      res.set('Content-Range', `bytes ${start}-${end}/${total}`);
    }

    res.status(status);
    res.set({
      'Content-Type': file.contentType || 'video/mp4',
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      'Cache-Control': req.query.download === '1' ? 'private, no-store' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    console.log('[VID]', req.params.id, 'status', status, 'range', req.headers.range || '-', 'type', file.contentType, 'size', total, 'ua', (req.headers['user-agent'] || '').slice(0, 80));
    if (total === 0) return res.end();
    const dl = getVideoBucket().openDownloadStream(_id, { start, end: end + 1 }); // GridFS `end` is exclusive
    dl.on('error', () => res.destroy());
    req.on('close', () => dl.destroy());
    dl.pipe(res);
  } catch (err) {
    res.status(404).end();
  }
});

// Multer-specific errors (file too large, too many files, wrong type) come through
// as thrown errors rather than rejections multer itself formats — catch them here
// so the client gets a clean 400 instead of a raw 500.
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError || (err && /Only (image|video) files/.test(err.message || ''))) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      const isVideo = /\/api\/(admin\/)?upload-video/.test(req.originalUrl || '');
      return res.status(413).json({ message: isVideo ? `Video is too large. Maximum size is ${Math.round(VIDEO_MAX_BYTES / 1048576)} MB.` : 'Image is too large. Maximum size is 10 MB.' });
    }
    return res.status(400).json({ message: err.message });
  }
  next(err);
});

// NOTE: the Booking Details modal's Agreement/Proof uploads (admin.html) are
// handled by /api/upload-documents and /api/upload-booking-images in admin.js,
// not here — they need to sit behind requireAdmin (admin-only), which only
// exists inside admin.js's module scope. Both reuse the ImageAsset model and
// GET /uploads/:id route defined just above.

// ────────────────────────────────────────────────────────────────────────────
// ── PAYMENTS (UPI/QR/bank transfer, verified by hand) ──
// A PaymentRequest is created the moment a user starts paying (purpose +
// amount, optionally a propertyId). The frontend then shows our UPI ID/QR
// code/bank details (PaymentSettings, edited by admin); the request's
// reference code is embedded automatically as the transfer note when paying
// via the in-app UPI deep link. Once they've paid externally (their own UPI
// app or bank), they submit an optional screenshot via
// /api/payments/:id/submit-proof, which flips status to 'submitted'. An
// admin then reviews it against the bank/UPI statement and calls
// /api/admin/payments/:id/verify or /reject.
// ────────────────────────────────────────────────────────────────────────────

// Single document (key: 'default') holding the shared payment destination,
// editable by admin. Nothing here is more sensitive than what you'd put on
// an invoice, since it's shown to any user about to pay.
const PaymentSettingsSchema = new mongoose.Schema({
  key:               { type: String, default: 'default', unique: true },
  upiId:             { type: String, default: '', trim: true },
  qrImageUrl:        { type: String, default: '', trim: true }, // '/uploads/<ImageAsset id>' — same pipeline as listing photos
  bankAccountName:   { type: String, default: '', trim: true },
  bankAccountNumber: { type: String, default: '', trim: true },
  bankIfsc:          { type: String, default: '', trim: true },
  paymentPhone:      { type: String, default: '', trim: true },
  updatedAt:         { type: Date, default: Date.now },
});
const PaymentSettings = mongoose.model('PaymentSettings', PaymentSettingsSchema);

// Public — anyone about to pay needs to see where to send money
// (UPI ID/QR/bank details, edited by admin below).
// TEMPORARY: until there's an admin screen to set real values (and someone
// uses it), DUMMY_PAYMENT_DETAILS below is shown instead of nothing. These
// are NOT real payment details — replace them with your actual UPI id/bank
// account either via PUT /api/admin/payment-settings once that screen
// exists, or by editing this object directly, then delete this block.
// Single Property Plan: flat fee, paid by UPI / GPay to this number (no payment gateway).
// Admin verifies the payment by hand; verified payment unlocks that ONE listing's owner contact for the payer.
const SINGLE_PROPERTY_FEE = 150;
const SINGLE_PROPERTY_PAY_PHONE = '9611459960';
// UPI ID (VPA) linked to the number above. Needed so the "Pay" button can open GPay/PhonePe/Paytm
// with the amount pre-filled — a bare phone number is not a valid UPI deep-link target.
// Set SINGLE_PROPERTY_PAY_UPI_ID in your environment (e.g. 9611459960@ybl). If empty, the button
// falls back to copying the number so the tenant can pay manually.
const SINGLE_PROPERTY_PAY_UPI_ID = process.env.SINGLE_PROPERTY_PAY_UPI_ID || 'karthikram13911@ybl'; // env var overrides this default
const SINGLE_PROPERTY_PAY_NAME = process.env.SINGLE_PROPERTY_PAY_NAME || 'HomeLoop';
const DUMMY_PAYMENT_DETAILS = {
  upiId:             '8553261336@sbi',
  qrImageUrl:        '',
  bankAccountName:   'Prashanth B',
  bankAccountNumber: '45271244115',
  bankAccountType:   'Savings Account',
  bankName:          'SBI',
  bankBranch:        'PBB BELLANDUR',
  bankIfsc:          'SBIN0017608',
  paymentPhone:      '8553261336',
};
app.get('/api/payment-settings', async (req, res) => {
  try {
    const settings = await PaymentSettings.findOne({ key: 'default' }).lean();
    if (!settings) console.warn('⚠️  No PaymentSettings in DB — serving DUMMY_PAYMENT_DETAILS. Replace these before accepting real payments.');
    res.vary('x-user-key');
    res.set('Cache-Control', 'private, no-store'); // login-gated + payment-related: never cached
    res.json({ ...(settings || DUMMY_PAYMENT_DETAILS), singlePlanPhone: SINGLE_PROPERTY_PAY_PHONE, singlePlanUpiId: SINGLE_PROPERTY_PAY_UPI_ID, singlePlanName: SINGLE_PROPERTY_PAY_NAME, singlePlanFee: SINGLE_PROPERTY_FEE });
  } catch (err) {
    console.error('GET /api/payment-settings error:', err.message);
    res.status(500).json({ message: 'Error fetching payment settings' });
  }
});

// ── Payment requests ──
// Created the moment a user starts a payment (before they've actually paid),
// so there's a refCode up front to put in the transfer note. Stays 'pending'
// until they submit a screenshot (-> 'submitted'), then an admin marks it
// 'verified' or 'rejected' by hand. razorpay* fields are kept only so old,
// pre-existing records (from when this used Razorpay) still load correctly.
const PaymentRequestSchema = new mongoose.Schema({
  refCode:        { type: String, unique: true, index: true }, // e.g. PAY-000123
  userId:         { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  userReadableId: { type: String, default: null, index: true }, // human-readable User.userId, same pattern as VisitRequest/Property
  purpose:        { type: String, enum: ['brokerage', 'booking', 'visit_deposit', 'promotion', 'single_property'], required: true },
  // Real listing _id, when the caller has one on hand (e.g. the "Promote this
  // listing" button on My Listings, which already knows the property's Mongo
  // _id, or the property picker in the payment modal). Left null when the
  // payment isn't tied to a specific listing.
  propertyId:     { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  // Freeform context — e.g. "HWR123 - Rent - Whitefield" from the property
  // picker — shown alongside the payment in history/admin views.
  note:           { type: String, default: '', trim: true, maxlength: 300 },
  amount:         { type: Number, required: true }, // rupees
  paymentMethod:  { type: String, enum: ['razorpay', 'manual'], default: 'manual' }, // 'razorpay' only appears on old pre-existing records
  razorpayOrderId:     { type: String, default: '', index: true }, // legacy, pre-existing records only
  razorpayPaymentId:   { type: String, default: '' },               // legacy, pre-existing records only
  razorpaySignature:   { type: String, default: '' },               // legacy, pre-existing records only
  utr:            { type: String, default: '', trim: true }, // UPI transaction ref, entered by the payer
  screenshotUrl:  { type: String, default: '' }, // '/uploads/<ImageAsset id>'
  status:         { type: String, enum: ['pending', 'submitted', 'verified', 'rejected'], default: 'pending', index: true },
  adminRemark:    { type: String, default: '', trim: true, maxlength: 300 },
  createdAt:      { type: Date, default: Date.now },
  submittedAt:    { type: Date, default: null },
  verifiedAt:     { type: Date, default: null },
});
PaymentRequestSchema.index({ createdAt: -1 });
const PaymentRequest = mongoose.model('PaymentRequest', PaymentRequestSchema);

// Mirrors the rate-limit pattern used for visits/bookings/reviews above.
const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many payment requests. Please try again later.' }
});

// Step 1 — user starts a payment: creates the PaymentRequest with a fresh
// refCode. The frontend follows up by showing our UPI/QR/bank details
// (fetched separately from /api/payment-settings) alongside this refCode.
app.post('/api/payments/request', paymentLimiter, requireUser, requireVerified, async (req, res) => {
  try {
    const { purpose, amount, note, propertyId, category, rentTotal } = req.body || {};
    if (!['brokerage', 'booking', 'visit_deposit', 'promotion', 'single_property'].includes(purpose)) {
      return res.status(400).json({ message: 'Invalid payment purpose' });
    }
    let amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ message: 'A valid amount is required' });
    // Sanity ceiling — nothing charged through this flow should ever be this
    // high; catches typos/overflow attempts regardless of which branch below applies.
    if (amt > 1_00_00_000) return res.status(400).json({ message: 'Amount is too large' });
    if (propertyId && !mongoose.Types.ObjectId.isValid(propertyId)) {
      return res.status(400).json({ message: 'Invalid property id' });
    }

    // If a propertyId was given, resolve the actual listing doc now — used
    // below both to enforce ownership (for purposes that require it) and to
    // cross-check the amount against fixed/percentage fee rules where one exists.
    let propertyDoc = null;
    if (propertyId) {
      for (const M of LISTING_MODEL_LIST) {
        propertyDoc = await M.findById(propertyId).select('userId basic.status booked').lean();
        if (propertyDoc) break;
      }
      if (!propertyDoc) return res.status(404).json({ message: 'Property not found' });
    }

    // "Promote my listing" only makes sense against a listing you own —
    // require the propertyId and check ownership, same rule the edit/delete
    // routes above use ({ _id, userId } together).
    if (purpose === 'promotion') {
      if (!propertyDoc) return res.status(400).json({ message: 'A property you own is required to promote a listing' });
      if (String(propertyDoc.userId) !== String(req.userId)) {
        return res.status(403).json({ message: 'You can only promote your own listing' });
      }
    }

    // Fee amounts we can actually verify server-side, mirroring the numbers
    // the frontend itself computes/locks in the payment modal. Anything not
    // covered here (booking/visit_deposit, or "Other" amounts with no fixed
    // schedule) still just gets the basic positive-number check above —
    // those are self-declared figures with no ground truth to validate against,
    // and rely on the admin's manual verification against the bank/UPI statement.
    const user = await User.findById(req.userId).select('accountType').lean();
    if (purpose === 'brokerage' && user && (ACCT_OWNER_SIDE.includes(user.accountType))) {
      // Flat fixed charge — the frontend locks this field to 2000 and never
      // lets an owner edit it, so ignore whatever the client sent and use
      // the known-correct figure instead of merely validating it.
      amt = 2000;
    } else if (purpose === 'brokerage' && category === 'pg') {
      if (amt !== 1000) return res.status(400).json({ message: 'PG brokerage is a flat ₹1,000 fee' });
    } else if (purpose === 'brokerage' && (category === 'rent' || category === 'lease')) {
      const total = Number(rentTotal);
      if (!Number.isFinite(total) || total <= 0) {
        return res.status(400).json({ message: 'A valid monthly rent is required to compute the brokerage amount' });
      }
      const pct = category === 'lease' ? 0.5 : 0.3;
      const expected = Math.round(total * pct);
      if (amt !== expected) {
        return res.status(400).json({ message: `Amount does not match ${category === 'lease' ? '50%' : '30%'} of the entered rent` });
      }
    }

    // Single Property Plan: tenant pays the flat fee for ONE listing's owner contact. Amount is forced
    // server-side; admin verifies the UPI payment by hand, after which GET /api/properties exposes that
    // listing's owner number(s) to this user only.
    if (purpose === 'single_property') {
      if (user && ACCT_OWNER_SIDE.includes(user.accountType)) {
        return res.status(403).json({ message: 'The Single Property Plan is for tenant accounts' });
      }
      if (!propertyDoc) return res.status(400).json({ message: 'Choose the property you want the owner contact for' });
      if (propertyDoc.booked) return res.status(409).json({ message: 'This property is already booked' });
      const _already = await PaymentRequest.findOne({ userId: req.userId, purpose: 'single_property', propertyId, status: 'verified' }).select('_id').lean();
      if (_already) return res.status(409).json({ message: 'You have already unlocked this property' });
      amt = SINGLE_PROPERTY_FEE;
      // One open request per user + listing: a retry (or reopening the modal) reuses the unsent one instead of
      // piling up duplicate 'Pending' rows, and a payment already awaiting review can't be filed twice.
      const _open = await PaymentRequest.findOne({ userId: req.userId, purpose: 'single_property', propertyId, status: { $in: ['pending', 'submitted'] } }).sort({ createdAt: -1 });
      if (_open) {
        if (_open.status === 'submitted') return res.status(409).json({ message: 'Your payment for this property is already awaiting verification' });
        if (note) _open.note = String(note).trim().slice(0, 300);
        await _open.save();
        return res.status(200).json({ message: 'Payment request ready', request: _open });
      }
    }

    const refCode = await nextSequenceId('PAY');
    const request = await PaymentRequest.create({
      refCode,
      userId:         req.userId,
      userReadableId: req.userReadableId,
      purpose,
      propertyId: propertyId || null,
      note:       note ? String(note).trim().slice(0, 300) : '',
      amount: amt,
    });
    console.log('payment request created:', { refCode, amount: amt, purpose });

    res.status(201).json({ message: 'Payment request created', request });
  } catch (err) {
    console.error('POST /api/payments/request error:', err.message);
    res.status(500).json({ message: 'Error creating payment request' });
  }
});

// Step 2 — user submits proof after paying externally via UPI/bank transfer:
// an optional screenshot (reuses the same multer + sharp pipeline as listing
// photo uploads, single file this time). `utr` is accepted if sent but no
// longer required — the frontend no longer collects it. Only the request's
// own owner can submit for it. An admin reviews the submission by hand
// (see /api/admin/payments/:id/verify below).
app.post('/api/payments/:id/submit-proof', paymentLimiter, requireUser, requireVerified, upload.single('screenshot'), async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Invalid payment id' });
    const request = await PaymentRequest.findOne({ _id: req.params.id, userId: req.userId });
    if (!request) return res.status(404).json({ message: 'Payment request not found' });
    if (request.status === 'verified') return res.status(409).json({ message: 'This payment is already verified' });

    const { utr } = req.body || {};

    let screenshotUrl = request.screenshotUrl;
    if (req.file) {
      const webpBuffer = await sharp(req.file.buffer)
        .rotate()
        .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer();
      const doc = await ImageAsset.create({ data: webpBuffer, contentType: 'image/webp' });
      screenshotUrl = `/uploads/${doc._id}`;
    }

    request.utr = utr ? String(utr).trim() : '';
    request.screenshotUrl = screenshotUrl;
    request.status = 'submitted';
    request.submittedAt = new Date();
    await request.save();

    notifyAdmin({
      type:    'payment_submitted',
      title:   'New payment submitted',
      message: `${request.refCode} · ₹${request.amount} · ${request.purpose === 'single_property' ? 'Single Property Plan' : request.purpose}${request.note ? ' · ' + request.note : ''}`,
      meta:    { mongoId: String(request._id), userId: String(req.userId) },
    }); // fire-and-forget; notifyAdmin swallows its own errors, doesn't block the response

    res.json({ message: 'Payment proof submitted — awaiting verification', request });
  } catch (err) {
    console.error('POST /api/payments/:id/submit-proof error:', err.message);
    res.status(500).json({ message: 'Error submitting payment proof' });
  }
});

// User's own payment history, newest first — powers the Payments tab in the profile modal.
app.get('/api/user/payments', requireUser, async (req, res) => {
  try {
    const payments = await PaymentRequest.find({ userId: req.userId }).sort({ createdAt: -1 }).lean();
    res.json({ payments });
  } catch (err) {
    console.error('GET /api/user/payments error:', err.message);
    res.status(500).json({ message: 'Error fetching payments' });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// ── SITE STATS (visitor counter + total registered users) ──
// Powers the two small stat pills above the FAB on the homepage:
//   - "Website visitors": all-time count of UNIQUE visitors (not page loads),
//     bumped once per visitor by a fire-and-forget call from the frontend on
//     load. "Today's visitors" is the same idea, scoped to the current day.
//   - "Login users": total registered users (User.countDocuments()).
// A single-document counter (keyed by `key`) is enough here — no need for
// the Counter/nextSequenceId pattern used for human-readable IDs elsewhere.
// ────────────────────────────────────────────────────────────────────────────
const SiteStatSchema = new mongoose.Schema({
  key:   { type: String, required: true, unique: true, index: true },
  value: { type: Number, default: 0 },
});
const SiteStat = mongoose.model('SiteStat', SiteStatSchema);

// ── Visitor identity, for dedup ──
// Two-tier identity so a person isn't recounted from the same device:
//   1. `visitorId` — a random token set as a long-lived cookie. Survives
//      refreshes, new tabs, and closing/reopening the browser normally.
//   2. `fingerprint` — sha256(IP + User-Agent). Cookies don't survive an
//      incognito/private window (browsers isolate that storage on purpose),
//      so this is the fallback that still recognizes "same device, same
//      network" even when no cookie comes back.
// A visit is "new" (bumps the all-time counter) only when NEITHER identity
// matches an existing record. Note this is best-effort, not exact: devices
// sharing one IP behind the same NAT with an identical browser/OS combo can
// collide (undercount), and a visitor switching networks while incognito
// won't be recognized (overcount). That's an inherent limit of dedup without
// requiring accounts/login — normal for any visitor-counter implementation.
const VisitorSchema = new mongoose.Schema({
  visitorId:    { type: String, default: null, index: true },
  fingerprint:  { type: String, required: true, index: true },
  firstSeenAt:  { type: Date, default: Date.now },
  lastSeenAt:   { type: Date, default: Date.now },
  lastSeenDate: { type: String, required: true }, // 'YYYY-MM-DD', local to bumpDailyStat's clock
  // ── Who is this visitor? (powers the admin Visits tab's "who visited" popup) ──
  // userId: set when a logged-in session is seen on this device (on a visit,
  //   a login/signup, or a listing view) — null means a guest. If several
  //   people share one device, the most recent one wins.
  userId:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  userAgent:    { type: String, default: '' },   // truncated UA, parsed into "Mobile · Chrome · Android" for the admin popup
  dayFirstAt:   { type: Date, default: null },   // when this visitor first showed up on lastSeenDate (their first visit of that day)
  // Real visit counters (guests and logged-in users alike). A "visit" = a day the visitor came back on.
  visitsToday:  { type: Number, default: 0 },   // always 1 for today's visitors
  visitsTotal:  { type: Number, default: 0 },   // visits ever
});
const Visitor = mongoose.model('Visitor', VisitorSchema);

const VISITOR_COOKIE_NAME  = 'hl_vid';
const VISITOR_COOKIE_MAXAGE_MS = 5 * 365 * 24 * 60 * 60 * 1000; // 5 years

// ── Per-property view dedup ──
// Same fingerprint idea as Visitor above (visitorFingerprint()), but scoped
// per-listing: one doc per (propertyId, fingerprint) pair. This is what makes
// /api/properties/:id/view safe against incognito windows — the old version
// relied only on the frontend's localStorage "seen" set, which is empty in
// every fresh incognito session, so the same device could re-inflate a
// listing's view count just by opening it privately. The unique index below
// is the actual dedup: a repeat (propertyId, fingerprint) throws E11000
// instead of inserting, so we know not to increment again.
const PropertyViewSchema = new mongoose.Schema({
  propertyId:  { type: String, required: true },
  fingerprint: { type: String, required: true },
  createdAt:   { type: Date, default: Date.now },
});
PropertyViewSchema.index({ propertyId: 1, fingerprint: 1 }, { unique: true });
const PropertyView = mongoose.model('PropertyView', PropertyViewSchema);

// ── Named viewers ("who viewed this listing") ──
// Separate from PropertyView above on purpose: PropertyView dedups by
// anonymous device fingerprint and is what the numeric view *count* is based
// on (unchanged by this feature). This collection instead dedups by
// (propertyId, userId) — one row per logged-in user per listing — so the
// "viewed by" modal can list real names. Guest (logged-out) views are never
// recorded here, since there's no identity to attach; they still count
// toward the numeric total via PropertyView as before.
// NOTE: this collection only starts filling in from the point this feature
// was deployed onward — the older PropertyView docs only ever stored a
// one-way fingerprint hash, with no userId, so there is no way to recover
// who those earlier (pre-feature) views belonged to.
const PropertyViewerSchema = new mongoose.Schema({
  propertyId:    { type: String, required: true, index: true },
  userId:        { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  // Snapshot of the name/photo/role at last view, refreshed every time this
  // user is seen again — so a later profile change (or an account type
  // switch) is reflected next visit rather than the modal showing stale info.
  userName:      { type: String, default: '' },
  userPhoto:     { type: String, default: '' },
  // Lets the "Viewed by" modal badge each viewer as tenant or owner.
  userAccountType: { type: String, enum: ['customer', 'owner'], default: 'customer' },
  firstViewedAt: { type: Date, default: Date.now },
  lastViewedAt:  { type: Date, default: Date.now },
});
PropertyViewerSchema.index({ propertyId: 1, userId: 1 }, { unique: true });
const PropertyViewer = mongoose.model('PropertyViewer', PropertyViewerSchema);

// Minimal cookie reader — avoids pulling in cookie-parser for one cookie.
function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  const parts = header.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

// Links this browser's visitor record (matched by the hl_vid cookie) to a
// logged-in account, so the admin "who visited" list can show the person's
// name instead of "Guest". Fire-and-forget: never blocks or breaks a request.
async function linkVisitorToUser(req, userId) {
  try {
    if (!userId) return;
    const vid = readCookie(req, VISITOR_COOKIE_NAME);
    if (!vid) return;
    await Visitor.updateOne({ visitorId: vid }, { $set: { userId } });
  } catch (err) {
    console.error('linkVisitorToUser error:', err.message);
  }
}

function visitorFingerprint(req) {
  const ua = (req.headers['user-agent'] || '').toString();

  // Preferred: a device signature the frontend builds from screen size,
  // timezone, language, platform, etc. (see buildDeviceSignature() in
  // index.html). These stay the same across incognito windows AND across
  // network changes (VPN, wifi -> mobile data) on the same physical device,
  // so switching networks no longer makes a returning visitor look "new".
  const sig = req.body && typeof req.body.deviceSig === 'string' ? req.body.deviceSig.slice(0, 512) : '';
  if (sig) return crypto.createHash('sha256').update(`${ua}|${sig}`).digest('hex');

  // Fallback for clients that couldn't supply a signature (JS blocked, very
  // old browser) — IP+UA, best-effort only. req.ip respects 'trust proxy'
  // (set above), so this is the real client IP behind Render's proxy.
  const ip = (req.ip || '').toString();
  return crypto.createHash('sha256').update(`${ip}|${ua}`).digest('hex');
}

// ── Daily breakdown backing the admin panel's "Daily Visits" and
// "Users Registered" tabs. One doc per (date, type) — bumped once per page
// load (type: 'visit') or once per new account (type: 'registration').
// Kept separate from SiteStat (which only holds the all-time totals) so the
// admin can clear or delete individual days without touching real data
// (VisitRequest docs / User accounts).
const DailyStatSchema = new mongoose.Schema({
  date:  { type: String, required: true }, // 'YYYY-MM-DD'
  // 'propertyView' backs the Visits tab's "Property Views" category —
  // bumped once per new (deduped) listing view, same dedup as the `views`
  // field on the property doc itself (see POST /api/properties/:id/view).
  type:  { type: String, required: true, enum: ['visit', 'registration', 'propertyView'] },
  count: { type: Number, default: 0 },
});
DailyStatSchema.index({ date: 1, type: 1 }, { unique: true });
const DailyStat = mongoose.model('DailyStat', DailyStatSchema);

// Every daily counter (visits / registrations / property views) buckets by the
// calendar day in India, 12:00 AM -> 11:59 PM IST. The old version used
// toISOString() (UTC), which rolled the day over at 5:30 AM IST instead.
// Override with STATS_TIMEZONE in .env if ever needed.
const STATS_TIMEZONE = process.env.STATS_TIMEZONE || 'Asia/Kolkata';
const _statsDayFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: STATS_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});
// Any Date -> 'YYYY-MM-DD' in the stats time zone.
function dateStrInTz(date = new Date()) {
  const parts = _statsDayFmt.formatToParts(date);
  const get = (t) => (parts.find(p => p.type === t) || {}).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function todayStr() {
  return dateStrInTz(new Date());
}

async function bumpDailyStat(type) {
  try {
    await DailyStat.findOneAndUpdate(
      { date: todayStr(), type },
      { $inc: { count: 1 } },
      { upsert: true }
    );
  } catch (err) {
    console.error(`bumpDailyStat(${type}) error:`, err.message);
  }
}

// Light rate limit — this is a public, unauthenticated endpoint hit once per
// page load, so it just needs to keep bots from spamming it, not restrict
// normal browsing.
const visitLimiterStats = rateLimit({
  windowMs: 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many requests. Please try again later.' }
});

app.post('/api/stats/visit', visitLimiterStats, attachUserIfPresent, async (req, res) => {
  try {
    const today = todayStr();
    const cookieVid = readCookie(req, VISITOR_COOKIE_NAME);
    const fingerprint = visitorFingerprint(req);
    const userAgent = (req.headers['user-agent'] || '').toString().slice(0, 300);
    const visitUserId = req.userId || null; // null for guests (attachUserIfPresent never blocks)

    // Cookie match first (most precise — one browser, not "one IP+UA").
    // Fingerprint is only a fallback for when the cookie didn't come back,
    // e.g. a fresh incognito window on the same device/network.
    let visitor = null;
    if (cookieVid) visitor = await Visitor.findOne({ visitorId: cookieVid });
    if (!visitor) visitor = await Visitor.findOne({ fingerprint });

    let totalVisits;
    let visitorIdForCookie;

    if (visitor) {
      // Returning visitor (recognized via cookie or fingerprint) — never
      // bump the all-time counter again. Only bump "today" if this is the
      // first time we've seen them today.
      const isNewDay = visitor.lastSeenDate !== today;
      if (isNewDay) {   // one visit per day: only a return on a new day counts
        visitor.visitsToday = 1;
        visitor.visitsTotal = (visitor.visitsTotal || 1) + 1;
      }
      visitor.visitorId    = cookieVid || visitor.visitorId; // backfill if browser had no cookie yet
      visitor.fingerprint   = fingerprint;
      visitor.lastSeenAt    = new Date();
      visitor.lastSeenDate  = today;
      if (isNewDay || !visitor.dayFirstAt) visitor.dayFirstAt = new Date();
      if (visitUserId) visitor.userId = visitUserId; // never overwrite with null — a guest page-load after logout keeps the known owner
      if (userAgent) visitor.userAgent = userAgent;
      await visitor.save();

      if (isNewDay) await bumpDailyStat('visit');

      visitorIdForCookie = visitor.visitorId || crypto.randomBytes(16).toString('hex');
      const doc = await SiteStat.findOne({ key: 'totalVisits' }).lean();
      totalVisits = doc ? doc.value : 0;
    } else {
      // Genuinely new visitor — bump both all-time and today.
      visitorIdForCookie = cookieVid || crypto.randomBytes(16).toString('hex');
      await Visitor.create({
        visitorId:    visitorIdForCookie,
        fingerprint,
        lastSeenDate: today,
        dayFirstAt:   new Date(),
        userId:       visitUserId,
        userAgent,
        visitsToday:  1,
        visitsTotal:  1,
      });

      const doc = await SiteStat.findOneAndUpdate(
        { key: 'totalVisits' },
        { $inc: { value: 1 } },
        { upsert: true, new: true }
      );
      await bumpDailyStat('visit');
      totalVisits = doc.value;
    }

    res.cookie(VISITOR_COOKIE_NAME, visitorIdForCookie, {
      maxAge: VISITOR_COOKIE_MAXAGE_MS,
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    });
    res.json({ totalVisits });
  } catch (err) {
    console.error('POST /api/stats/visit error:', err.message);
    res.status(500).json({ message: 'Error recording visit' });
  }
});

app.get('/api/stats', async (req, res) => {
  try {
    const [visitDoc, totalUsers, todayVisitDoc] = await Promise.all([
      SiteStat.findOne({ key: 'totalVisits' }).lean(),
      User.countDocuments(),
      DailyStat.findOne({ date: todayStr(), type: 'visit' }).lean(),
    ]);
    res.vary('x-user-key');
    res.set('Cache-Control', 'private, no-store'); // login-gated: never let a browser/CDN keep a copy
    res.json({
      totalVisits: visitDoc ? visitDoc.value : 0,
      totalUsers,
      todayVisits: todayVisitDoc ? todayVisitDoc.count : 0,
    });
  } catch (err) {
    console.error('GET /api/stats error:', err.message);
    res.status(500).json({ message: 'Error fetching stats' });
  }
});

// ── Admin routes (separated out to admin.js) ── mounted last among real
// routes so every model/helper it needs is already defined above, but
// still before the catch-all 404 below.
// Captures the real notifyAdmin() from admin.js and reassigns the top-level
// `notifyAdmin` binding declared above, so the signup/listing routes (defined
// earlier in the file, but only ever *invoked* after the server is up) call
// the real thing instead of the no-op placeholder.
({ notifyAdmin } = require('./admin')(app, {
  User, VisitRequest, LISTING_MODEL_LIST,
  findListingById, updateListingById, deleteListingById, moveListingIfNeeded,
  NESTED_SECTIONS, validatePropertyFields, formatPrice,
  nextPropertyId, modelForStatus,
  notifyUser, visitCalendarMeta,
  HonestReview, Partner, Wish, PaymentSettings, PaymentRequest,
  SiteStat, DailyStat, todayStr, dateStrInTz, Referral,
  Review, // star reviews (Owner/Tenant Reviews) — admin "Reviews" tab
  ImageAsset, // Booking Details modal's Agreement/Proof uploads reuse this store
  Visitor, // visitor-dedup collection — Visits tab's resets drop this collection (see admin.js)
  PropertyView, PropertyViewer, // view-dedup collections — Properties tab's view resets drop these (see admin.js)
  UserSession, // Customers grid "Force logout" action (single-device login unlock)
  getVideoBucket, VIDEO_EXT_BY_TYPE, looksLikeVideo, uploadVideo, // admin listing form's video upload (POST /api/admin/upload-video)
  cloudinaryEnabled, cloudinaryUpload, // optional Cloudinary storage for new listing videos
}));

// 404 for any API route that didn't match above.
app.use('/api', (req, res) => res.status(404).json({ message: 'Not found' }));

// ── Global error handler ── (registered last, after every route, so it
// actually catches errors from all of them — admin.js's requireAdmin
// middleware needs this too, which is why admin routes are mounted above.)
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(err.status || 500).json({ message: 'An unexpected error occurred.' });
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`🚀 Server on port ${PORT}`));
