/**
 * Registry providers — where *published packages* come from.
 *
 * This is the sibling abstraction to `providers/source`. The distinction is
 * real, not cosmetic:
 *
 *   source providers (GitHub, Codeberg) host *repositories*. A version is a
 *     release with a prebuilt `.rbxm` attached, and packages have no declared
 *     dependencies — whatever the author put in the model is the whole package.
 *
 *   registry providers (wally, pesde) host *published packages*. A version is
 *     an immutable source archive plus a manifest declaring dependencies on
 *     other packages in the same registry, which have to be resolved
 *     transitively before anything is installable.
 *
 * Because of that, registry packages go through a different pipeline:
 *   fetchVersions -> resolve the dependency graph -> build each archive into
 *   instances (`rojo.ts`) -> link them together (`resolver.ts`).
 */
import { InstanceNode } from '../../services/rojo.js';

/** A dependency edge declared by a package version. */
export interface RegistryDep {
  /** The name the depending package requires it by (`require(script.Parent.Promise)`). */
  alias: string;
  scope: string;
  name: string;
  /** A semver range, already normalised to node-semver syntax. */
  range: string;
}

export interface RegistryVersion {
  /** Exact published version, e.g. "2.4.8". */
  version: string;
  publishedAt: string | null;
  /** Runtime (non-dev, non-peer) dependencies only. */
  dependencies: RegistryDep[];
}

/** A package version built into instances, ready to be linked. */
export interface BuiltPackage {
  /** The package's instance tree, rooted at an instance named as requested. */
  tree: InstanceNode;
  /**
   * Instance path from the tree root down to the module a consumer should
   * `require`. Empty means the root instance *is* the module (wally's
   * `init.luau` convention); pesde points at its target's `lib` file.
   */
  entryPath: string[];
}

export interface RegistryProvider {
  /** Stable identifier used in URLs and the `provider` column, e.g. "wally". */
  readonly id: string;
  /** Human-facing name. */
  readonly label: string;

  /**
   * Where dependency link modules are placed relative to a package's root:
   *   null     siblings of the package root — wally's `_Index/<pkg>/` layout,
   *            matching `require(script.Parent.<Alias>)`.
   *   string   a folder of that name *under* the package root — pesde's
   *            `roblox_packages`, matching `require(script.Parent.Parent.roblox_packages.<alias>)`.
   */
  readonly depsFolder: string | null;

  /** Canonical web URL for a package on this registry. */
  packageUrl(scope: string, name: string): string;

  /**
   * Every published version, newest first. Throws {@link RegistryNotFound} when
   * the package doesn't exist.
   */
  fetchVersions(scope: string, name: string): Promise<RegistryVersion[]>;

  /**
   * Download and build one version into instances, with the root instance named
   * `instanceName`. Throws {@link RegistryNotFound} for an unknown version.
   */
  build(scope: string, name: string, version: string, instanceName: string): Promise<BuiltPackage>;
}

/** Thrown when a package (or version) does not exist on the registry. */
export class RegistryNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryNotFound';
  }
}

/**
 * Normalise a registry's range syntax to node-semver's. Wally emits Cargo-style
 * comma-separated conjunctions (`>=4.0.0, <5.0.0`) which node-semver expects to
 * be space-separated; `^2` and friends already parse as-is.
 */
export function normalizeRange(range: string): string {
  const cleaned = range.replace(/,/g, ' ').trim();
  return cleaned === '' ? '*' : cleaned;
}

/** Split a `scope/name` package identifier. */
export function splitPackageName(full: string): { scope: string; name: string } | null {
  const idx = full.indexOf('/');
  if (idx <= 0 || idx === full.length - 1) return null;
  return { scope: full.slice(0, idx), name: full.slice(idx + 1) };
}

/**
 * The instance name to give a package. Registry names are lowercase
 * (`sleitnick/component`); Studio trees read better capitalised, and because
 * both sides of every generated link are emitted here, the exact choice only
 * has to be consistent.
 */
export function instanceNameFor(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+/, '');
  const safe = cleaned || 'Package';
  const named = /^[A-Za-z_]/.test(safe) ? safe : `_${safe}`;
  return named.charAt(0).toUpperCase() + named.slice(1);
}
