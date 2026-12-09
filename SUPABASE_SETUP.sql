-- ============================================================================
-- Galmee Ledger + SmartScan : Cloud Files setup
-- Run once in Supabase  ->  SQL Editor  ->  New query  ->  Run
-- ============================================================================

-- 1) PRIVATE storage bucket (no public URLs; the app uses short-lived signed links)
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('galmee_files', 'galmee_files', false, 52428800)   -- 50 MB per file
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = 52428800;

DROP POLICY IF EXISTS "galmee_files select" ON storage.objects;
DROP POLICY IF EXISTS "galmee_files insert" ON storage.objects;
DROP POLICY IF EXISTS "galmee_files delete" ON storage.objects;
CREATE POLICY "galmee_files select" ON storage.objects FOR SELECT USING (bucket_id = 'galmee_files');
CREATE POLICY "galmee_files insert" ON storage.objects FOR INSERT WITH CHECK (bucket_id = 'galmee_files');
CREATE POLICY "galmee_files delete" ON storage.objects FOR DELETE USING (bucket_id = 'galmee_files');

-- 2) File index (one row per stored file, owned by a hashed user key)
CREATE TABLE IF NOT EXISTS public.galmee_files (
  id          TEXT PRIMARY KEY,
  user_key    TEXT NOT NULL,
  name        TEXT NOT NULL,
  folder      TEXT NOT NULL DEFAULT 'Uploads',
  source      TEXT NOT NULL DEFAULT 'upload',      -- 'upload' | 'scan'
  mime_type   TEXT,
  size_bytes  BIGINT NOT NULL DEFAULT 0,
  storage_path TEXT NOT NULL,
  pages       INTEGER,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_galmee_files_user ON public.galmee_files (user_key, created_at DESC);
ALTER TABLE public.galmee_files ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "galmee_files rows select" ON public.galmee_files;
DROP POLICY IF EXISTS "galmee_files rows insert" ON public.galmee_files;
DROP POLICY IF EXISTS "galmee_files rows update" ON public.galmee_files;
DROP POLICY IF EXISTS "galmee_files rows delete" ON public.galmee_files;
CREATE POLICY "galmee_files rows select" ON public.galmee_files FOR SELECT USING (true);
CREATE POLICY "galmee_files rows insert" ON public.galmee_files FOR INSERT WITH CHECK (true);
CREATE POLICY "galmee_files rows update" ON public.galmee_files FOR UPDATE USING (true) WITH CHECK (true);
CREATE POLICY "galmee_files rows delete" ON public.galmee_files FOR DELETE USING (true);

-- NOTE: the app signs users in with its own email/password system (not Supabase Auth),
-- so these policies cannot tell users apart on the server. Files are kept private
-- (signed links only) and every path/row is namespaced by a SHA-256 user key.
-- For hard server-side isolation, move sign-in to Supabase Auth and replace
-- `USING (true)` with `USING (user_key = auth.uid()::text)`.
