/**
 * pesde registry provider (https://pesde.dev).
 *
 * Endpoints:
 *   GET /v1/packages/<scope>%2F<name>                            versions + targets
 *   GET /v1/packages/<scope>%2F<name>/<version>/<target>/archive  a gzipped TAR
 *
 * The `/` in a package name is percent-encoded *as a single path segment*, so
 * the encoding must survive being placed in the URL (axios would otherwise
 * leave `%2F` alone — we build the string ourselves and never pass it through
 * a URL parser that would decode it).
 *
 * pesde is multi-runtime: one version publishes separate archives per target
 * (`roblox`, `roblox_server`, `lune`, `luau`). Only the Roblox targets are
 * installable into Studio, so a package publishing solely for Lune/Luau is
 * reported as not found rather than silently producing an unusable tree.
 *
 * Unlike wally, a pesde package's dependencies live in a `roblox_packages`
 * folder *inside* the package, which is why published code reads
 * `require(script.Parent.Parent.roblox_packages.go)`.
 */
import axios from 'axios';
import { extractArchive, readText } from '../../services/archive.js';
import { buildPackageTree } from '../../services/rojo.js';
import { parseToml, readStringArray } from '../../services/manifest.js';
import {
  BuiltPackage,
  RegistryDep,
  RegistryNotFound,
  RegistryProvider,
  RegistryVersion,
  normalizeRange,
  splitPackageName,
} from './types.js';

const PESDE_API = process.env.PESDE_REGISTRY_URL || 'https://registry.pesde.dev';

/** Roblox-installable targets, most preferred first. */
const ROBLOX_TARGETS = ['roblox', 'roblox_server'];

function packagePath(scope: string, name: string): string {
  // A literal %2F — one path segment holding "scope/name".
  return `${encodeURIComponent(scope)}%2F${encodeURIComponent(name)}`;
}

/** Pick the best Roblox target present on a version's target map. */
function pickRobloxTarget(targets: Record<string, any> | undefined): string | null {
  if (!targets || typeof targets !== 'object') return null;
  for (const candidate of ROBLOX_TARGETS) {
    if (targets[candidate]) return candidate;
  }
  return null;
}

/**
 * Parse pesde's dependency map. Each entry is a two-element tuple:
 * `[{ name, version, index, target? }, kind]` where kind is `"standard"`,
 * `"dev"` or `"peer"`. Only standard dependencies are installed; dev ones are
 * the package's own tooling, and peers are the consumer's responsibility.
 */
function collectDependencies(deps: any): RegistryDep[] {
  if (!deps || typeof deps !== 'object') return [];
  const out: RegistryDep[] = [];

  for (const [alias, value] of Object.entries(deps)) {
    if (!Array.isArray(value) || value.length === 0) continue;
    const [spec, kind] = value as [any, string];
    if (kind !== undefined && kind !== 'standard') continue;
    if (!spec || typeof spec.name !== 'string') continue;

    // Dependencies from a different index are not resolvable through this
    // registry; skipping keeps the graph walk honest rather than 404-ing later.
    const pkg = splitPackageName(spec.name);
    if (!pkg) continue;

    out.push({
      alias,
      scope: pkg.scope,
      name: pkg.name,
      range: normalizeRange(typeof spec.version === 'string' ? spec.version : '*'),
    });
  }
  return out;
}

export const pesdeRegistry: RegistryProvider = {
  id: 'pesde',
  label: 'pesde',
  depsFolder: 'roblox_packages',

  packageUrl(scope: string, name: string): string {
    return `https://pesde.dev/packages/${scope}/${name}`;
  },

  async fetchVersions(scope: string, name: string): Promise<RegistryVersion[]> {
    const url = `${PESDE_API}/v1/packages/${packagePath(scope, name)}`;
    let data: any;
    try {
      const response = await axios.get(url, { headers: { 'User-Agent': 'cealshell-registry' } });
      data = response.data;
    } catch (error: any) {
      if (error.response?.status === 404) {
        throw new RegistryNotFound(`pesde package '${scope}/${name}' not found`);
      }
      throw error;
    }

    const versionMap = data?.versions;
    if (!versionMap || typeof versionMap !== 'object') return [];

    const versions: RegistryVersion[] = [];
    for (const [version, entry] of Object.entries<any>(versionMap)) {
      const target = pickRobloxTarget(entry?.targets);
      if (!target) continue; // published, but not for Roblox
      versions.push({
        version,
        publishedAt: entry.targets[target]?.published_at || null,
        dependencies: collectDependencies(entry.targets[target]?.dependencies),
      });
    }

    // The API returns versions keyed by an object, so ordering isn't guaranteed;
    // sort newest-first by publish time and let the resolver do semver ranking.
    versions.sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));
    return versions;
  },

  async build(scope: string, name: string, version: string, instanceName: string): Promise<BuiltPackage> {
    // Determine which Roblox target this version actually published.
    const versions = await this.fetchVersions(scope, name);
    if (!versions.some((v) => v.version === version)) {
      throw new RegistryNotFound(`pesde package '${scope}/${name}@${version}' has no Roblox target`);
    }

    let buffer: Buffer | null = null;
    let lastError: any = null;
    for (const target of ROBLOX_TARGETS) {
      const url = `${PESDE_API}/v1/packages/${packagePath(scope, name)}/${encodeURIComponent(version)}/${target}/archive`;
      try {
        const response = await axios.get(url, {
          responseType: 'arraybuffer',
          headers: { 'User-Agent': 'cealshell-registry' },
        });
        buffer = Buffer.from(response.data);
        break;
      } catch (error: any) {
        lastError = error;
        if (error.response?.status === 404) continue; // try the next Roblox target
        throw error;
      }
    }
    if (!buffer) {
      if (lastError?.response?.status === 404) {
        throw new RegistryNotFound(`pesde package '${scope}/${name}@${version}' not found`);
      }
      throw lastError || new Error(`Failed to download pesde package '${scope}/${name}@${version}'`);
    }

    const files = extractArchive(buffer);

    // `pesde.toml` describes what the built package looks like: `build_files`
    // lists the directories that form the tree, and `target.lib` is the module
    // a consumer requires. Both are needed — the archive also carries README,
    // LICENSE and tooling config that must not end up in the tree.
    let buildFiles: string[] | undefined;
    let libPath: string | undefined;

    const manifestText = readText(files, 'pesde.toml');
    if (manifestText) {
      const doc = parseToml(manifestText);
      const target = (doc.target && typeof doc.target === 'object' ? doc.target : {}) as Record<string, unknown>;
      buildFiles = readStringArray(target, 'build_files');
      if (typeof target.lib === 'string') libPath = target.lib;
    }

    const tree = buildPackageTree(files, instanceName, buildFiles);

    // "src/lib.luau" -> ["src", "lib"]: the instance path from the package root
    // down to the entry module, mirroring how `rojo.ts` names things.
    let entryPath: string[] = [];
    if (libPath) {
      const segments = libPath.replace(/^\.\//, '').split('/').filter(Boolean);
      const last = segments.pop();
      if (last) {
        const stem = last.replace(/\.(luau|lua)$/i, '');
        // An `init.luau` collapses into its directory, so it adds no segment.
        entryPath = /^init$/i.test(stem) ? segments : [...segments, stem];
      }
    }

    return { tree, entryPath };
  },
};
