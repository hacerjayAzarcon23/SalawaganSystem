'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { supabaseHeaders } = require('../lib/supabase-headers');

const databaseFile = process.env.DB_FILE || path.join(__dirname, '..', 'database', 'salawagan.db');
const supabaseUrl = process.env.SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const collections = ['users', 'requests', 'activities', 'notifications', 'staffIncome', 'masterResidents'];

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

async function supabaseGet(url, key, resource) {
  const response = await fetch(`${url}/rest/v1/${resource}`, {
    headers: supabaseHeaders(key),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Supabase verification read failed (${response.status}).`);
  return response.json();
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

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function countDuplicates(records) {
  const seen = new Set();
  let duplicates = 0;
  for (const record of records) {
    if (typeof record?.id !== 'string' || !record.id) continue;
    if (seen.has(record.id)) duplicates += 1;
    else seen.add(record.id);
  }
  return duplicates;
}

function compare(localRecords = [], remoteRecords = [], field) {
  const localById = new Map(localRecords.filter((record) => typeof record?.id === 'string' && record.id).map((record) => [record.id, record]));
  const remoteById = new Map(remoteRecords.filter((record) => typeof record?.id === 'string' && record.id).map((record) => [record.id, record]));
  const localUnkeyed = localRecords.filter((record) => typeof record?.id !== 'string' || !record.id);
  const remoteUnkeyed = remoteRecords.filter((record) => typeof record?.id !== 'string' || !record.id);
  const remoteFingerprints = new Map();
  for (const record of remoteUnkeyed) {
    const fingerprint = JSON.stringify(canonical(comparable(record, field)));
    remoteFingerprints.set(fingerprint, (remoteFingerprints.get(fingerprint) || 0) + 1);
  }
  let localUnkeyedOnly = 0;
  for (const record of localUnkeyed) {
    const fingerprint = JSON.stringify(canonical(comparable(record, field)));
    const count = remoteFingerprints.get(fingerprint) || 0;
    if (count) remoteFingerprints.set(fingerprint, count - 1);
    else localUnkeyedOnly += 1;
  }
  let changedExisting = 0;
  for (const [id, localRecord] of localById) {
    const remoteRecord = remoteById.get(id);
    if (!remoteRecord) continue;
    if (JSON.stringify(canonical(comparable(localRecord, field))) !==
        JSON.stringify(canonical(comparable(remoteRecord, field)))) changedExisting += 1;
  }
  return {
    local: localRecords.length,
    supabase: remoteRecords.length,
    localOnly: [...localById.keys()].filter((id) => !remoteById.has(id)).length,
    supabaseOnly: [...remoteById.keys()].filter((id) => !localById.has(id)).length,
    localWithoutIds: localUnkeyed.length,
    supabaseWithoutIds: remoteUnkeyed.length,
    localUnkeyedOnly,
    changedExisting,
    localDuplicateIds: countDuplicates(localRecords),
    supabaseDuplicateIds: countDuplicates(remoteRecords),
  };
}

async function main() {
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the local environment or .env file.');
  }
  const parsedUrl = new URL(supabaseUrl);
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password ||
      parsedUrl.pathname !== '/' || parsedUrl.search || parsedUrl.hash) {
    throw new Error('SUPABASE_URL must be a base HTTPS URL without embedded credentials, paths, or query parameters.');
  }
  if (!fs.existsSync(databaseFile)) throw new Error(`SQLite database not found: ${databaseFile}`);

  const [stateRows, authRows] = await Promise.all([
    supabaseGet(parsedUrl.toString().replace(/\/+$/, ''), serviceRoleKey, 'app_state?id=eq.main&select=payload,version&limit=1'),
    supabaseGet(parsedUrl.toString().replace(/\/+$/, ''), serviceRoleKey, 'app_auth_users?select=user_id'),
  ]);
  if (!stateRows.length) throw new Error('No migrated app_state row exists in Supabase; verification did not modify the database.');

  const localState = readLocalState();
  const remoteState = stateRows[0].payload || {};
  const results = Object.fromEntries(collections.map((field) => [
    field,
    compare(localState[field] || [], remoteState[field] || [], field),
  ]));
  const profileIds = new Set((remoteState.users || []).map((user) => user.id));
  const authIds = new Set(authRows.map((user) => user.user_id));
  const report = {
    verification: 'read-only',
    supabaseVersion: Number(stateRows[0].version),
    authUsers: authRows.length,
    authUsersWithoutProfiles: [...authIds].filter((id) => !profileIds.has(id)).length,
    profilesWithoutAuthUsers: [...profileIds].filter((id) => !authIds.has(id)).length,
    collections: results,
  };
  console.log(JSON.stringify(report, null, 2));
  const hasDifferences = Object.entries(results).some(([field, item]) =>
    item.localOnly || item.localUnkeyedOnly ||
    (field !== 'masterResidents' && (item.localWithoutIds || item.supabaseWithoutIds)) ||
    item.localDuplicateIds || item.supabaseDuplicateIds);
  if (hasDifferences || report.authUsersWithoutProfiles || report.profilesWithoutAuthUsers) {
    console.error('Local-only records, duplicate IDs, or auth/profile mismatches remain. This verifier did not change either database.');
    process.exitCode = 2;
  } else {
    console.log('All local records are represented in Supabase; Supabase-only records and same-ID conflicts were retained.');
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || 'Supabase verification failed.');
    process.exitCode = 1;
  });
}

module.exports = { compare };
