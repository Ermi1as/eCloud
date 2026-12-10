-- ============================================================================
-- Cloud Vault : Supabase setup (safe to re-run)
-- Supabase -> SQL Editor -> New query -> paste -> Run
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
  id           TEXT PRIMARY KEY,
  user_key     TEXT NOT NULL,
  name         TEXT NOT NULL,
  folder       TEXT NOT NULL DEFAULT 'Uploads',
  source       TEXT NOT NULL DEFAULT 'upload',      -- 'upload' | 'scan'
  mime_type    TEXT,
  size_bytes   BIGINT NOT NULL DEFAULT 0,
  storage_path TEXT NOT NULL,
  pages        INTEGER,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Vault features: favourites + trash (soft delete, auto-purged after 30 days by the app)
ALTER TABLE public.galmee_files ADD COLUMN IF NOT EXISTS starred    BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.galmee_files ADD COLUMN IF NOT EXISTS trashed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_galmee_files_user ON public.galmee_files (user_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_galmee_files_trash ON public.galmee_files (user_key, trashed_at);
ALTER TABLE public.galmee_files ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "galmee_files rows select" ON public.galmee_files;
DROP POLICY IF EXISTS "galmee_files rows insert" ON public.galmee_files;
DROP POLICY IF EXISTS "galmee_files rows update" ON public.galmee_files;
DROP POLICY IF EXISTS "galmee_files rows delete" ON public.galmee_files;
CREATE POLICY "galmee_files rows select" ON public.galmee_files FOR SELECT USING (true);
CREATE POLICY "galmee_files rows insert" ON public.galmee_files FOR INSERT WITH CHECK (true);
CREATE POLICY "galmee_files rows update" ON public.galmee_files FOR UPDATE USING (true) WITH CHECK (true);
CREATE POLICY "galmee_files rows delete" ON public.galmee_files FOR DELETE USING (true);

-- 3) Account table used by the sign-in (cross-device login). Skipped if it already exists.
CREATE TABLE IF NOT EXISTS public.galmee_user_data (
  email        TEXT PRIMARY KEY,
  user_profile JSONB NOT NULL DEFAULT '{}'::jsonb,
  records      JSONB NOT NULL DEFAULT '[]'::jsonb,
  events       JSONB NOT NULL DEFAULT '[]'::jsonb,
  settings     JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.galmee_user_data ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "galmee_user_data select" ON public.galmee_user_data;
DROP POLICY IF EXISTS "galmee_user_data insert" ON public.galmee_user_data;
DROP POLICY IF EXISTS "galmee_user_data update" ON public.galmee_user_data;
CREATE POLICY "galmee_user_data select" ON public.galmee_user_data FOR SELECT USING (true);
CREATE POLICY "galmee_user_data insert" ON public.galmee_user_data FOR INSERT WITH CHECK (true);
CREATE POLICY "galmee_user_data update" ON public.galmee_user_data FOR UPDATE USING (true) WITH CHECK (true);

-- 4) API access. Newer Supabase projects do NOT expose new tables to the Data API automatically,
--    which causes "refused the request (401/403)". These grants are required.
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.galmee_files     TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.galmee_user_data TO anon, authenticated;
NOTIFY pgrst, 'reload schema';

-- NOTE: sign-in is the app's own email/password system (not Supabase Auth), so these policies
-- cannot tell users apart on the server. Files are private (signed links only) and every
-- path/row is namespaced by a SHA-256 user key. For hard server-side isolation, move sign-in
-- to Supabase Auth and replace `USING (true)` with `USING (user_key = auth.uid()::text)`.
