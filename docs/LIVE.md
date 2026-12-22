# Givana Live: setup, rules and private test guide

Status: built and tested in the sandbox. **Not deployed. Private test only (10 to 20 invited people).** Nothing is recorded; there is no recording feature.

## 1. What it is
Live video and audio on LiveKit Cloud, with: public and members-only streams; a guest room (members invited or approved onto the stage); chat with moderation and reports; point gifts to the broadcaster; broadcaster-funded timed Gift Boxes; free quiz games. Members and verified organisations can broadcast. A **Go Live** button is on the Home page (for the official Givana account), on the member profile, and on project pages.

## 2. Switching it on (nothing is on by default)
1. Create a LiveKit Cloud project. Copy its URL, API key and API secret.
2. On AletCloud set the environment variables `LIVEKIT_URL` (starts with `wss://`), `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`. **Never** put them in GitHub, in the page or in a chat. They are only read from the environment, never stored in the database, logged or returned by any call.
3. Apply migration `008_live.sql` (the server applies it with the others), then run `tools/pg-grant-app-role.js` again. Deploy.
4. In LiveKit Cloud > Webhooks add `https://givana.app.aletcloud.com/webhooks/livekit`. It only ever *ends* a stream when the room is finished; it cannot grant anyone anything, and unsigned or forged calls get 401.
5. Sign in as Super Admin: Live > administration: tick "Live is open to members". Until then every Live action answers "Givana Live is not open yet".
6. Optional: mark an account as a **verified organisation** (needs its internal member code) and, for the Givana account, tick "Official Givana account".

## 3. Rules the server enforces (the page is never trusted)
- **Who may broadcast:** an ACTIVE member; as an organisation only if a Super Admin verified that account. A project can go live only for its approved owner. Only the official organisation can go live as Givana.
- **Who may watch:** public streams: anyone, no sign-in. Members-only streams: an ACTIVE member (checked before a token is issued).
- **Tokens:** made only on the server, with the least right for the role. Viewer: subscribe only. Guest: only the microphone and/or camera the host allowed, no data channel. Host: manages the room. Lifetimes 2 h (viewer, guest) and 4 h (host). Room names are random (`gv-` + 32 hex).
- **Guests:** a viewer never receives publishing rights. A request or invitation does nothing until the host approves (or the invited member accepts). The host can mute, switch off the camera, or remove a guest at any time (LiveKit is told at once; a removed guest gets only a viewer token afterwards). A guest cannot invite. Room limit is a Super Admin setting (default 8, maximum 20). Every step is kept in an append-only history.
- **Chat:** members who joined the stream; cleaned and limited to 300 characters; one message per second; the host and moderators can remove messages and pause a member's chat (10 minutes); anyone can report a stream or a message; reports go to the admin queue.
- **Streams end:** by the host, by an admin, by a signed LiveKit "room finished" webhook, or automatically after 15 minutes with nobody active. Invalid state changes are refused.

## 4. Points: one wallet, nothing new
Everything goes through the existing unified wallet and the existing ledger. Nothing in Live edits a balance. The member spends from the one total (no source choice). The A–F pool and the Referral Reserve are never used.
- **Gifts:** the catalogue starts at 1 point and goes up to 100,000 (Super Admin adds, edits and switches gifts). The member confirms the password **once**; gifts are then allowed for 30 minutes (Super Admin setting). The gift fee is the existing **5% (rounded up) taken from the broadcaster's side, paid to the Edir & Badge account**; below the "no fee under N points" setting (default 20) no fee is taken, so a 1-point gift arrives as 1 point. Each gift has an idempotency key; a repeat never charges twice. Gifts are not cash and cannot be withdrawn unless an existing policy says so.
- **Gift Box:** the broadcaster chooses the total points, the number of people, how it is shared (equal share, or a fixed reward each; the server also supports a schedule of amounts), how many minutes until it opens, and how long it stays open. The page shows a summary first. On confirm the points leave the broadcaster's total at once into the escrow account `OBLIG_GIFTBOX`; if that fails nothing is created. The **server timer** (every 5 seconds) opens, closes and pays the box: first come first served, from the reserve only; the rest goes back to the broadcaster. It does not depend on the broadcaster's phone. Running the settlement twice pays nothing twice. Viewers pay nothing, stake nothing, and nothing is random. No fee on box rewards (owner decision). If the live ends: a box that has not opened is cancelled and fully returned; an open box is closed and paid to those who joined. The reconcile report has two new checks (escrow equals what is still reserved; paid + returned equals reserved).
- **Games:** free, no stake. Questions have server-timed windows; one answer per question; the right answer is not sent before the question closes; the ranking is computed once on the server. **No points are issued**: a reward needs a verified sponsor budget through the Task Center and none is wired to Live yet.

## 5. API summary (sign-in needed unless marked public)
Streams: `GET /live` (public), `GET /live/gifts` (public), `POST /live`, `GET /live/:id` (public), `POST /live/:id/start|end|join` (join public for public streams), `GET /live/:id/state` (public, the one poll), `GET /live/me`.
Guests: `POST /live/:id/guest-invitations`, `/guest-requests`, `/guest-requests/:member/approve|reject`, `/guest-invitation/accept|decline`, `/guests/:member/remove|rights`, `/guests/leave`, `GET /live/:id/guests/history`.
Chat: `POST /live/:id/chat`, `/chat/:msg/remove`, `/mute`, `/moderators`, `/report`.
Gifts: `POST /live/session/gift` (password), `GET /live/session/gift`, `POST /live/:id/gifts`.
Games: `POST /live/:id/games`, `/games/:gid/start|end|answers`, `GET /games/:gid/results` (public).
Gift Box: `POST /live/:id/gift-boxes/preview`, `POST /live/:id/gift-boxes`, `GET /live/:id/gift-boxes` (public), `GET .../:box/status` (public), `POST .../:box/join`, `GET /live/gift-boxes/mine`.
Admin: `/admin/live/settings`, `/organizations`, `/gifts`, `/reports`, `/reports/:id/review|dismiss`. Webhook: `POST /webhooks/livekit`.
Rate limits apply to every write and to the poll. Errors use the usual `{error, message}` shape.

## 6. Private test (10 to 20 people)
Check first: LiveKit free-tier minutes and participant limits for your plan (do not assume unlimited); every tester on Android Chrome with a good connection; testers have a few hundred points (buy through the normal flow).
1. Host (member) goes live from the profile: camera and microphone ask permission only when **Start live** is pressed.
2. Three viewers: one signed-out watching a public stream, two signed in. Try a members-only stream signed out (must be refused).
3. Chat; moderator removes a message and pauses a member; a viewer reports a message.
4. Guest: a viewer taps the microphone button (request); the host accepts; the guest appears on stage with video and audio; host mutes, then removes the guest; the guest is back to viewer.
5. Gift: 1-point rose (arrives as 1), 100-point lion (fee 5, arrives as 95); try a gift with too few points (clear message, nothing charged); send the same gift twice quickly (one charge).
6. Gift Box: host creates a box for 50 points, 5 people, opens in 1 minute; testers join in the window; after it closes check each balance and the host's remainder; close the host's browser before it opens and check the timer still pays.
7. Quiz: host creates a 2-question quiz; testers answer; answering twice and answering late are refused; the leaderboard appears; no points move.
8. Network drop: switch a tester's wifi off and on; the page shows "Reconnecting" then recovers. Audio-only button on a weak connection.
9. After the test: Admin > Reconciliation must show all checks passing; download a backup.

## 7. Known limits (be honest with testers)
- The real video path (camera, WebRTC, LiveKit Cloud) has not been exercised here: only token contents, rights, the page wiring and all money logic were tested. First run in a browser is the real test.
- A visual check on real phones is still to do (the layout was written mobile-first and checked in a simulated page only).
- Games issue no rewards (see above). Scheduled streams exist in the server but the page has no scheduling screen yet. Gift pictures are emoji (no image upload yet).
- Chat and gifts refresh every 2.5 seconds, not instantly.
