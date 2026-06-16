import { query } from './connection.js';

/**
 * The proxy is stateless apart from a small version cache. `packages` +
 * `package_versions` hold one canonical row per (provider, owner, repo) keying
 * its resolved versions — there is no account/registry data here, so
 * `creator_id` is always NULL (the column is kept only so the shared upsert
 * statement is unchanged).
 */

/**
 * DESTRUCTIVE: drop the cache tables and all of their data. NOT part of a normal
 * migration — `createSchema()` is idempotent on its own. Only call this for an
 * intentional, from-scratch reset.
 */
export async function dropAllTables() {
  console.warn('⚠️  Dropping ALL proxy cache tables — every row will be permanently deleted.');

  const drops = [
    `DROP TABLE IF EXISTS package_versions CASCADE`,
    `DROP TABLE IF EXISTS packages CASCADE`,
  ];

  for (const cmd of drops) {
    await query(cmd);
  }

  console.warn('✓ All tables dropped');
}

export async function createSchema() {
  console.log('Creating database schema...');

  const commands = [
    // Canonical package rows — one per upstream repo, used purely as the cache
    // key for resolved versions. creator_id is always NULL here.
    `CREATE TABLE IF NOT EXISTS packages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      creator_id UUID,
      name VARCHAR(100) NOT NULL,
      slug VARCHAR(100) NOT NULL,
      description TEXT NOT NULL,
      github_url TEXT NOT NULL,
      provider VARCHAR(32) NOT NULL DEFAULT 'github',
      source_owner VARCHAR(255),
      source_repo VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,

    // One canonical row per upstream repo (case-insensitive).
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_packages_provider_source
       ON packages(provider, LOWER(source_owner), LOWER(source_repo))
       WHERE source_owner IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_packages_provider ON packages(provider)`,

    // Package versions — the cached release list for each proxied repo.
    `CREATE TABLE IF NOT EXISTS package_versions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      package_id UUID NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
      version VARCHAR(50) NOT NULL,
      release_notes TEXT,
      rbxm_url TEXT NOT NULL,
      rbxm_file_path TEXT,
      github_release_id VARCHAR(255),
      published_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(package_id, version)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_package_versions_package_id ON package_versions(package_id)`,
    `CREATE INDEX IF NOT EXISTS idx_package_versions_version ON package_versions(version)`,
  ];

  for (const cmd of commands) {
    try {
      await query(cmd);
      console.log(`✓ ${cmd.split('\n')[0].substring(0, 50)}...`);
    } catch (error: any) {
      // Ignore "already exists" errors
      if (!error.message.includes('already exists')) {
        console.error('Error creating schema:', error);
        throw error;
      }
    }
  }

  console.log('✓ Database schema initialized');
}
