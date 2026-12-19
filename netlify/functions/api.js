'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { supabaseHeaders } = require('../../lib/supabase-headers');

const scrypt = promisify(crypto.scrypt);
const SESSION_COOKIE = 'salawagan_session';
const SESSION_SECONDS = 60 * 60 * 8;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_RECORDS = 20000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LIMIT = 10;
const loginAttempts = new Map();
const STATE_COLLECTIONS = ['users', 'requests', 'activities', 'notifications', 'staffIncome'];
const DEFAULT_DOCUMENTS = [
  { name: 'Barangay Clearance', fee: 50 },
  { name: 'Certificate of Indigency', fee: 0 },
  { name: 'Certificate of Residency', fee: 30 },
  { name: 'Barangay Business Clearance', fee: 100 },
  { name: 'Certificate of Good Moral Character', fee: 30 },
];
const EMPTY_STATE = {
  users: [],
  requests: [],
  activities: [],
  notifications: [],
  staffIncome: [],
  masterResidents: [],
  nextRef: 1,
  nextPaymentNumber: 1,
  nextQueueNumber: 1,
  queueState: {},
  settings: {},
};

const config = () => {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const secret = process.env.APP_SESSION_SECRET;
  if (!url || !key || !secret || Buffer.byteLength(secret) < 32) {
    throw new Error('Missing Supabase configuration or the session secret is shorter than 32 bytes.');
  }
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password ||
      parsedUrl.pathname !== '/' || parsedUrl.search || parsedUrl.hash) {
    throw new Error('SUPABASE_URL must be a base HTTPS URL without embedded credentials, paths, or query parameters.');
  }
  return { url: parsedUrl.toString().replace(/\/+$/, ''), key, secret };
};

const jsonResponse = (statusCode, body, headers = {}) => ({
  statusCode,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), geolocation=(), microphone=()',
    'Strict-Transport-Security': 'max-age=31536000',
    ...headers,
  },
  body: JSON.stringify(body),
});

async function supabase(table, query = '', options = {}) {
  const { url, key } = config();
  const response = await fetch(`${url}/rest/v1/${table}${query ? `?${query}` : ''}`, {
    method: options.method || 'GET',
    headers: supabaseHeaders(key, {
      'Content-Type': 'application/json',
      ...(options.prefer ? { Prefer: options.prefer } : {}),
    }),
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    signal: AbortSignal.timeout(10000),
  });
  const text = await response.text();
  if (!response.ok) {
    let remoteError = {};
    try {
      remoteError = JSON.parse(text);
    } catch {}
    const error = new Error('The database operation could not be completed.');
    error.statusCode = 502;
    if (remoteError.code === 'P0001' && remoteError.message === 'STATE_VERSION_CONFLICT') {
      error.statusCode = 409;
      error.message = 'Application data changed in another session. Reload the page before saving again.';
    } else if (remoteError.code === '23505') {
      error.statusCode = 409;
      error.message = 'That username or email is already in use.';
    }
    throw error;
  }
  return text ? JSON.parse(text) : null;
}

async function readState() {
  const rows = await supabase('app_state', 'id=eq.main&select=payload,version&limit=1');
  if (!rows.length) return { state: structuredClone(EMPTY_STATE), version: 0 };
  const version = Number(rows[0].version);
  if (!Number.isSafeInteger(version) || version < 0 || !rows[0].payload || typeof rows[0].payload !== 'object') {
    throw new Error('Supabase application state is invalid.');
  }
  return { state: rows[0].payload, version };
}

async function writeState(state, expectedVersion, authUsers = [], removedUserIds = []) {
  await supabase('rpc/save_app_state', '', {
    method: 'POST',
    body: {
      p_payload: state,
      p_expected_version: expectedVersion,
      p_auth_users: authUsers,
      p_removed_user_ids: removedUserIds,
    },
  });
}

async function readAuthUsers() {
  return supabase('app_auth_users', 'select=user_id,login_email,login_username,password_hash,password_salt,role,status,is_active');
}

async function updateAuthPassword(userId, passwordHash, passwordSalt) {
  const rows = await supabase('app_auth_users', `user_id=eq.${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    prefer: 'return=representation',
    body: { password_hash: passwordHash, password_salt: passwordSalt, updated_at: new Date().toISOString() },
  });
  if (!rows?.length) {
    const error = new Error('Sign in again before changing your password.');
    error.statusCode = 401;
    throw error;
  }
}

const normalize = (value) => String(value || '').trim().toLowerCase();
const passwordFields = new Set(['password', 'passwordHash', 'passwordSalt']);
const safeUser = (user) => Object.fromEntries(Object.entries(user).filter(([key]) => !passwordFields.has(key)));
function validAttachment(file, maxBytes = 600 * 1024) {
  if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 180 ||
      /[\/\\\u0000-\u001f\u007f]/.test(file.name) ||
      !['image/png', 'image/jpeg', 'image/webp', 'application/pdf'].includes(file.type) ||
      typeof file.data !== 'string') return false;
  const prefix = `data:${file.type};base64,`;
  if (!file.data.startsWith(prefix)) return false;
  const encoded = file.data.slice(prefix.length);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return false;
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length > maxBytes) return false;
  if (file.type === 'image/png') return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (file.type === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (file.type === 'image/webp') return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  return bytes.length >= 5 && bytes.toString('ascii', 0, 5) === '%PDF-';
}

function validateStateCollections(state) {
  for (const field of STATE_COLLECTIONS) {
    if (state[field] === undefined) continue;
    if (!Array.isArray(state[field]) || state[field].length > MAX_RECORDS) {
      const error = new Error(`The ${field} collection is invalid or too large.`);
      error.statusCode = 400;
      throw error;
    }
    const ids = new Set();
    for (const record of state[field]) {
      if (!record || typeof record !== 'object' || Array.isArray(record) ||
          typeof record.id !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(record.id) || ids.has(record.id)) {
        const error = new Error(`The ${field} collection contains an invalid or duplicate identifier.`);
        error.statusCode = 400;
        throw error;
      }
      ids.add(record.id);
    }
  }
  if (state.users?.some((user) => !['admin', 'staff', 'staff-pending', 'resident'].includes(user.role))) {
    const error = new Error('A user account has an invalid role.');
    error.statusCode = 400;
    throw error;
  }
}

function safeStateFor(state, user) {
  if (!user) return structuredClone(EMPTY_STATE);
  const users = (state.users || []).map(safeUser);
  if (user.role !== 'resident') return { ...state, users };
  const settings = state.settings || {};
  return {
    nextRef: state.nextRef,
    nextPaymentNumber: state.nextPaymentNumber,
    nextQueueNumber: state.nextQueueNumber,
    queueState: {},
    staffRoleMigrationV1: state.staffRoleMigrationV1,
    docsMigrationV2: state.docsMigrationV2,
    users: users.filter((item) => item.id === user.id),
    requests: (state.requests || []).filter((item) => item.userId === user.id),
    activities: [],
    notifications: (state.notifications || []).filter((item) => item.userId === user.id),
    staffIncome: [],
    masterResidents: [],
    settings: {
      barangay: settings.barangay,
      municipality: settings.municipality,
      province: settings.province,
      puroks: settings.puroks,
      documents: settings.documents,
      pickupSlots: settings.pickupSlots,
      payment: settings.payment,
    },
  };
}

function cookieValue(headers, name) {
  const cookie = headers.cookie || headers.Cookie || '';
  for (const part of cookie.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return '';
}

function sign(payload, secret) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function verify(token, secret) {
  const [encoded, signature] = String(token || '').split('.');
  if (!encoded || !signature) return null;
  const expected = crypto.createHmac('sha256', secret).update(encoded).digest();
  let actual;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    return payload.exp > Math.floor(Date.now() / 1000) ? payload : null;
  } catch {
    return null;
  }
}

async function authenticatedUser(event, authUsers, state) {
  const { secret } = config();
  const payload = verify(cookieValue(event.headers || {}, SESSION_COOKIE), secret);
  if (!payload?.userId) return null;
  const account = authUsers.find((item) => item.user_id === payload.userId);
  const user = (state.users || []).find((item) => item.id === payload.userId);
  const credentialVersion = account
    ? crypto.createHash('sha256').update(account.password_salt).digest('hex')
    : '';
  if (!account || !user || !account.is_active || account.role !== user.role ||
      payload.credentialVersion !== credentialVersion) return null;
  if (user.role === 'staff-pending') return null;
  if (user.status === 'Pending Verification' || user.status === 'Rejected') return null;
  return { ...safeUser(user), id: user.id, role: user.role };
}

function cookieHeaders(token, secure, remember) {
  const attributes = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (secure) attributes.push('Secure');
  if (remember) attributes.push(`Max-Age=${60 * 60 * 24 * 30}`);
  return { 'Set-Cookie': attributes.join('; ') };
}

function clearCookie(secure) {
  return {
    'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`,
  };
}

function isSecureRequest(event) {
  return (event.headers?.['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function assertSameOrigin(event) {
  const origin = event.headers?.origin;
  const host = event.headers?.host;
  let originHost;
  try {
    originHost = origin ? new URL(origin).host : null;
  } catch {
    originHost = null;
  }
  if (origin && (!originHost || (host && originHost.toLowerCase() !== host.toLowerCase()))) {
    const error = new Error('Cross-origin request rejected.');
    error.statusCode = 403;
    throw error;
  }
}

async function readBody(event) {
  const body = event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64').toString('utf8')
    : event.body || '';
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
    const error = new Error('Request body is too large.');
    error.statusCode = 413;
    throw error;
  }
  try {
    return JSON.parse(body);
  } catch {
    const error = new Error('Invalid JSON body.');
    error.statusCode = 400;
    throw error;
  }
}

async function passwordHash(password, salt) {
  return (await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })).toString('hex');
}

function clientAddress(event) {
  const headers = event.headers || {};
  const forwarded = headers['x-forwarded-for'] || headers['X-Forwarded-For'] || '';
  return String(headers['x-nf-client-connection-ip'] || headers['X-Nf-Client-Connection-Ip'] ||
    event.requestContext?.identity?.sourceIp || forwarded.split(',').pop() || 'unknown').trim().slice(0, 100);
}

function failedLoginResponse(event) {
  const now = Date.now();
  for (const [key, attempt] of loginAttempts) {
    if (attempt.resetAt <= now) loginAttempts.delete(key);
  }
  if (loginAttempts.size > 5000) loginAttempts.delete(loginAttempts.keys().next().value);
  const key = clientAddress(event);
  const attempt = loginAttempts.get(key);
  if (attempt && attempt.count >= LOGIN_LIMIT) {
    const seconds = Math.max(1, Math.ceil((attempt.resetAt - now) / 1000));
    return jsonResponse(429, { error: 'Too many sign-in attempts. Try again later.' }, { 'Retry-After': String(seconds) });
  }
  const next = attempt || { count: 0, resetAt: now + LOGIN_WINDOW_MS };
  next.count += 1;
  loginAttempts.set(key, next);
  return jsonResponse(401, { error: 'Invalid login. Check your credentials and try again.' });
}

async function login(event) {
  assertSameOrigin(event);
  const body = await readBody(event);
  const identifier = normalize(body.login);
  if (!identifier || identifier.length > 254 || typeof body.password !== 'string' || body.password.length > 1024) {
    return jsonResponse(400, { error: 'Enter your username or email and password.' });
  }
  const [authUsers, { state }] = await Promise.all([readAuthUsers(), readState()]);
  const account = authUsers.find((item) =>
    normalize(item.login_email) === identifier || normalize(item.login_username) === identifier);
  if (!account || !account.password_hash || !account.password_salt) {
    await passwordHash(body.password, 'missing-account-salt');
    return failedLoginResponse(event);
  }
  const calculated = await passwordHash(body.password, account.password_salt);
  const expected = Buffer.from(account.password_hash, 'hex');
  const actual = Buffer.from(calculated, 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return failedLoginResponse(event);
  }
  loginAttempts.delete(clientAddress(event));
  const user = state.users.find((item) => item.id === account.user_id);
  if (!user || !account.is_active || user.isActive === false) {
    return jsonResponse(403, { error: 'This account is inactive. Contact the barangay administrator.' });
  }
  if (user.role === 'staff-pending') {
    return jsonResponse(403, { error: 'Your staff access request is waiting for administrator approval.' });
  }
  if (user.status === 'Pending Verification') {
    return jsonResponse(403, { error: 'Your account is still waiting for barangay verification.' });
  }
  if (user.status === 'Rejected') {
    return jsonResponse(403, { error: `Registration rejected: ${user.reason || 'Please contact the Barangay Hall.'}` });
  }
  if (body.role && body.role !== user.role) {
    return jsonResponse(403, { error: 'Choose the correct account type and try again.' });
  }
  const { secret } = config();
  const ttl = body.remember ? 60 * 60 * 24 * 30 : SESSION_SECONDS;
  const credentialVersion = crypto.createHash('sha256').update(account.password_salt).digest('hex');
  const token = sign({ userId: user.id, exp: Math.floor(Date.now() / 1000) + ttl, credentialVersion }, secret);
  return jsonResponse(200, { ok: true, user: { id: user.id } }, cookieHeaders(token, isSecureRequest(event), Boolean(body.remember)));
}

async function changePassword(event, actor, authUsers) {
  assertSameOrigin(event);
  if (!actor) return jsonResponse(401, { error: 'Sign in before changing your password.' });
  const body = await readBody(event);
  if (typeof body.currentPassword !== 'string' || body.currentPassword.length > 1024 ||
      typeof body.newPassword !== 'string' || body.newPassword.length < 12 || body.newPassword.length > 1024) {
    return jsonResponse(400, { error: 'Enter your current password and a new password with at least 12 characters.' });
  }
  const account = authUsers.find((item) => item.user_id === actor.id);
  if (!account) return jsonResponse(401, { error: 'Sign in again before changing your password.' });
  const currentHash = await passwordHash(body.currentPassword, account.password_salt);
  const expected = Buffer.from(account.password_hash, 'hex');
  const actual = Buffer.from(currentHash, 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return jsonResponse(401, { error: 'The current password is incorrect.' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const password_hash = await passwordHash(body.newPassword, salt);
  await updateAuthPassword(account.user_id, password_hash, salt);
  return jsonResponse(200, { ok: true });
}

async function registerUnauthenticated(state, storedState, version, expectedVersion) {
  if (!(storedState.users || []).some((user) => user.role === 'admin')) {
    return jsonResponse(503, { error: 'The application has not been initialized. Complete the local database migration first.' });
  }
  if (expectedVersion !== version) {
    return jsonResponse(409, { error: 'Application data changed in another session. Reload the page before registering again.' });
  }
  const incomingUsers = Array.isArray(state.users) ? state.users : [];
  const oldIds = new Set((storedState.users || []).map((item) => item.id));
  const newUsers = incomingUsers.filter((item) => item && !oldIds.has(item.id));
  if (newUsers.length === 0) return jsonResponse(200, { ok: true, version });
  if (newUsers.length !== 1 || incomingUsers.length !== 1) {
    return jsonResponse(403, { error: 'Only one new account may be registered at a time.' });
  }
  const user = newUsers[0];
  const allowedResident = user.role === 'resident' && user.status === 'Pending Verification';
  const allowedStaff = user.role === 'staff-pending';
  const validId = typeof user.id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(user.id);
  const validIdentity = typeof user.name === 'string' && user.name.trim().length <= 100 &&
    typeof user.email === 'string' && user.email.trim().length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(user.email || '').trim()) &&
    typeof user.username === 'string' && user.username.trim().length <= (allowedResident ? 20 : 40);
  const validRoleDetails = allowedResident
    ? typeof user.address === 'string' && user.address.trim().length > 0 && user.address.length <= 180 &&
      typeof user.phone === 'string' && user.phone.trim().length > 0 && user.phone.length <= 25 &&
      typeof user.idType === 'string' && user.idType.length > 0 &&
      typeof user.idNumber === 'string' && user.idNumber.trim().length > 0 && user.idNumber.length <= 50 &&
      typeof user.purok === 'string' && user.purok.trim().length > 0
    : typeof user.title === 'string' && user.title.trim().length > 0 && user.title.length <= 100;
  if ((!allowedResident && !allowedStaff) || !validId || !validIdentity || !validRoleDetails ||
      typeof user.password !== 'string' || user.password.length < 8 || user.password.length > 1024) {
    return jsonResponse(400, { error: 'The registration is incomplete or invalid.' });
  }
  const username = normalize(user.username);
  const email = normalize(user.email);
  const duplicates = (storedState.users || []).some((existing) =>
    (email && normalize(existing.email) === email) ||
    (username && normalize(existing.username) === username));
  if (duplicates) return jsonResponse(409, { error: 'That username or email is already in use.' });

  const authUsers = await readAuthUsers();
  const duplicateLogin = authUsers.some((existing) =>
    (email && normalize(existing.login_email) === email) ||
    (username && normalize(existing.login_username) === username));
  if (duplicateLogin) return jsonResponse(409, { error: 'That username or email is already in use.' });

  const salt = crypto.randomBytes(16).toString('hex');
  const password_hash = await passwordHash(user.password, salt);
  const next = structuredClone(storedState);
  const savedUser = safeUser(user);
  next.users.push(savedUser);
  if (Array.isArray(next.notifications)) {
    next.notifications.push({
      id: crypto.randomUUID(),
      userId: 'admin',
      title: allowedResident ? 'New resident registration' : 'New staff sign-up request',
      message: `${user.name || 'A user'} submitted an account request.`,
      read: false,
      time: new Date().toISOString(),
    });
  }
  await writeState(next, version, [{
    user_id: user.id,
    login_email: email || null,
    login_username: username || null,
    password_hash,
    password_salt: salt,
    role: user.role,
    status: user.status || null,
    is_active: user.isActive !== false,
  }], []);
  const nextVersion = version + 1;
  return jsonResponse(200, { ok: true, version: nextVersion });
}

function mergeResidentState(incoming, storedState, actor) {
  const next = structuredClone(storedState);
  const user = (incoming.users || []).find((item) => item.id === actor.id);
  const existingUser = (storedState.users || []).find((item) => item.id === actor.id);
  if ((incoming.users || []).length !== 1 || !user || !existingUser ||
      user.role !== 'resident' || user.status !== existingUser.status) {
    const error = new Error('Resident account changes are not permitted.');
    error.statusCode = 403;
    throw error;
  }
  const mergedUser = { ...existingUser, ...safeUser(user) };
  for (const field of ['id', 'role', 'status', 'isActive', 'username']) mergedUser[field] = existingUser[field];
  next.users = (storedState.users || []).map((item) => item.id === actor.id ? mergedUser : item);
  const ownRequests = incoming.requests;
  if (!Array.isArray(ownRequests) || ownRequests.some((item) =>
    !item || typeof item.id !== 'string' || item.userId !== actor.id)) {
    const error = new Error('You can only update your own requests.');
    error.statusCode = 403;
    throw error;
  }
  const priorRequests = new Map((storedState.requests || []).filter((item) => item.userId === actor.id).map((item) => [item.id, item]));
  const otherRequestIds = new Set((storedState.requests || []).filter((item) => item.userId !== actor.id).map((item) => item.id));
  const incomingRequestIds = ownRequests.map((item) => item.id);
  if (new Set(incomingRequestIds).size !== incomingRequestIds.length ||
      incomingRequestIds.some((id) => otherRequestIds.has(id))) {
    const error = new Error('A request identifier is duplicated or belongs to another account.');
    error.statusCode = 409;
    throw error;
  }
  const refs = new Set((storedState.requests || []).map((item) => item.ref).filter(Boolean));
  const queues = new Set((storedState.requests || []).map((item) => item.queueNumber).filter(Boolean));
  let nextRef = Number(storedState.nextRef) || 1;
  let nextQueueNumber = Number(storedState.nextQueueNumber) || 1;
  const newRefs = {};
  const protectedRequestFields = [
    'status', 'payment', 'queueStatus', 'queueNumber', 'queueHistory', 'history',
    'completedAt', 'completedBy', 'remarks', 'verifiedBy', 'verifiedAt',
    'fee', 'paymentPreference', 'document', 'ref', 'qrToken', 'createdAt',
  ];
  const requests = ownRequests.map((item) => {
    const previous = priorRequests.get(item.id);
    if (!previous) {
      const documents = Array.isArray(storedState.settings?.documents)
        ? storedState.settings.documents
        : DEFAULT_DOCUMENTS;
      const selectedDocument = documents.find((document) => document.name === item.document);
      if (!selectedDocument || !validAttachment(item.purokClearance)) {
        const error = new Error('Choose a valid document and attach a supported file under 600 KB.');
        error.statusCode = 400;
        throw error;
      }
      const created = { ...item, status: 'Pending' };
      for (const field of protectedRequestFields) delete created[field];
      created.status = 'Pending';
      created.fee = Number(selectedDocument.fee) || 0;
      if (created.fee > 0 && !['Online', 'Cash'].includes(item.paymentPreference)) {
        const error = new Error('Choose a valid payment method for this document.');
        error.statusCode = 400;
        throw error;
      }
      created.paymentPreference = created.fee > 0 && ['Online', 'Cash'].includes(item.paymentPreference)
        ? item.paymentPreference
        : '';
      created.userId = actor.id;
      created.createdAt = new Date().toISOString();
      created.qrToken = crypto.randomUUID().replaceAll('-', '');
      created.queueStatus = 'Waiting';
      created.history = [{ status: 'Pending', time: created.createdAt, by: actor.name }];
      created.queueHistory = [];
      do {
        created.ref = `BSQ-${new Date().getFullYear()}-${String(nextRef++).padStart(4, '0')}`;
      } while (refs.has(created.ref));
      do {
        created.queueNumber = `Q-${String(nextQueueNumber++).padStart(3, '0')}`;
      } while (queues.has(created.queueNumber));
      refs.add(created.ref);
      queues.add(created.queueNumber);
      newRefs[item.id] = {
        ref: created.ref,
        queueNumber: created.queueNumber,
        qrToken: created.qrToken,
        fee: created.fee,
        status: created.status,
        queueStatus: created.queueStatus,
        createdAt: created.createdAt,
        history: created.history,
        queueHistory: created.queueHistory,
      };
      return created;
    }
    const merged = { ...previous, ...item, userId: actor.id };
    for (const field of protectedRequestFields) merged[field] = previous[field];
    if (previous.status === 'Returned' && item.status === 'Pending') {
      merged.status = 'Pending';
      merged.remarks = '';
      merged.history = [
        ...(previous.history || []),
        { status: 'Pending', time: new Date().toISOString(), by: actor.name, reason: 'Resident resubmitted corrected request' },
      ];
      if (!validAttachment(item.purokClearance)) {
        const error = new Error('Attach a supported file under 600 KB before resubmitting.');
        error.statusCode = 400;
        throw error;
      }
      merged.purokClearance = item.purokClearance;
    } else {
      merged.purokClearance = previous.purokClearance;
    }
    const paymentChanged = JSON.stringify(item.payment ?? null) !== JSON.stringify(previous.payment ?? null);
    const validPaymentSubmission = Number(previous.fee) > 0 && previous.paymentPreference === 'Online' &&
        (!previous.payment || previous.payment.status === 'Rejected') &&
        item.payment?.status === 'Pending Verification' && item.payment?.method &&
        Number(item.payment.amount) === Number(previous.fee) &&
        validAttachment({
          name: item.payment.receiptName,
          type: item.payment.receiptType,
          data: item.payment.receiptData,
        }, 1024 * 1024);
    if (paymentChanged && item.payment?.status === 'Pending Verification' && !validPaymentSubmission) {
      const error = new Error('The payment submission is invalid or this request is not awaiting online payment.');
      error.statusCode = 400;
      throw error;
    }
    if (paymentChanged && validPaymentSubmission) {
      merged.payment = {
        id: item.payment.id,
        amount: Number(previous.fee),
        transactionReference: String(item.payment.transactionReference || '').trim().slice(0, 100),
        method: String(item.payment.method).slice(0, 40),
        receiptData: item.payment.receiptData,
        receiptType: item.payment.receiptType,
        receiptName: item.payment.receiptName,
        time: new Date().toISOString(),
        by: actor.name,
        status: 'Pending Verification',
      };
      merged.history = [
        ...(previous.history || []),
        { status: 'Payment Submitted', time: merged.payment.time, by: actor.name },
      ];
    }
    return merged;
  });
  next.requests = [
    ...(storedState.requests || []).filter((item) => item.userId !== actor.id),
    ...requests,
  ];
  const ownNotifications = (incoming.notifications || []);
  const oldNotifications = new Map((storedState.notifications || []).filter((item) => item.userId === actor.id).map((item) => [item.id, item]));
  if ((incoming.notifications || []).some((item) => item.userId !== actor.id && item.userId !== 'admin')) {
    const error = new Error('You can only update your own notifications.');
    error.statusCode = 403;
    throw error;
  }
  const notifications = ownNotifications.map((item) => {
    const previous = oldNotifications.get(item.id);
    return previous ? { ...previous, read: Boolean(item.read) } : null;
  }).filter(Boolean);
  const deletedRequests = [...priorRequests.values()].filter((item) => !ownRequests.some((request) => request.id === item.id));
  const canCancel = (request) =>
    (!request.payment || request.payment.status === 'Rejected') &&
    ['Pending', 'Returned'].includes(request.status);
  if (deletedRequests.some((request) => !canCancel(request))) {
    const error = new Error('Only pending or returned unpaid requests can be cancelled.');
    error.statusCode = 403;
    throw error;
  }
  const adminNotifications = [];
  for (const request of requests) {
    const previous = priorRequests.get(request.id);
    if (!previous) {
      adminNotifications.push({
        id: crypto.randomUUID(),
        userId: 'admin',
        title: 'New document request',
        message: `${actor.name} submitted ${request.document} (${request.ref}).`,
        read: false,
        time: new Date().toISOString(),
      });
    } else if (previous.status === 'Returned' && request.status === 'Pending') {
      adminNotifications.push({
        id: crypto.randomUUID(),
        userId: 'admin',
        title: 'Request resubmitted',
        message: `${actor.name} resubmitted ${request.document} (${request.ref}).`,
        read: false,
        time: new Date().toISOString(),
      });
    } else if (previous.payment?.status !== 'Pending Verification' &&
        request.payment?.status === 'Pending Verification') {
      adminNotifications.push({
        id: crypto.randomUUID(),
        userId: 'admin',
        title: 'Payment submitted',
        message: `${actor.name} submitted payment for ${request.ref}.`,
        read: false,
        time: new Date().toISOString(),
      });
    }
  }
  for (const request of deletedRequests) {
    adminNotifications.push({
      id: crypto.randomUUID(),
      userId: 'admin',
      title: 'Document request deleted',
      message: `${actor.name} deleted ${request.document} (${request.ref}).`,
      read: false,
      time: new Date().toISOString(),
    });
  }
  next.notifications = [
    ...(storedState.notifications || []).filter((item) => item.userId !== actor.id),
    ...notifications,
    ...adminNotifications,
  ];
  next.nextRef = nextRef;
  next.nextQueueNumber = nextQueueNumber;
  return { next, newRefs };
}

function validateStaffChanges(incoming, storedState) {
  const oldUsers = storedState.users || [];
  const newUsers = Array.isArray(incoming.users) ? incoming.users : [];
  if (oldUsers.length !== newUsers.length) {
    const error = new Error('Staff cannot add or remove user accounts.');
    error.statusCode = 403;
    throw error;
  }
  const oldById = new Map(oldUsers.map((user) => [user.id, user]));
  for (const user of newUsers) {
    const old = oldById.get(user.id);
    if (!old || user.role !== old.role || user.password) {
      const error = new Error('Staff cannot change account roles or passwords.');
      error.statusCode = 403;
      throw error;
    }
    if (old.role === 'admin' && JSON.stringify(safeUser(user)) !== JSON.stringify(safeUser(old))) {
      const error = new Error('Staff cannot modify administrator accounts.');
      error.statusCode = 403;
      throw error;
    }
    if (old.role !== 'resident') {
      if (JSON.stringify(safeUser(user)) !== JSON.stringify(safeUser(old))) {
        const error = new Error('Staff cannot modify other staff accounts.');
        error.statusCode = 403;
        throw error;
      }
    } else {
      for (const field of ['id', 'role', 'isActive', 'username', 'password']) {
        if (user[field] !== old[field]) {
          const error = new Error('Staff cannot change protected resident account fields.');
          error.statusCode = 403;
          throw error;
        }
      }
    }
  }
}

async function saveDatabase(event, actor, storedState, version) {
  const body = await readBody(event);
  const incoming = body?.db;
  if (!incoming || typeof incoming !== 'object' || !Array.isArray(incoming.users)) {
    return jsonResponse(400, { error: 'Body must be { db: { users: [...], ... } }' });
  }
  if (!Number.isSafeInteger(body.version) || body.version < 0) {
    return jsonResponse(400, { error: 'Reload the page before saving application data.' });
  }
  if (body.version !== version) {
    return jsonResponse(409, { error: 'Application data changed in another session. Reload the page before saving again.' });
  }

  if (!actor) return registerUnauthenticated(incoming, storedState, version, body.version);

  let next;
  let newRefs = {};
  if (actor.role === 'resident') {
    ({ next, newRefs } = mergeResidentState(incoming, storedState, actor));
  } else {
    if (!incoming.users.some((user) => user && user.role === 'admin' && user.isActive !== false)) {
      return jsonResponse(400, { error: 'Refusing to save: no active administrator account present.' });
    }
    if (actor.role === 'staff') validateStaffChanges(incoming, storedState);
    next = { ...structuredClone(storedState), ...structuredClone(incoming) };
    if (actor.role === 'staff') {
      next.settings = { ...(storedState.settings || {}), pickupSlots: incoming.settings?.pickupSlots || storedState.settings?.pickupSlots };
      next.masterResidents = storedState.masterResidents || [];
    }
  }

  validateStateCollections(next);
  if (!next.users.some((user) => user.role === 'admin' && user.isActive !== false)) {
    return jsonResponse(400, { error: 'Refusing to save: keep at least one active administrator account.' });
  }

  const currentAuth = await readAuthUsers();
  const authById = new Map(currentAuth.map((item) => [item.user_id, item]));
  const authUpdates = [];
  for (const user of next.users || []) {
    const previous = authById.get(user.id);
    const hasPassword = typeof user.password === 'string' && user.password.length >= 8;
    if (previous && hasPassword) {
      return jsonResponse(400, { error: 'Existing passwords can only be changed through the account recovery process.' });
    }
    if (!previous && !hasPassword) {
      return jsonResponse(400, { error: `A password is required when creating account ${user.username || user.email || user.id}.` });
    }
    const salt = hasPassword ? crypto.randomBytes(16).toString('hex') : previous.password_salt;
    const password_hash = hasPassword ? await passwordHash(user.password, salt) : previous.password_hash;
    authUpdates.push({
      user_id: user.id,
      login_email: normalize(user.email) || null,
      login_username: normalize(user.username) || null,
      password_hash,
      password_salt: salt,
      role: user.role,
      status: user.status || null,
      is_active: user.isActive !== false,
    });
  }
  for (const column of ['login_email', 'login_username']) {
    const seen = new Set();
    for (const user of authUpdates) {
      if (!user[column]) continue;
      const value = normalize(user[column]);
      if (seen.has(value)) return jsonResponse(409, { error: `That ${column === 'login_email' ? 'email' : 'username'} is already in use.` });
      seen.add(value);
    }
  }
  next.users = (next.users || []).map(safeUser);
  const retainedIds = new Set(next.users.map((user) => user.id));
  const removedIds = currentAuth.filter((item) => !retainedIds.has(item.user_id)).map((item) => item.user_id);
  const nextVersion = version + 1;
  await writeState(next, version, authUpdates, removedIds);
  return jsonResponse(200, {
    ok: true,
    version: nextVersion,
    nextRef: next.nextRef,
    nextQueueNumber: next.nextQueueNumber,
    newRefs,
  });
}

function routePath(event) {
  const pathname = new URL(event.rawUrl || `https://${event.headers?.host || 'localhost'}${event.path || '/'}`).pathname;
  if (pathname.startsWith('/api/')) return pathname.slice(4);
  const functionPrefix = '/.netlify/functions/api';
  if (pathname.startsWith(functionPrefix)) return pathname.slice(functionPrefix.length) || '/';
  return pathname;
}

async function healthCheck() {
  try {
    const [stateRows, adminRows] = await Promise.all([
      supabase('app_state', 'id=eq.main&select=id&limit=1'),
      supabase('app_auth_users', 'role=eq.admin&is_active=eq.true&select=user_id&limit=1'),
    ]);
    if (!stateRows.length || !adminRows.length) return jsonResponse(503, { ok: false });
    return jsonResponse(200, { ok: true, authMode: true });
  } catch (error) {
    console.error('Supabase health check failed:', error.message);
    return jsonResponse(503, { ok: false });
  }
}

exports.validateConfiguration = () => { config(); };

exports.handler = async (event) => {
  try {
    const route = routePath(event);
    const method = event.httpMethod;
    if (route === '/health' && method === 'GET') return await healthCheck();

    if (route === '/auth/login' && method === 'POST') return await login(event);
    if (route === '/auth/logout' && method === 'POST') {
      assertSameOrigin(event);
      return jsonResponse(200, { ok: true }, clearCookie(isSecureRequest(event)));
    }

    const [{ state, version }, authUsers] = await Promise.all([readState(), readAuthUsers()]);
    const actor = await authenticatedUser(event, authUsers, state);
    if (route === '/db/version' && method === 'GET' && !actor) {
      return jsonResponse(401, { error: 'Sign in to check application data.' });
    }

    if (route === '/auth/change-password' && method === 'POST') {
      return await changePassword(event, actor, authUsers);
    }
    if (route === '/db' && method === 'GET') {
      if (!actor) return jsonResponse(200, { empty: false, version, db: safeStateFor(state, null) });
      return jsonResponse(200, { empty: false, version, db: safeStateFor(state, actor) });
    }
    if (route === '/db/version' && method === 'GET') return jsonResponse(200, { version });
    if (route === '/db' && method === 'PUT') {
      assertSameOrigin(event);
      return await saveDatabase(event, actor, state, version);
    }
    return jsonResponse(404, { error: 'Unknown API route.' });
  } catch (error) {
    if (!error.statusCode || error.statusCode >= 500) console.error('Netlify API request failed:', error);
    return jsonResponse(error.statusCode || 500, { error: error.statusCode ? error.message : 'The API request could not be completed.' });
  }
};
