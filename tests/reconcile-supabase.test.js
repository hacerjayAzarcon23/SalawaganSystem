'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createMergePlan } = require('../scripts/reconcile-supabase');

const local = () => ({
  users: [{ id: 'resident-1', name: 'Local Name', role: 'resident', password: 'legacy-secret' }],
  requests: [
    { id: 'request-1', userId: 'resident-1', ref: 'REF-1', queueNumber: 'Q-1', status: 'Returned' },
    { id: 'request-2', userId: 'resident-1', ref: 'REF-2', queueNumber: 'Q-2', status: 'Pending' },
  ],
  activities: [{ id: 'activity-1', action: 'Original' }, { id: 'activity-2', action: 'Local-only activity' }],
  notifications: [{ id: 'notice-1', title: 'Local update' }, { id: 'notice-2', title: 'Local-only notice' }],
  staffIncome: [],
  masterResidents: [{ name: 'Local master resident' }],
  nextRef: 4,
  nextQueueNumber: 4,
});

const remote = () => ({
  users: [{ id: 'resident-1', name: 'Supabase Name', role: 'resident' }],
  requests: [{ id: 'request-1', userId: 'resident-1', ref: 'REF-1', queueNumber: 'Q-1', status: 'Processing' }],
  activities: [{ id: 'activity-1', action: 'Original' }],
  notifications: [{ id: 'notice-1', title: 'Supabase notice' }],
  staffIncome: [],
  masterResidents: [],
  nextRef: 2,
  nextQueueNumber: 2,
});

test('merge planning only adds missing records and keeps Supabase versions on ID conflicts', () => {
  const plan = createMergePlan(local(), remote());
  assert.deepEqual(plan.added, {
    users: 0,
    requests: 1,
    activities: 1,
    notifications: 1,
    staffIncome: 0,
    masterResidents: 1,
  });
  assert.equal(plan.conflicts.users, 1);
  assert.equal(plan.conflicts.requests, 1);
  assert.equal(plan.conflicts.notifications, 1);
  assert.equal(plan.state.users[0].name, 'Supabase Name');
  assert.equal(plan.state.requests[0].status, 'Processing');
  assert.equal(plan.state.notifications[0].title, 'Supabase notice');
  assert.equal(plan.state.requests[1].id, 'request-2');
  assert.equal(plan.state.activities[1].id, 'activity-2');
  assert.equal(plan.state.nextRef, 4);
  assert.equal(plan.state.nextQueueNumber, 4);
});

test('a second merge plan is idempotent and does not create duplicates', () => {
  const first = createMergePlan(local(), remote());
  const second = createMergePlan(local(), first.state);
  assert.ok(Object.values(second.added).every((count) => count === 0));
  assert.equal(second.state.requests.length, 2);
  assert.equal(second.state.activities.length, 2);
  assert.equal(second.state.notifications.length, 2);
});

test('local-only user profiles are rejected because their auth credentials cannot be safely inferred', () => {
  const localState = local();
  localState.users.push({ id: 'resident-new', name: 'New Resident', role: 'resident' });
  assert.throws(() => createMergePlan(localState, remote()), /password\/authentication migration/);
});

test('duplicate IDs and conflicting request references abort the merge plan', () => {
  const duplicateIds = local();
  duplicateIds.activities.push({ id: 'activity-2', action: 'Duplicate ID' });
  assert.throws(() => createMergePlan(duplicateIds, remote()), /duplicate IDs/);

  const duplicateRefs = local();
  duplicateRefs.requests[1].ref = 'REF-1';
  assert.throws(() => createMergePlan(duplicateRefs, remote()), /duplicate request ref values/);
});

test('unkeyed master-resident records are added once by stable content', () => {
  const localState = local();
  localState.masterResidents = [{ name: 'Same resident' }, { name: 'Same resident' }];
  const plan = createMergePlan(localState, remote());
  assert.deepEqual(plan.state.masterResidents, [{ name: 'Same resident' }]);
  assert.equal(plan.added.masterResidents, 1);
});
