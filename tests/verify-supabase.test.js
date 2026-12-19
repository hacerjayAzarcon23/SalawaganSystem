'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { compare } = require('../scripts/verify-supabase');

test('verification detects local-only IDs and same-ID content changes without exposing values', () => {
  const result = compare(
    [{ id: 'request-1', status: 'Local' }, { id: 'request-2', status: 'Pending' }],
    [{ id: 'request-1', status: 'Cloud' }],
    'requests',
  );
  assert.equal(result.localOnly, 1);
  assert.equal(result.changedExisting, 1);
  assert.equal(result.supabaseOnly, 0);
  assert.equal(result.localDuplicateIds, 0);
});

test('verification ignores legacy plaintext password fields when comparing user profiles', () => {
  const result = compare(
    [{ id: 'resident-1', name: 'Resident', password: 'legacy-password' }],
    [{ id: 'resident-1', name: 'Resident' }],
    'users',
  );
  assert.equal(result.changedExisting, 0);
});

test('verification matches id-less master records by canonical content and counts duplicates', () => {
  const result = compare(
    [{ name: 'Resident A' }, { name: 'Resident B' }, { name: 'Resident B' }],
    [{ name: 'Resident A' }],
    'masterResidents',
  );
  assert.equal(result.localUnkeyedOnly, 2);
  assert.equal(result.localWithoutIds, 3);
  assert.equal(result.supabaseWithoutIds, 1);
  assert.equal(result.localDuplicateIds, 0);
});
