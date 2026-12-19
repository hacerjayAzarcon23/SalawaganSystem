'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { DatabaseSync } = require('node:sqlite');
const { supabaseHeaders } = require('../lib/supabase-headers');

const databaseFile = process.env.DB_FILE || path.join(__dirname, '..', 'database', 'salawagan.db');
const collections = ['users', 'requests', 'activities', 'notifications', 'staffIncome'];
const MAX_BODY_BYTES = 5 * 1024 * 1024;

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

function canonical(value) {
  return JSON.stringify(stable(value));
}

function comparable(record, field) {
  if (!record || typeof record !== 'object') return record;
  const copy = { ...record };
  if (field === 'users') {
    delete copy.password;
    delete copy.passwordHash;
    delete copy.passwordSalt;
  }
  return copy;
}

function readLocalState() {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    const dataRows = (table) => db.prepare(`SELECT data FROM ${table} ORDER BY seq`).all().map((row) => JSON.parse(row.data));
    const state = {
      users: dataRows('users'),
      requests: dataRows('requests'),
      activities: dataRows('activities'),
      notifications: dataRows('notifications'),
      staffIncome: dataRows('staff_income'),
      masterResidents: db.prepare('SELECT data FROM master_residents ORDER BY seq').all().map((row) => JSON.parse(row.data)),
    };
    for (const row of db.prepare("SELECT key, value FROM meta WHERE key NOT LIKE '\\_\\_%' ESCAPE '\\'").all()) {
      state[row.key] = JSON.parse(row.value);
    }
    return state;
  } finally {
    db.close();
  }
}

function indexRecords(records, field, source) {
  if (!Array.isArray(records)) throw new Error(`${source} ${field} is not an array.`);
  const indexed = new Map();
  for (const record of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record) ||
        typeof record.id !== 'string' || !record.id) {
      throw new Error(`${source} ${field} contains a record without a stable ID; no changes were made.`);
    }
    if (indexed.has(record.id)) {
      throw new Error(`${source} ${field} contains duplicate IDs; no changes were made.`);
    }
    indexed.set(record.id, record);
  }
  return indexed;
}

function validateRequestReferences(requests, source) {
  const refs = new Map();
  const queues = new Map();
  for (const request of requests) {
    for (const [field, values] of [['ref', refs], ['queueNumber', queues]]) {
      const value = request[field];
      if (!value) continue;
      if (values.has(value) && values.get(value) !== request.id) {
        throw new Error(`${source} contains duplicate request ${field} values; no changes were made.`);
      }
      values.set(value, request.id);
    }
  }
  return { refs, queues };
}

function mergeMasterResidents(localRecords = [], remoteRecords = []) {
  if (!Array.isArray(localRecords) || !Array.isArray(remoteRecords)) {
    throw new Error('masterResidents is not an array; no changes were made.');
  }
  const merged = structuredClone(remoteRecords);
  const remoteIds = new Map();
  const fingerprints = new Set();
  for (const record of remoteRecords) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('Supabase masterResidents contains an invalid record; no changes were made.');
    }
    if (typeof record.id === 'string' && record.id) remoteIds.set(record.id, record);
    else fingerprints.add(canonical(record));
  }
  let added = 0;
  let conflicts = 0;
  for (const record of localRecords) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('Local masterResidents contains an invalid record; no changes were made.');
    }
    if (typeof record.id === 'string' && record.id) {
      const existing = remoteIds.get(record.id);
      if (existing) {
        if (canonical(existing) !== canonical(record)) conflicts += 1;
        continue;
      }
      remoteIds.set(record.id, record);
    } else {
      const fingerprint = canonical(record);
      if (fingerprints.has(fingerprint)) continue;
      fingerprints.add(fingerprint);
    }
    merged.push(structuredClone(record));
    added += 1;
  }
  return { records: merged, added, conflicts };
}

function createMergePlan(localState, remoteState) {
  if (!localState || typeof localState !== 'object' || !remoteState || typeof remoteState !== 'object') {
    throw new Error('Local or Supabase application state is invalid; no changes were made.');
  }
  const mergedState = structuredClone(remoteState);
  const added = {};
  const conflicts = {};
  const localUsers = indexRecords(localState.users || [], 'users', 'Local SQLite');
  const remoteUsers = indexRecords(remoteState.users || [], 'users', 'Supabase');
  for (const id of localUsers.keys()) {
    if (!remoteUsers.has(id)) {
      throw new Error('Local-only user profiles need a separate password/authentication migration; no changes were made.');
    }
  }

  const remoteUserIds = new Set(remoteUsers.keys());
  validateRequestReferences(localState.requests || [], 'Local SQLite');
  const requestRefs = validateRequestReferences(remoteState.requests || [], 'Supabase');
  for (const field of collections) {
    const localById = indexRecords(localState[field] || [], field, 'Local SQLite');
    const remoteById = field === 'users' ? remoteUsers : indexRecords(remoteState[field] || [], field, 'Supabase');
    const merged = structuredClone(remoteState[field] || []);
    let addedCount = 0;
    let conflictCount = 0;
    for (const [id, record] of localById) {
      const current = remoteById.get(id);
      if (current) {
        if (canonical(comparable(current, field)) !== canonical(comparable(record, field))) conflictCount += 1;
        continue;
      }
      if (field === 'users') continue;
      if (field === 'requests' && (!record.userId || !remoteUserIds.has(record.userId))) {
        throw new Error('A local-only request references a user absent from Supabase; no changes were made.');
      }
      if (field === 'requests') {
        for (const [name, values] of [['ref', requestRefs.refs], ['queueNumber', requestRefs.queues]]) {
          const value = record[name];
          if (value && values.has(value)) {
            throw new Error(`A local-only request conflicts with an existing Supabase ${name}; no changes were made.`);
          }
          if (value) values.set(value, id);
        }
      }
      merged.push(structuredClone(record));
      remoteById.set(id, record);
      addedCount += 1;
    }
    mergedState[field] = merged;
    added[field] = addedCount;
    conflicts[field] = conflictCount;
  }

  const masterResidents = mergeMasterResidents(localState.masterResidents || [], remoteState.masterResidents || []);
  mergedState.masterResidents = masterResidents.records;
  added.masterResidents = masterResidents.added;
  conflicts.masterResidents = masterResidents.conflicts;

  for (const field of ['nextRef', 'nextQueueNumber', 'nextPaymentNumber']) {
    const localValue = Number(localState[field]);
    const remoteValue = Number(remoteState[field]);
    const values = [localValue, remoteValue].filter((value) => Number.isSafeInteger(value) && value >= 0);
    if (values.length) mergedState[field] = Math.max(...values);
  }

  if (Buffer.byteLength(JSON.stringify(mergedState)) > MAX_BODY_BYTES) {
    throw new Error('The merged application state exceeds the 5 MiB API limit; no changes were made.');
  }
  return { state: mergedState, added, conflicts };
}

async function supabaseGet(url, key, resource) {
  const response = await fetch(`${url}/rest/v1/${resource}`, {
    headers: supabaseHeaders(key),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Supabase verification read failed (${response.status}).`);
  return response.json();
}

async function main() {
  const suppliedUrl = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!suppliedUrl || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the local environment or .env file.');
  const parsedUrl = new URL(suppliedUrl);
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password ||
      parsedUrl.pathname !== '/' || parsedUrl.search || parsedUrl.hash) {
    throw new Error('SUPABASE_URL must be a base HTTPS URL without embedded credentials, paths, or query parameters.');
  }
  if (!fs.existsSync(databaseFile)) throw new Error(`SQLite database not found: ${databaseFile}`);

  const url = parsedUrl.toString().replace(/\/+$/, '');
  const [stateRows, authRows] = await Promise.all([
    supabaseGet(url, key, 'app_state?id=eq.main&select=payload,version&limit=1'),
    supabaseGet(url, key, 'app_auth_users?select=user_id'),
  ]);
  if (!stateRows.length) throw new Error('No existing Supabase app_state row found; this script never initializes or resets the database.');
  const localState = readLocalState();
  const remoteState = stateRows[0].payload;
  const remoteUserIds = new Set((remoteState.users || []).map((user) => user.id));
  const authUserIds = new Set(authRows.map((user) => user.user_id));
  const profilesWithoutAuth = [...remoteUserIds].filter((id) => !authUserIds.has(id)).length;
  if (profilesWithoutAuth) throw new Error('Supabase has profiles without matching auth rows; no changes were made.');

  const plan = createMergePlan(localState, remoteState);
  const version = Number(stateRows[0].version);
  if (!Number.isSafeInteger(version) || version < 0) throw new Error('Supabase app_state version is invalid.');
  const hasChanges = Object.values(plan.added).some((count) => count > 0) ||
    ['nextRef', 'nextQueueNumber', 'nextPaymentNumber'].some((field) => plan.state[field] !== remoteState[field]);
  const summary = { supabaseVersion: version, added: plan.added, sameIdConflictsKeptInSupabase: plan.conflicts };
  console.log(JSON.stringify(summary, null, 2));
  if (!hasChanges) {
    console.log('No local-only records or counters need merging.');
    return;
  }
  if (!process.argv.includes('--apply')) {
    console.log('Dry run only. Review the counts, then run: npm run reconcile:supabase -- --apply');
    return;
  }
  if (!process.stdin.isTTY) throw new Error('Run --apply in an interactive terminal to confirm the additive write.');

  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await input.question('Only missing local IDs will be added; Supabase records win ID conflicts. Type ADD-MISSING to apply: ');
  input.close();
  if (answer !== 'ADD-MISSING') throw new Error('Reconciliation cancelled; Supabase was not changed.');

  const response = await fetch(`${url}/rest/v1/rpc/save_app_state`, {
    method: 'POST',
    headers: supabaseHeaders(key, {
      'Content-Type': 'application/json',
    }),
    body: JSON.stringify({
      p_payload: plan.state,
      p_expected_version: version,
      p_auth_users: [],
      p_removed_user_ids: [],
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Atomic Supabase reconciliation failed (${response.status}); review current state before retrying.`);
  const verifiedRows = await supabaseGet(url, key, 'app_state?id=eq.main&select=payload,version&limit=1');
  if (!verifiedRows.length) throw new Error('Reconciliation response could not be verified; rerun the read-only verifier before retrying.');
  const verifiedState = verifiedRows[0];
  const verifiedPlan = createMergePlan(localState, verifiedState.payload);
  if (Object.values(verifiedPlan.added).some((count) => count > 0) ||
      ['nextRef', 'nextQueueNumber', 'nextPaymentNumber'].some((field) => verifiedPlan.state[field] !== verifiedState.payload[field])) {
    throw new Error('Reconciliation committed but verification still finds local-only records; review the read-only report.');
  }
  console.log(`Additive reconciliation committed and verified at Supabase version ${verifiedState.version}. No existing Supabase record or auth row was deleted or replaced.`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || 'Supabase reconciliation failed.');
    process.exitCode = 1;
  });
}

module.exports = { createMergePlan };
