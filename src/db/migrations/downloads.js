export async function migrateDownloads(run) {
  await run(`CREATE TABLE IF NOT EXISTS download_releases (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, version TEXT NOT NULL,
    filename TEXT NOT NULL, object_key TEXT NOT NULL UNIQUE,
    size BIGINT NOT NULL CHECK(size > 0), sha256 TEXT NOT NULL,
    created_at BIGINT NOT NULL)`);
  // All historical releases belong to the original single downloadable item.
  // Do not guess identities from titles, filenames or current membership.
  await run("ALTER TABLE download_releases ADD COLUMN IF NOT EXISTS material_key TEXT NOT NULL DEFAULT 'legacy'");
  await run("ALTER TABLE download_releases ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'legacy' CHECK (category IN ('legacy','training','live','brand','print','purchase','certificates'))");
  await run("CREATE INDEX IF NOT EXISTS download_releases_material_latest ON download_releases(material_key,created_at DESC,id DESC)");
  // Historical uploads permitted repeated version labels; leave those intact.
  await run("CREATE UNIQUE INDEX IF NOT EXISTS download_releases_material_version ON download_releases(material_key,version) WHERE material_key <> 'legacy'");
  await run(`CREATE TABLE IF NOT EXISTS download_events (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL, release_id TEXT,
    user_id BIGINT, organization_id BIGINT,
    event TEXT NOT NULL, status INTEGER, created_at BIGINT NOT NULL)`);
  await run(
    "ALTER TABLE download_events ADD COLUMN IF NOT EXISTS identity_id BIGINT",
  );
  await run(
    "ALTER TABLE download_events ADD COLUMN IF NOT EXISTS account_id BIGINT",
  );
  await run(
    "CREATE INDEX IF NOT EXISTS download_events_created ON download_events(created_at DESC)",
  );
}
