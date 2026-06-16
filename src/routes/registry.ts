/**
 * The package proxy.
 *
 * `api.cealshell.dev` acts as a stateless proxy in front of source providers
 * (GitHub, Codeberg): `GET /github/:ref`, `GET /codeberg/:ref` and the
 * prefix-less default `GET /:ref` (which resolves through GitHub),
 * where `:ref` is `owner:repo[@version]` (e.g. `janisfox:marble@latest`).
 * It resolves the repo through the source provider and returns the install
 * payload (parsed instances). Resolved versions are cached in package_versions;
 * no request logging or download counting is performed.
 */
import express, { Router, Request, Response } from 'express';
import { query } from '../db/connection.js';
import {
  getSourceProvider,
  ProviderNotFound,
} from '../providers/source/index.js';
import {
  parseProxyRef,
  upsertProxyPackage,
  syncPackageVersions,
} from '../services/registry.js';
import { parseRbxmToInstances } from '../services/rbxm.js';

// --- Envelope helpers (shared with the v2 surface the CLI already speaks) -----
function ok(res: Response, data: unknown, status = 200) {
  return res.status(status).json({ ok: true, data });
}
function fail(res: Response, status: number, code: string, message: string) {
  return res.status(status).json({ ok: false, error: { code, message } });
}

/**
 * Core proxy handler, parameterised by provider id. Resolves a ref, syncs the
 * repo's versions and returns parsed instances.
 */
async function handleProxy(providerId: string, req: Request, res: Response) {
  const provider = getSourceProvider(providerId);

  if (!provider) {
    return fail(res, 400, 'unknown_provider', `Unknown provider '${providerId}'`);
  }

  const parsed = parseProxyRef(req.params.ref);
  if (!parsed) {
    return fail(res, 400, 'bad_reference', `Invalid reference '${req.params.ref}'. Use owner:repo[@version].`);
  }
  const { owner, repo, version } = parsed;

  // Find-or-create the canonical package row (the version cache key).
  let pkg: { id: string; slug: string; created: boolean };
  try {
    pkg = await upsertProxyPackage(provider.id, owner, repo);
  } catch (err) {
    console.error('[proxy] upsert failed:', err);
    return fail(res, 500, 'internal_error', 'Failed to register package');
  }

  // Sync versions from the provider. ProviderNotFound => the repo doesn't exist;
  // clean up the row we just created (if it has no versions) and 404.
  try {
    await syncPackageVersions(pkg.id, provider.id, owner, repo);
  } catch (err) {
    if (err instanceof ProviderNotFound) {
      if (pkg.created) {
        await query('DELETE FROM packages WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM package_versions WHERE package_id = $1)', [pkg.id]);
      }
      return fail(res, 404, 'not_found', `${provider.label} repository '${owner}/${repo}' not found`);
    }
    console.error('[proxy] sync failed:', err);
    return fail(res, 502, 'sync_failed', 'Failed to read releases from the provider');
  }

  // Resolve the requested version (or the newest published one).
  let versionRow;
  if (version === 'latest') {
    versionRow = await query(
      'SELECT version, rbxm_url, release_notes FROM package_versions WHERE package_id = $1 ORDER BY published_at DESC LIMIT 1',
      [pkg.id]
    );
  } else {
    versionRow = await query(
      'SELECT version, rbxm_url, release_notes FROM package_versions WHERE package_id = $1 AND version = $2 LIMIT 1',
      [pkg.id, version]
    );
  }

  if (versionRow.rows.length === 0) {
    return fail(res, 404, 'version_not_found', `No installable version '${version}' for '${owner}/${repo}'. Ship a .rbxm in a release asset, or add a cealshell.toml pointing to one.`);
  }

  const row = versionRow.rows[0];
  const instances = await parseRbxmToInstances(row.rbxm_url);
  if (instances === null) {
    return fail(res, 502, 'parse_failed', 'Package asset could not be parsed');
  }

  return ok(res, {
    package: { provider: provider.id, owner, repo, slug: pkg.slug, version: row.version },
    instances,
    release_notes: row.release_notes || null,
  });
}

/** A router that proxies a single provider, mounted at e.g. `/github`. */
export function makeProxyRouter(providerId: string): Router {
  const router: Router = express.Router();
  router.get('/:ref', (req, res) => handleProxy(providerId, req, res));
  return router;
}

/**
 * The prefix-less default handler, mounted at the app root. Only claims refs of
 * the shape `owner:repo[@version]`; anything else falls through to the 404.
 */
export function defaultProxyHandler(req: Request, res: Response, next: express.NextFunction) {
  if (!parseProxyRef(req.params.ref)) {
    return next();
  }
  return handleProxy('github', req, res);
}
