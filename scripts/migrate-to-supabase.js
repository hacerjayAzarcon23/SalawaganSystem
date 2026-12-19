'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { promisify } = require('node:util');
const readline = require('node:readline/promises');
const { supabaseHeaders } = require('../lib/supabase-headers');

const scrypt = promisify(crypto.scrypt);
const databaseFile = process.env.DB_FILE || path.join(__dirname, '..', 'database', 'salawagan.db');
const resetFile = path.join(__dirname, '..', 'supabase-password-resets.csv');

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} in your local environment before running this script.`);
  return value;
}

async function readHidden(prompt) {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) {
    throw new Error('Run this script in an interactive terminal so the admin password can be entered without echo.');
  }
  process.stdout.write(prompt);
  return new Promise((resolve, reject) => {
    let value = '';
    const input = (chunk) => {
      for (const char of chunk.toString()) {
        if (char === '\u0003') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          reject(new Error('Migration cancelled.'));
          return;
        }
        if (char === '\r' || char === '\n') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.removeListener('data', input);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', input);
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = (await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })).toString('hex');
  return { salt, hash };
}

function readDatabase(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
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

function csvCell(value) {
  return `"${String(value ?? '').replaceAll('"', '""')}"`;
}

async function supabaseRequest(url, key, table, query, method, body, prefer) {
  const response = await fetch(`${url}/rest/v1/${table}${query ? `?${query}` : ''}`, {
    method,
    headers: supabaseHeaders(key, {
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Supabase request failed (${response.status}): ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : null;
}

async function main() {
  const url = requiredEnv('SUPABASE_URL').replace(/\/+$/, '');
  const key = requiredEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!fs.existsSync(databaseFile)) throw new Error(`SQLite database not found: ${databaseFile}`);
  if (fs.existsSync(resetFile)) throw new Error(`${resetFile} already exists. Securely move or remove it before migrating.`);

  const existing = await supabaseRequest(url, key, 'app_state', 'id=eq.main&select=id&limit=1', 'GET');
  if (existing.length) throw new Error('Supabase already contains app state. Refusing to overwrite it.');

  const state = readDatabase(databaseFile);
  const admin = state.users.find((user) => user.role === 'admin');
  if (!admin) throw new Error('The SQLite database has no administrator account to migrate.');
  const adminPassword = await readHidden('New password for the first administrator (minimum 12 characters): ');
  if (adminPassword.length < 12) throw new Error('Use an administrator password with at least 12 characters.');
  const confirmedPassword = await readHidden('Confirm the new administrator password: ');
  if (confirmedPassword !== adminPassword) throw new Error('Administrator passwords did not match.');

  for (const field of ['email', 'username']) {
    const values = state.users.map((user) => String(user[field] || '').trim().toLowerCase()).filter(Boolean);
    if (new Set(values).size !== values.length) {
      throw new Error(`The local database contains duplicate ${field} values. Resolve them before migrating.`);
    }
  }

  const resetRows = [];
  const authUsers = [];
  for (const user of state.users) {
    const password = user.id === admin.id
      ? adminPassword
      : crypto.randomBytes(18).toString('base64url');
    const { salt, hash } = await hashPassword(password);
    authUsers.push({
      user_id: user.id,
      login_email: String(user.email || '').trim().toLowerCase() || null,
      login_username: String(user.username || '').trim().toLowerCase() || null,
      password_hash: hash,
      password_salt: salt,
      role: user.role,
      status: user.status || null,
      is_active: user.isActive !== false,
    });
    if (user.id !== admin.id) {
      resetRows.push([
        user.id,
        user.name || '',
        user.email || '',
        user.username || '',
        password,
      ].map(csvCell).join(','));
    }
    delete user.password;
    delete user.passwordHash;
    delete user.passwordSalt;
  }

  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await input.question(
    `This will upload ${state.users.length} user profiles and ${state.requests.length} requests to Supabase. Continue? Type MIGRATE: `,
  );
  input.close();
  if (answer !== 'MIGRATE') throw new Error('Migration cancelled.');

  await supabaseRequest(url, key, 'app_auth_users', 'on_conflict=user_id', 'POST', authUsers, 'resolution=merge-duplicates,return=minimal');
  await supabaseRequest(url, key, 'app_state', 'on_conflict=id', 'POST', [{
    id: 'main',
    payload: state,
    version: 1,
  }], 'resolution=merge-duplicates,return=minimal');

  if (resetRows.length) {
    const header = ['user_id', 'name', 'email', 'username', 'temporary_password'].map(csvCell).join(',');
    fs.writeFileSync(resetFile, `${header}\r\n${resetRows.join('\r\n')}\r\n`, { flag: 'wx', mode: 0o600 });
    console.log(`Temporary passwords were saved to ${resetFile}. Deliver them securely, then delete the file.`);
  }
  console.log('Migration complete. The administrator password was set locally and was not saved to a file.');
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
