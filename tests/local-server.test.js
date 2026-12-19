'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'salawagan-local-db-'));
const previousDbFile = process.env.DB_FILE;
process.env.DB_FILE = path.join(tempDir, 'test.db');
const { server, db } = require('../scripts/local-server');
let baseUrl;

test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  if (previousDbFile === undefined) delete process.env.DB_FILE;
  else process.env.DB_FILE = previousDbFile;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function saveState(state) {
  return fetch(`${baseUrl}/api/db`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ db: state }),
  });
}

test('local database uses stable legacy IDs and rejects duplicate IDs without changing saved data', async () => {
  const state = {
    users: [{ id: 'admin-1', role: 'admin', name: 'Administrator' }],
    requests: [{ ref: 'LEGACY-1', status: 'Pending' }],
    activities: [],
    notifications: [],
    staffIncome: [],
    masterResidents: [],
  };

  assert.equal((await saveState(state)).status, 200);
  const firstId = db.prepare('SELECT id FROM requests').get().id;
  assert.equal(firstId, 'legacy-requests-0');

  assert.equal((await saveState(state)).status, 200);
  assert.equal(db.prepare('SELECT id FROM requests').get().id, firstId);

  const duplicateState = {
    ...state,
    requests: [
      { id: 'duplicate-request', ref: 'REF-A' },
      { id: 'duplicate-request', ref: 'REF-B' },
    ],
  };
  const duplicateResponse = await saveState(duplicateState);
  assert.equal(duplicateResponse.status, 400);
  assert.match((await duplicateResponse.json()).error, /Duplicate record ID in requests/);
  assert.deepEqual(db.prepare('SELECT id, data FROM requests').all().map((row) => ({ ...row })), [
    { id: firstId, data: JSON.stringify(state.requests[0]) },
  ]);
});
