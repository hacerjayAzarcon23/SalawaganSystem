# Barangay Salawagan Document Services

The existing interface and workflows run locally with SQLite or on Netlify with Supabase PostgreSQL. Node.js 22.13 or newer is required.

## Local development

Run `npm run start:local` and open http://localhost:3000. This preserves the local SQLite workflow and its local-only `admin / admin123` account. The SQLite server listens on loopback only. `npm run dev` starts the same server with Node's watch mode. Local saves reject duplicate record IDs and use stable IDs for legacy records without one. Do not expose the SQLite server publicly.

The local SQLite database is preserved between runs. There is intentionally no database-reset command.

## Production environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `SUPABASE_URL` | Yes | Existing Supabase project URL (HTTPS). |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Server-only Supabase key (`sb_secret_...` preferred; legacy `service_role` also supported). Never put it in `public/` or browser code. |
| `APP_SESSION_SECRET` | Yes | Random session-signing secret, at least 32 bytes. Generate with `node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"`. |
For local verification/reconciliation on Windows, copy `.env.example` to `.env` (`Copy-Item .env.example .env`) and enter the real values only in that ignored local file. Keep the real `.env` out of source control; `.gitignore` excludes it. Configure production secrets in the hosting provider's environment-variable settings instead.

## Deploy to Netlify

1. Confirm the existing Supabase schema is applied; do not reset or recreate the database.
2. In Netlify, set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `APP_SESSION_SECRET` in **Site configuration → Environment variables**.
3. Deploy. [`netlify.toml`](./netlify.toml) publishes `public/`, runs `npm test`, routes `/api/*` to the protected function, and adds transport/security headers.
4. Check `https://<site-domain>/api/health` and test the role-specific workflows.

For the existing `salawagan-sy` Netlify project, the configured base directory is `salawagan-system`. Keep the project files under that directory in the connected repository. The deployment bundle intentionally excludes `.env`, SQLite database files, and temporary password exports. Deploy through GitHub so Netlify can build the serverless API function; do not upload the SQLite database or temporary credentials.

The currently linked public GitHub repository has tracked SQLite database and WAL/SHM files. Keep the local database intact, but remove those files from the repository before publishing another commit. Because they were previously public, deleting them in a new commit does not erase their history; make the repository private or clean/recreate its Git history before continuing.

## Deploy to Railway

1. Confirm the existing Supabase schema is applied and run `npm run verify:supabase`; reconcile any reported differences before making the app public.
2. Connect this repository to a Railway service. Railway detects the Node project and runs `npm start`; set the build command to `npm test`.
3. Add `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (use a server-side `sb_secret_...` key), and `APP_SESSION_SECRET` in the service variables. Generate the session secret with the command above. Never put production values in the repository or chat.
4. Configure `/api/health` as the health check and add or select your Railway domain under **Networking**. Test sign-in and role-specific workflows after deployment.

The Node server binds to Railway's `PORT`, serves `public/`, and routes `/api/*` to the existing protected Supabase API. It does not expose the local SQLite server.

The server-side API stores session cookies as `HttpOnly`, `SameSite=Strict`, and `Secure` on HTTPS; hashes passwords with scrypt; rate-limits repeated login failures per server process; checks same-origin state changes; restricts resident records; validates uploaded file signatures; and keeps database state/auth updates in one version-checked transaction. RLS is enabled and browser roles have no table or write-function privileges.

## Migration verification and release blocker

Do **not** run `npm run migrate:supabase`: the existing Supabase migration is present, and that one-time importer refuses to overwrite an existing `app_state` row.

Run `npm run verify:supabase` from a machine that has the local SQLite database and the Supabase credentials set in `.env` or the environment. It is read-only and prints aggregate counts, duplicate-ID counts, missing IDs, and changed-record counts without printing resident data. Exit code `2` means local-only records, missing stable IDs, duplicate IDs, or auth/profile mismatches remain; same-ID conflicts are reported and treated as Supabase-authoritative under the selected additive policy.

The selected reconciliation policy is additive: local-only records are inserted by stable ID, Supabase values win when the same ID has changed, cloud-only records are retained, and no existing cloud/auth row is deleted. Preview it with `npm run reconcile:supabase`. The script refuses new local user profiles, duplicate IDs/references, and requests whose resident is missing in Supabase. If the preview is correct, run `npm run reconcile:supabase -- --apply` in an interactive terminal and type `ADD-MISSING`; the operation uses the version-checked atomic SQL function and verifies the result. It is idempotent and can be safely re-run after reviewing the verifier report.

The last read-only count check found 4 profiles and 4 hashed auth users in Supabase, with no duplicate IDs among profiles, requests, activities, or notifications. Supabase had 5 requests, 56 activities, and 33 notifications; the local SQLite database had 7 requests, 66 activities, and 40 notifications. This means the initial migration succeeded, but the local and cloud copies later diverged. On Dec 19, 2026, `supabase/schema.sql` was applied to the existing Supabase project. Follow-up checks confirmed the atomic save function and unique auth indexes exist, RLS is enabled, browser roles cannot read the protected tables or execute the write function, and the existing app-state/auth-user counts remain unchanged. **Do not make the site public until `npm run verify:supabase` passes or the differences are explicitly reconciled.**

The importer previously created `supabase-password-resets.csv` with temporary account credentials. Deliver it privately to affected users and securely delete it after delivery; do not commit it or send it through an unprotected channel.

## Remaining production considerations

- Login throttling is in-process; use the hosting provider's distributed rate limiting/WAF before a high-traffic public launch.
- Uploaded documents and payment receipts remain base64 inside the shared `app_state` JSON row to preserve current behavior. Monitor row/request sizes; moving files to Supabase Storage and using narrower writes may be needed as volume grows.
- Deploy only after reconciling local-only records and verifying the live health endpoint and account workflows.
