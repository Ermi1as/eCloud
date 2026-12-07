-- ============================================================================
-- CloudVault — Lossless Cloud File & Document Storage
-- Supabase Schema & Storage Bucket Setup
-- ============================================================================

INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('cloud_vault_files', 'cloud_vault_files', true, 52428800)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Public Read CloudVault" ON storage.objects;
CREATE POLICY "Public Read CloudVault"
ON storage.objects FOR SELECT
USING (bucket_id = 'cloud_vault_files');

DROP POLICY IF EXISTS "Public Insert CloudVault" ON storage.objects;
CREATE POLICY "Public Insert CloudVault"
ON storage.objects FOR INSERT
WITH CHECK (bucket_id = 'cloud_vault_files');

DROP POLICY IF EXISTS "Public Update CloudVault" ON storage.objects;
CREATE POLICY "Public Update CloudVault"
ON storage.objects FOR UPDATE
USING (bucket_id = 'cloud_vault_files');

DROP POLICY IF EXISTS "Public Delete CloudVault" ON storage.objects;
CREATE POLICY "Public Delete CloudVault"
ON storage.objects FOR DELETE
USING (bucket_id = 'cloud_vault_files');

CREATE TABLE IF NOT EXISTS public.cloud_vault_items (
  id TEXT PRIMARY KEY,
  user_email TEXT NOT NULL,
  auto_name TEXT NOT NULL,
  original_filename TEXT,
  doc_category TEXT DEFAULT 'Photo / Document',
  detected_date TEXT,
  detected_amount TEXT,
  detected_ref TEXT,
  ocr_text TEXT,
  mime_type TEXT,
  file_size BIGINT DEFAULT 0,
  width INTEGER DEFAULT 0,
  height INTEGER DEFAULT 0,
  storage_path TEXT NOT NULL,
  public_url TEXT NOT NULL,
  folder_name TEXT DEFAULT 'Photo / Document',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cloud_vault_user_email ON public.cloud_vault_items(user_email, created_at DESC);

ALTER TABLE public.cloud_vault_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow all access to cloud_vault_items" ON public.cloud_vault_items;
CREATE POLICY "Allow all access to cloud_vault_items"
ON public.cloud_vault_items FOR ALL
USING (true)
WITH CHECK (true);
