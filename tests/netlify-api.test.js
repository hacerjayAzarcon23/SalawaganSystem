'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { promisify } = require('node:util');

const { handler } = require('../netlify/functions/api');
const scrypt = promisify(crypto.scrypt);
const originalFetch = global.fetch;
const salt = 'test-salt';
let mockState;
let mockVersion;
let mockAuthUsers;
let writes;
let passwordHash;
let forceVersionRace;
let lastSupabaseHeaders;

const baseState = {
  users: [
    { id: 'resident-1', role: 'resident', name: 'Resident One', email: 'one@example.test', username: 'one', status: 'Active / Verified', isActive: true },
    { id: 'resident-2', role: 'resident', name: 'Resident Two', email: 'two@example.test', username: 'two', status: 'Active / Verified', isActive: true },
    { id: 'admin-1', role: 'admin', name: 'Admin', username: 'admin', status: 'Active / Verified', isActive: true },
    { id: 'staff-1', role: 'staff', name: 'Staff', username: 'staff', status: 'Active / Verified', isActive: true },
  ],
  requests: [
    { id: 'request-1', userId: 'resident-1', ref: 'BSQ-2026-0001', status: 'Pending', purpose: 'Own request' },
    { id: 'request-2', userId: 'resident-2', ref: 'BSQ-2026-0002', status: 'Pending', purpose: 'Private request' },
  ],
  activities: [{ id: 'activity-1', action: 'Private activity' }],
  notifications: [{ id: 'notice-1', userId: 'resident-1', title: 'Own notice', read: false }],
  staffIncome: [{ id: 'income-1', amount: 100 }],
  masterResidents: [{ name: 'Private master list record' }],
  settings: {
    payment: { accountNumber: 'private-setting' },
    documents: [{ name: 'Clearance', fee: 10 }],
  },
  nextRef: 3,
  nextQueueNumber: 3,
};

test.beforeEach(async () => {
  writes = [];
  mockState = structuredClone(baseState);
  mockVersion = 7;
  forceVersionRace = false;
  lastSupabaseHeaders = null;
  process.env.SUPABASE_URL = 'https://supabase.example.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
  process.env.APP_SESSION_SECRET = 'test-session-secret-with-sufficient-length';
  passwordHash = (await scrypt('correct horse battery staple', salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  })).toString('hex');
  mockAuthUsers = mockState.users.map((user) => ({
    user_id: user.id,
    login_email: user.email || null,
    login_username: user.username || null,
    password_hash: passwordHash,
    password_salt: salt,
    role: user.role,
    status: user.status,
    is_active: true,
  }));
  global.fetch = async (input, options = {}) => {
    const url = new URL(input);
    lastSupabaseHeaders = options.headers;
    if (url.pathname.endsWith('/rpc/save_app_state')) {
      const body = JSON.parse(options.body);
      writes.push({ path: url.pathname, body });
      if (forceVersionRace) {
        forceVersionRace = false;
        mockVersion += 1;
      }
      if (body.p_expected_version !== mockVersion) {
        return Response.json({ code: 'P0001', message: 'STATE_VERSION_CONFLICT' }, { status: 400 });
      }
      const authById = new Map(mockAuthUsers.map((user) => [user.user_id, user]));
      for (const user of body.p_auth_users) authById.set(user.user_id, user);
      for (const id of body.p_removed_user_ids) authById.delete(id);
      mockAuthUsers = [...authById.values()];
      mockState = structuredClone(body.p_payload);
      mockVersion += 1;
      return Response.json(mockVersion);
    }
    if (url.pathname.endsWith('/app_auth_users') && options.method === 'PATCH') {
      const id = decodeURIComponent(url.searchParams.get('user_id').replace('eq.', ''));
      const account = mockAuthUsers.find((user) => user.user_id === id);
      if (!account) return Response.json([]);
      Object.assign(account, JSON.parse(options.body));
      writes.push({ path: url.pathname, body: JSON.parse(options.body) });
      return Response.json([account]);
    }
    if (url.pathname.endsWith('/app_state')) {
      if (url.searchParams.get('select') === 'id') return Response.json([{ id: 'main' }]);
      return Response.json([{ payload: structuredClone(mockState), version: mockVersion }]);
    }
    if (url.pathname.endsWith('/app_auth_users')) return Response.json(structuredClone(mockAuthUsers));
    throw new Error(`Unexpected Supabase request: ${url.pathname}`);
  };
});

test.afterEach(() => {
  global.fetch = originalFetch;
});

const event = (route, method = 'GET', body, cookie = '', ip = '203.0.113.10') => ({
  httpMethod: method,
  rawUrl: `https://salawagan.example.test/api${route}`,
  path: `/api${route}`,
  headers: {
    host: 'salawagan.example.test',
    origin: 'https://salawagan.example.test',
    'x-forwarded-proto': 'https',
    'x-forwarded-for': ip,
    ...(cookie ? { cookie } : {}),
  },
  body: body === undefined ? undefined : JSON.stringify(body),
});

async function login(username, role, ip) {
  return handler(event('/auth/login', 'POST', {
    login: username,
    password: 'correct horse battery staple',
    role,
  }, '', ip));
}

function sessionCookie(response) {
  return response.headers['Set-Cookie'].split(';')[0];
}

function pdfData() {
  return `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n').toString('base64')}`;
}

test('unauthenticated reads do not disclose state or settings', async () => {
  const response = await handler(event('/db'));
  const body = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(body.db.users, []);
  assert.deepEqual(body.db.requests, []);
  assert.deepEqual(body.db.settings, {});
});

test('unauthenticated callers cannot inspect the database version or change existing records', async () => {
  const versionResponse = await handler(event('/db/version'));
  assert.equal(versionResponse.statusCode, 401);

  const response = await handler(event('/db', 'PUT', {
    version: 7,
    db: { users: [{ ...mockState.users.find((user) => user.id === 'admin-1'), name: 'Changed by guest' }] },
  }));
  assert.equal(response.statusCode, 200);
  assert.equal(mockState.users.find((user) => user.id === 'admin-1').name, 'Admin');
  assert.equal(writes.length, 0);
});

test('public registration stores only a password hash and uses the atomic state write', async () => {
  const response = await handler(event('/db', 'PUT', {
    version: 7,
    db: {
      users: [{
        id: 'resident-new',
        role: 'resident',
        name: 'New Resident',
        address: 'Purok 1',
        phone: '09123456789',
        email: 'new@example.test',
        username: 'new.user',
        idType: 'PhilSys ID',
        idNumber: '12345',
        purok: 'Purok 1',
        status: 'Pending Verification',
        password: 'temporary-password',
      }],
    },
  }));
  assert.equal(response.statusCode, 200);
  const stateWrite = writes.find((write) => write.path.endsWith('/rpc/save_app_state'));
  const authRecord = stateWrite.body.p_auth_users.find((user) => user.user_id === 'resident-new');
  assert.ok(authRecord);
  assert.notEqual(authRecord.password_hash, 'temporary-password');
  assert.equal(stateWrite.body.p_payload.users.at(-1).password, undefined);
  assert.equal(stateWrite.body.p_payload.users.at(-1).status, 'Pending Verification');
  assert.equal(mockState.users.some((user) => user.id === 'resident-new'), true);
});

test('administrator and staff logins receive secure role-bound sessions', async () => {
  const admin = await login('admin', 'admin', '203.0.113.11');
  const staff = await login('staff', 'staff', '203.0.113.12');
  for (const response of [admin, staff]) {
    assert.equal(response.statusCode, 200);
    assert.match(response.headers['Set-Cookie'], /HttpOnly/);
    assert.match(response.headers['Set-Cookie'], /Secure/);
    assert.match(response.headers['Set-Cookie'], /SameSite=Strict/);
  }
});

test('resident login returns an HTTP-only secure session cookie', async () => {
  const response = await login('one@example.test', 'resident', '203.0.113.13');
  assert.equal(response.statusCode, 200);
  assert.match(response.headers['Set-Cookie'], /HttpOnly/);
  assert.match(response.headers['Set-Cookie'], /Secure/);
  assert.match(response.headers['Set-Cookie'], /SameSite=Strict/);
});

test('resident reads are scoped and omit credentials and other residents data', async () => {
  const loginResponse = await login('one', 'resident', '203.0.113.14');
  const response = await handler(event('/db', 'GET', undefined, sessionCookie(loginResponse)));
  const body = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(body.db.users.map((user) => user.id), ['resident-1']);
  assert.deepEqual(body.db.requests.map((request) => request.id), ['request-1']);
  assert.deepEqual(body.db.activities, []);
  assert.deepEqual(body.db.staffIncome, []);
  assert.deepEqual(body.db.masterResidents, []);
  assert.equal('password' in body.db.users[0], false);
  assert.equal(body.db.settings.payment.accountNumber, 'private-setting');
});

test('resident request creation validates uploaded files and uses server-controlled request fields', async () => {
  const loginResponse = await login('one', 'resident', '203.0.113.15');
  const response = await handler(event('/db', 'PUT', {
    version: 7,
    db: {
      users: [mockState.users[0]],
      requests: [
        mockState.requests[0],
        {
          id: 'request-new',
          userId: 'resident-1',
          ref: mockState.requests[0].ref,
          queueNumber: mockState.requests[0].queueNumber,
          qrToken: 'guessable-token',
          document: 'Clearance',
          fee: 0,
          status: 'Completed',
          purpose: 'New request',
          paymentPreference: 'Online',
          purokClearance: { name: 'proof.pdf', type: 'application/pdf', data: pdfData() },
        },
      ],
      notifications: [{ id: 'notice-1', userId: 'resident-1', read: false }],
    },
  }, sessionCookie(loginResponse)));
  const result = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.notEqual(result.newRefs['request-new'].ref, mockState.requests[0].ref);
  assert.notEqual(result.newRefs['request-new'].qrToken, 'guessable-token');
  assert.equal(result.newRefs['request-new'].fee, 10);
  assert.equal(result.newRefs['request-new'].status, 'Pending');
  assert.equal(result.newRefs['request-new'].queueStatus, 'Waiting');
});

test('resident request creation rejects a file whose data does not match its declared type', async () => {
  const loginResponse = await login('one', 'resident', '203.0.113.22');
  const response = await handler(event('/db', 'PUT', {
    version: 7,
    db: {
      users: [mockState.users[0]],
      requests: [
        mockState.requests[0],
        {
          id: 'request-invalid-file',
          userId: 'resident-1',
          document: 'Clearance',
          purpose: 'Test request',
          paymentPreference: 'Online',
          purokClearance: { name: 'proof.pdf', type: 'application/pdf', data: 'data:application/pdf;base64,QQ==' },
        },
      ],
      notifications: [{ id: 'notice-1', userId: 'resident-1', read: false }],
    },
  }, sessionCookie(loginResponse)));
  assert.equal(response.statusCode, 400);
  assert.equal(writes.length, 0);
});

test('resident cannot save another resident records', async () => {
  const loginResponse = await login('one', 'resident', '203.0.113.16');
  const response = await handler(event('/db', 'PUT', {
    version: 7,
    db: {
      users: [mockState.users[0]],
      requests: [mockState.requests[0], { ...mockState.requests[1] }],
      notifications: [],
    },
  }, sessionCookie(loginResponse)));
  assert.equal(response.statusCode, 403);
  assert.equal(writes.length, 0);
});

test('administrator user management hashes new passwords and persists profile/auth data together', async () => {
  const loginResponse = await login('admin', 'admin', '203.0.113.17');
  const next = structuredClone(mockState);
  next.users.push({
    id: 'staff-new',
    role: 'staff',
    name: 'New Staff',
    username: 'new.staff',
    email: 'new.staff@example.test',
    title: 'Barangay Clerk',
    status: 'Active / Verified',
    isActive: true,
    password: 'staff-password',
  });
  const response = await handler(event('/db', 'PUT', { version: 7, db: next }, sessionCookie(loginResponse)));
  assert.equal(response.statusCode, 200);
  const account = mockAuthUsers.find((user) => user.user_id === 'staff-new');
  assert.ok(account);
  assert.notEqual(account.password_hash, 'staff-password');
  assert.equal(mockState.users.find((user) => user.id === 'staff-new').password, undefined);
});

test('staff request processing, activity and notification changes persist for subsequent reads', async () => {
  const loginResponse = await login('staff', 'staff', '203.0.113.18');
  const cookie = sessionCookie(loginResponse);
  const next = structuredClone(mockState);
  next.requests[0].status = 'Processing';
  next.activities.push({ id: 'activity-2', action: 'Processed request' });
  next.notifications.push({ id: 'notice-2', userId: 'resident-1', title: 'Request processing', read: false });
  const save = await handler(event('/db', 'PUT', { version: 7, db: next }, cookie));
  assert.equal(save.statusCode, 200);

  const read = await handler(event('/db', 'GET', undefined, cookie));
  const persisted = JSON.parse(read.body);
  assert.equal(read.statusCode, 200);
  assert.equal(persisted.db.requests[0].status, 'Processing');
  assert.equal(persisted.db.activities.length, 2);
  assert.equal(persisted.db.notifications.length, 2);
});

test('stale versions and duplicate IDs are rejected without writing', async () => {
  const loginResponse = await login('admin', 'admin', '203.0.113.19');
  const cookie = sessionCookie(loginResponse);
  const stale = await handler(event('/db', 'PUT', { version: 6, db: structuredClone(mockState) }, cookie));
  assert.equal(stale.statusCode, 409);

  const duplicateState = structuredClone(mockState);
  duplicateState.requests.push({ ...duplicateState.requests[0] });
  const duplicate = await handler(event('/db', 'PUT', { version: 7, db: duplicateState }, cookie));
  assert.equal(duplicate.statusCode, 400);
  assert.equal(writes.length, 0);
});

test('a concurrent write conflict is reported instead of overwriting newer Supabase state', async () => {
  const loginResponse = await login('admin', 'admin', '203.0.113.20');
  forceVersionRace = true;
  const response = await handler(event('/db', 'PUT', {
    version: 7,
    db: { ...structuredClone(mockState), activities: [{ id: 'activity-stale', action: 'Stale write' }] },
  }, sessionCookie(loginResponse)));
  assert.equal(response.statusCode, 409);
  assert.equal(mockState.activities.some((activity) => activity.id === 'activity-stale'), false);
});

test('password changes update the stored hash and enforce strong new passwords', async () => {
  const loginResponse = await login('admin', 'admin', '203.0.113.21');
  const before = mockAuthUsers.find((user) => user.user_id === 'admin-1').password_hash;
  const response = await handler(event('/auth/change-password', 'POST', {
    currentPassword: 'correct horse battery staple',
    newPassword: 'a-new-password-longer-than-twelve',
  }, sessionCookie(loginResponse)));
  assert.equal(response.statusCode, 200);
  const after = mockAuthUsers.find((user) => user.user_id === 'admin-1').password_hash;
  assert.notEqual(after, before);
  assert.equal(writes.some((write) => write.path.endsWith('/app_auth_users')), true);
});

test('login attempts are rate limited by client address', async () => {
  const ip = '198.51.100.40';
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = await handler(event('/auth/login', 'POST', {
      login: 'unknown-user',
      password: 'incorrect-password',
    }, '', ip));
    assert.equal(response.statusCode, 401);
  }
  const blocked = await handler(event('/auth/login', 'POST', {
    login: 'unknown-user',
    password: 'incorrect-password',
  }, '', ip));
  assert.equal(blocked.statusCode, 429);
  assert.ok(blocked.headers['Retry-After']);
});

test('health checks confirm Supabase access without exposing database details', async () => {
  const response = await handler(event('/health'));
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { ok: true, authMode: true });
  assert.equal(lastSupabaseHeaders.apikey, 'test-service-key');
  assert.equal(lastSupabaseHeaders.Authorization, 'Bearer test-service-key');
});

test('new Supabase secret keys are sent only as API keys', async () => {
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test-key';
  const response = await handler(event('/health'));
  assert.equal(response.statusCode, 200);
  assert.equal(lastSupabaseHeaders.apikey, 'sb_secret_test-key');
  assert.equal(lastSupabaseHeaders.Authorization, undefined);
});

test('cross-origin state changes are rejected', async () => {
  const request = event('/db', 'PUT', { version: 7, db: structuredClone(mockState) });
  request.headers.origin = 'https://attacker.example.test';
  const response = await handler(request);
  assert.equal(response.statusCode, 403);
  assert.equal(writes.length, 0);
});
