/**
 * Registry service — the shared core behind the on-demand GitHub proxy.
 *
 * Responsibilities:
 *   - parse `owner:repo@version` references and provider repo URLs
 *   - upsert the canonical package row for a (provider, owner, repo) — used
 *     purely as a cache key for resolved versions
 *   - sync a package's versions from its source provider (the version cache)
 *
 * It intentionally does NOT import from routes/* so it can be shared without
 * creating import cycles. Asset parsing (rbxm -> instances) lives in
 * services/rbxm.ts. No request logging is performed.
 */
import { query } from '../db/connection.js';
import { slugify, normalizeVersion } from '../utils.js';
import { getSourceProvider, ProviderVersion, SourceProvider } from '../providers/source/index.js';
import { parseCealshellManifest, isAbsoluteUrl } from './manifest.js';

export interface ProxyRef {
  owner: string;
  repo: string;
  version: string;
}

/** Parse a provider web URL (e.g. https://github.com/owner/repo) to owner/repo. */
export function parseRepoUrl(url: string): { owner: string; repo: string } | null {
  const m = url.match(/github\.com\/([^/]+)\/([^/#?]+)/i);
  if (!m) return null;
  return { owner: m[1], repo: m[2].replace(/\.git$/i, '') };
}

/**
 * Parse the proxy reference form `owner:repo[@version]` (also accepts
 * `owner/repo[@version]`). Returns null when owner or repo is missing.
 */
export function parseProxyRef(ref: string): ProxyRef | null {
  const [head, versionPart] = ref.split('@');
  const version = (versionPart || 'latest').trim();
  const sep = head.includes(':') ? ':' : head.includes('/') ? '/' : null;
  if (!sep) return null;
  const idx = head.indexOf(sep);
  const owner = head.slice(0, idx).trim();
  const repo = head.slice(idx + 1).trim();
  if (!owner || !repo) return null;
  return { owner, repo, version };
}

/**
 * Find or create the canonical package row for a (provider, owner, repo).
 * These rows exist only as a cache key for resolved versions — they have no
 * account creator (creator_id NULL) and are never browsable.
 */
export async function upsertProxyPackage(
  provider: string,
  owner: string,
  repo: string
): Promise<{ id: string; slug: string; created: boolean }> {
  const existing = await query(
    `SELECT id, slug FROM packages
     WHERE provider = $1 AND LOWER(source_owner) = LOWER($2) AND LOWER(source_repo) = LOWER($3)
     LIMIT 1`,
    [provider, owner, repo]
  );
  if (existing.rows.length > 0) {
    return { id: existing.rows[0].id, slug: existing.rows[0].slug, created: false };
  }

  const src = getSourceProvider(provider);
  const githubUrl = src ? src.repoUrl(owner, repo) : '';
  const slug = slugify(repo);

  try {
    const inserted = await query(
      `INSERT INTO packages
         (creator_id, name, slug, description, github_url, provider, source_owner, source_repo)
       VALUES (NULL, $1, $2, $3, $4, $5, $6, $7)
       RETURNING id, slug`,
      [repo, slug, `${owner}/${repo} — imported from ${src?.label || provider}.`, githubUrl, provider, owner, repo]
    );
    const pkg = inserted.rows[0];
    return { id: pkg.id, slug: pkg.slug, created: true };
  } catch (err: any) {
    // Unique-violation race: another request created it first — re-select.
    if (err?.code === '23505') {
      const reselect = await query(
        `SELECT id, slug FROM packages
         WHERE provider = $1 AND LOWER(source_owner) = LOWER($2) AND LOWER(source_repo) = LOWER($3)
         LIMIT 1`,
        [provider, owner, repo]
      );
      if (reselect.rows.length > 0) {
        return { id: reselect.rows[0].id, slug: reselect.rows[0].slug, created: false };
      }
    }
    throw err;
  }
}

/**
 * Resolve a repo's installable versions, preferring a `cealshell.toml` manifest
 * (a creator-committed `.rbxm`) over the provider's releases. When a manifest is
 * present and valid it is the sole source — releases are ignored — so adopting a
 * manifest cleanly replaces the release-asset workflow.
 */
async function resolveVersions(
  src: SourceProvider,
  owner: string,
  repo: string,
  token?: string
): Promise<ProviderVersion[]> {
  const manifest = await src.fetchManifest(owner, repo, token);
  if (manifest) {
    const m = parseCealshellManifest(manifest.toml);
    if (m) {
      const rbxmUrl = isAbsoluteUrl(m.rbxm) ? m.rbxm : manifest.rawUrl(m.rbxm);
      // The manifest tracks HEAD, so there is a single rolling version. Stamp it
      // with the current time so it sorts as the newest published version.
      return [{
        version: normalizeVersion(m.version),
        rawTag: m.version,
        releaseNotes: m.releaseNotes ?? null,
        rbxmUrl,
        releaseId: null,
        publishedAt: new Date().toISOString(),
      }];
    }
    console.warn(`[registry] ${owner}/${repo} has a cealshell.toml but it is invalid; falling back to releases`);
  }
  return src.fetchVersions(owner, repo, token);
}

/**
 * Sync a package's versions from its source provider, inserting any new ones.
 * Returns the number added. May throw (e.g. ProviderNotFound) — callers decide
 * whether to swallow or surface it.
 */
export async function syncPackageVersions(
  packageId: string,
  provider: string,
  owner: string,
  repo: string,
  token?: string
): Promise<{ added: number }> {
  const src = getSourceProvider(provider);
  if (!src) {
    console.error(`[registry] Unknown source provider '${provider}'`);
    return { added: 0 };
  }

  const versions = await resolveVersions(src, owner, repo, token);
  let added = 0;
  for (const v of versions) {
    const existing = await query(
      'SELECT id FROM package_versions WHERE package_id = $1 AND version = $2',
      [packageId, v.version]
    );
    if (existing.rows.length === 0) {
      await query(
        `INSERT INTO package_versions (package_id, version, release_notes, rbxm_url, github_release_id, published_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [packageId, v.version, v.releaseNotes, v.rbxmUrl, v.releaseId, v.publishedAt]
      );
      added++;
    }
  }
  return { added };
}
