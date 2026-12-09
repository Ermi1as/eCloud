# Bookkeeping Ledger + SmartScan + Cloud Files (v124)

One app, one sign-in:
- **Bookkeeping Ledger** (`index.html`) — records, budget, reports, events, football, login with email code.
- **SmartScan** (`scanner.html`) — document scanner, opened from Files → *Scan document*.
- **Cloud Files** (`cloud-files.js`) — private per-user storage on Supabase (upload, folders, search, preview, download, 7-day share links, rename, move, delete). In the scanner choose a document → More → *Save to Cloud Files*.

## Deploy
1. Supabase → SQL Editor → run `SUPABASE_SETUP.sql` (creates the private `galmee_files` bucket and the `galmee_files` table).
2. Upload every file in this folder to your host (GitHub Pages, Netlify, …) keeping the same structure.
3. Optional AI chat in the scanner: deploy `supabase/functions/ai-chat` and fill `ai-config.js`.
4. Optional football server: see `football-proxy/README.md`.

## Notes
- Scanner documents are stored per user on the device (`smartscan_pro_v2_<user>`). Documents scanned before this merge stay under the old key and are not shown.
- Keep `CACHE_NAME` in `sw.js` equal to `APP_BUILD` in `index.html` (currently `v124`).
- Security: the app uses its own email/password login, not Supabase Auth, so Supabase cannot tell users apart on the server. Files are private (signed links only) and namespaced by a SHA-256 user key. For hard server-side isolation, move sign-in to Supabase Auth and tighten the policies as noted in `SUPABASE_SETUP.sql`.
