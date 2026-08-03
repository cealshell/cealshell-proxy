/**
 * Wally registry provider (https://wally.run).
 *
 * Two endpoints carry everything we need:
 *   GET /v1/package-metadata/<scope>/<name>            all versions + manifests
 *   GET /v1/package-contents/<scope>/<name>/<version>   the published ZIP
 *
 * The contents endpoint answers **426 Upgrade Required** unless a
 * `Wally-Version` header is sent — the registry uses it to refuse clients older
 * than the package format. It is required, not optional.
 *
 * Wally's layout puts a package's dependencies as *siblings* of the package
 * module, which is why published code reads `require(script.Parent.Promise)`.
 * That is expressed here as `depsFolder = null`.
 */
import axios from 'axios';
import { extractArchive } from '../../services/archive.js';
import { buildPackageTree } from '../../services/rojo.js';
import {
  BuiltPackage,
  RegistryDep,
  RegistryNotFound,
  RegistryProvider,
  RegistryVersion,
  normalizeRange,
  splitPackageName,
} from './types.js';

const WALLY_API = process.env.WALLY_REGISTRY_URL || 'https://api.wally.run';

/**
 * Advertised client version. Wally gates `package-contents` on this; it must be
 * at least the version that introduced the current archive format.
 */
const WALLY_CLIENT_VERSION = process.env.WALLY_CLIENT_VERSION || '0.3.2';

function headers(): Record<string, string> {
  return {
    'Wally-Version': WALLY_CLIENT_VERSION,
    'User-Agent': 'cealshell-registry',
  };
}

/**
 * True when an error means "no such package".
 *
 * `package-metadata` does *not* 404 for an unknown package or scope: it answers
 * **500** with `could not open package <scope>/<name> from index`, because the
 * registry fails while reading the package out of its index checkout. Treating
 * that as a transport failure would report every typo as a broken upstream, so
 * the message is matched explicitly. (`package-contents` does 404 properly.)
 */
function isNotFound(error: any): boolean {
  if (error.response?.status === 404) return true;
  if (error.response?.status !== 500) return false;
  const body = error.response?.data;
  const message = typeof body === 'string' ? body : body?.message;
  return typeof message === 'string' && /could not open package|not found/i.test(message);
}

/**
 * Parse a wally dependency value: `"<scope>/<name>@<range>"`, where the range
 * may itself contain `@`-free comma-separated comparators
 * (e.g. `evaera/promise@>=4.0.0, <5.0.0`).
 */
function parseDependency(alias: string, spec: unknown): RegistryDep | null {
  if (typeof spec !== 'string') return null;
  const at = spec.indexOf('@');
  if (at === -1) return null;
  const pkg = splitPackageName(spec.slice(0, at).trim());
  if (!pkg) return null;
  return {
    alias,
    scope: pkg.scope,
    name: pkg.name,
    range: normalizeRange(spec.slice(at + 1)),
  };
}

function collectDependencies(entry: any): RegistryDep[] {
  const deps: RegistryDep[] = [];
  // `dev-dependencies` are for the package's own tests and are deliberately
  // skipped. `server-dependencies` ship with the package at runtime, so they
  // are resolved like regular ones — the plugin decides the storage scope.
  for (const field of ['dependencies', 'server-dependencies']) {
    const table = entry?.[field];
    if (!table || typeof table !== 'object') continue;
    for (const [alias, spec] of Object.entries(table)) {
      const dep = parseDependency(alias, spec);
      if (dep) deps.push(dep);
    }
  }
  return deps;
}

export const wallyRegistry: RegistryProvider = {
  id: 'wally',
  label: 'Wally',
  depsFolder: null,

  packageUrl(scope: string, name: string): string {
    return `https://wally.run/package/${scope}/${name}`;
  },

  async fetchVersions(scope: string, name: string): Promise<RegistryVersion[]> {
    const url = `${WALLY_API}/v1/package-metadata/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`;
    let data: any;
    try {
      const response = await axios.get(url, { headers: headers() });
      data = response.data;
    } catch (error: any) {
      if (isNotFound(error)) {
        throw new RegistryNotFound(`Wally package '${scope}/${name}' not found`);
      }
      throw error;
    }

    const entries = Array.isArray(data?.versions) ? data.versions : [];
    const versions: RegistryVersion[] = [];
    for (const entry of entries) {
      const version = entry?.package?.version;
      if (typeof version !== 'string' || !version) continue;
      versions.push({
        version,
        // Wally's metadata carries no publish timestamp; the array is already
        // ordered newest-first, which `resolver.ts` relies on rather than dates.
        publishedAt: null,
        dependencies: collectDependencies(entry),
      });
    }
    return versions;
  },

  async build(scope: string, name: string, version: string, instanceName: string): Promise<BuiltPackage> {
    const url = `${WALLY_API}/v1/package-contents/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
    let buffer: Buffer;
    try {
      const response = await axios.get(url, { responseType: 'arraybuffer', headers: headers() });
      buffer = Buffer.from(response.data);
    } catch (error: any) {
      if (isNotFound(error)) {
        throw new RegistryNotFound(`Wally package '${scope}/${name}@${version}' not found`);
      }
      if (error.response?.status === 426) {
        throw new Error(
          `Wally rejected client version '${WALLY_CLIENT_VERSION}'; set WALLY_CLIENT_VERSION to a supported release`
        );
      }
      throw error;
    }

    // A wally archive is the package directory itself: `init.luau` at the root
    // collapses into the package ModuleScript, so the root *is* the entry point.
    return { tree: buildPackageTree(extractArchive(buffer), instanceName), entryPath: [] };
  },
};
