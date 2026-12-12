# Two-step sign-in (Admin and Super Admin)

## What it does
- **Admin and Super Admin** sign in with the password **and** a 6-digit code from an authenticator app (Google Authenticator, Microsoft Authenticator, Authy, any standard TOTP app).
- **Production always enforces it.** An Admin or Super Admin who has not set it up can sign in with the password, but the server then refuses every request except the two-step setup and sign-out (`403 MFA_SETUP_REQUIRED`). They cannot approve, confirm, read the ledger or change settings until it is on.
- Members and other staff roles are not affected. (The role list is `mfaRoles` in `attachAccounts`; default `ADMIN`, `SUPER_ADMIN`.)
- A code works **once** (even within its 30-second window plus one step either side). Five wrong codes lock the account for 15 minutes, the same lock as wrong passwords; a right password does not clear the count.
- The password step gives no session. It gives a short-lived (5 minutes) signed proof that is only good for the code step.
- **Recovery codes:** 8 one-time codes, shown once when it is turned on. Each works once in place of an app code. They are stored only as hashes. New ones can be made with the password and a current app code (`POST /auth/mfa/recovery-codes`; there is no button for it in the page yet).
- The authenticator secret is stored **encrypted** (AES-256-GCM, bound to the user); the key is `GIVANA_MFA_KEY`, or `GIVANA_DATA_KEY` when that is not set. **Back the key up** (it is already required for the encrypted evidence fields). Losing the key means every Admin and Super Admin must have two-step sign-in reset and set up again.

## Deploy order (PostgreSQL) — do these in order
1. **Apply the new migration** `db/postgres/002_mfa.sql` (adds one table, `user_mfa`; nothing existing is changed). With the migration role: `DATABASE_URL=<migration role url> node tools/pg-apply-schema.js`, or start once with `GIVANA_AUTO_MIGRATE=1` and then remove the variable.
2. **Grant the application role again** (new tables get no privileges until you do): `DATABASE_URL=<migration role url> node tools/pg-grant-app-role.js` (see the deployment doc, section 3).
3. **Deploy the new code.** The server checks at start-up that every table of every migration file exists and refuses to start otherwise, so a forgotten step 1 fails at start-up and not later.
4. **Sign in as the Super Admin, set up two-step sign-in straight away** (the page walks through it), save the recovery codes, then do the same for every Admin.
Before step 3 the old code keeps working with the new table present, so there is no downtime between 1–2 and 3.

## Lost phone
1. If the person has a recovery code: sign in with the password and use the recovery code in place of the app code, then set up again (ask a Super Admin to reset first, since it is already on).
2. Otherwise **another Super Admin** resets it: `POST /admin/mfa/reset {"email":"…"}`. The person's sessions end; they sign in with the password only and must set it up again. A Super Admin cannot reset their own.
3. If the **only** Super Admin lost the phone and the codes: the person who runs the server clears it directly in the database (PostgreSQL):
   ```sql
   DELETE FROM user_mfa WHERE user_id = (SELECT id FROM users WHERE email = 'person@example.com');
   UPDATE sessions SET revoked_ms = (extract(epoch FROM now()) * 1000)::bigint WHERE user_id = (SELECT id FROM users WHERE email = 'person@example.com') AND revoked_ms IS NULL;
   ```
   (SQLite files: `GIVANA_DB=./givana.db GIVANA_MFA_EMAIL=person@example.com node tools/reset-mfa.js`.) Every reset is written to the audit log.

## Not included (decide later)
- A QR code (the page shows the setup key and an `otpauth://` link that opens the app on a phone; any authenticator app accepts the key typed in).
- A button in the page for new recovery codes (the endpoint exists).
- Two-step sign-in for members, and hardware keys (WebAuthn).
