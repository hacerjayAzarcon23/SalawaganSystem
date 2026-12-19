'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { server } = require('../scripts/app-server');
const originalFetch = global.fetch;
const httpFetch = global.fetch;
const originalEnvironment = {
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  APP_SESSION_SECRET: process.env.APP_SESSION_SECRET,
};
let baseUrl;

test.before(async () => {
  process.env.SUPABASE_URL = 'https://supabase.example.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
  process.env.APP_SESSION_SECRET = 'test-session-secret-with-sufficient-length';
  global.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/app_state')) return Response.json([{ id: 'main' }]);
    if (url.pathname.endsWith('/app_auth_users')) return Response.json([{ user_id: 'admin-1' }]);
    throw new Error(`Unexpected Supabase request: ${url.pathname}`);
  };
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  global.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('application server serves the frontend and forwards API health checks to Supabase', async () => {
  const page = await httpFetch(baseUrl);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Barangay Salawagan/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');

  const health = await httpFetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, authMode: true });
  assert.equal(health.headers.get('strict-transport-security'), 'max-age=31536000');
});
