/**
 * Transitive dependency resolution for registry packages.
 *
 * A registry package is rarely self-contained: `sleitnick/component` needs
 * Promise, Signal, Symbol and Trove, each of which may need more. This walks
 * that graph, picks a version per package, builds every archive into instances
 * and wires them together so the published `require` calls resolve unchanged
 * inside Studio.
 *
 * The emitted tree reproduces wally's `_Index` layout, because that is what
 * published code is compiled against:
 *
 *   Component                              <- the root, installed into CealPackages/src
 *   ├── .index                             <- entry module, read by the plugin's ix:register
 *   └── _Index
 *       ├── sleitnick_component@2.4.8
 *       │   ├── Component                  <- the real package tree
 *       │   ├── Promise                    <- link: require(_Index["evaera_promise@4.0.0"].Promise)
 *       │   └── Signal                     <- ... one per declared alias
 *       └── evaera_promise@4.0.0
 *           └── Promise
 *
 * Dependency links are named by the *alias* the depending package declared, not
 * by the package name, since that is the name its source requires. Where those
 * links are placed differs per registry (`RegistryProvider.depsFolder`): wally
 * puts them beside the package, pesde inside a `roblox_packages` folder.
 *
 * Version selection is "highest published version satisfying the range", the
 * same rule wally and pesde use. One version per package is shared across the
 * whole graph when ranges allow; when they genuinely conflict, each dependent
 * keeps its own copy rather than the install failing.
 */
import semver from 'semver';
import {
  InstanceNode,
  makeInstance,
  setSource,
} from './rojo.js';
import {
  RegistryDep,
  RegistryNotFound,
  RegistryProvider,
  RegistryVersion,
  instanceNameFor,
} from '../providers/registry/index.js';

/** Guard rails against a pathological or hostile dependency graph. */
const MAX_PACKAGES = 128;

export interface ResolvedPackage {
  scope: string;
  name: string;
  version: string;
  /** `<scope>_<name>@<version>` — the container folder name under `_Index`. */
  key: string;
  /** Instance name of the package tree inside its container. */
  instanceName: string;
  entryPath: string[];
  dependencies: RegistryDep[];
  tree: InstanceNode;
}

export interface ResolutionResult {
  root: InstanceNode;
  /** Every package in the graph, root first — used for the install summary. */
  packages: ResolvedPackage[];
}

function containerKey(scope: string, name: string, version: string): string {
  return `${scope}_${name}@${version}`;
}

/** Index a Lua path segment, quoting when it isn't a bare identifier. */
function luaIndex(segment: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(segment) ? `.${segment}` : `[${JSON.stringify(segment)}]`;
}

/**
 * Pick the newest version satisfying `range`.
 *
 * A *parseable* range that matches nothing returns null rather than falling
 * back to the newest version: asking for `@99.0.0` must fail loudly, since
 * quietly installing 2.0.3 instead is far worse than an error. The fallback
 * only applies when the range itself can't be understood, which is where
 * registries' non-semver tags would otherwise make a package unresolvable.
 */
function pickVersion(versions: RegistryVersion[], range: string): RegistryVersion | null {
  if (versions.length === 0) return null;

  // An exact string match always wins, including for non-semver tags.
  const exact = versions.find((v) => v.version === range);
  if (exact) return exact;

  const valid = versions.filter((v) => semver.valid(v.version) !== null);
  if (semver.validRange(range) !== null && valid.length > 0) {
    const pool = valid.map((v) => v.version);
    // Prereleases are excluded first so a stable release always wins; a package
    // that has only ever published prereleases still resolves on the retry.
    const match =
      semver.maxSatisfying(pool, range, { includePrerelease: false }) ??
      semver.maxSatisfying(pool, range, { includePrerelease: true });
    return match ? valid.find((v) => v.version === match)! : null;
  }

  // Unparseable range, or nothing semver-shaped to compare against.
  return versions[0];
}

/**
 * Resolve `scope/name@range` and everything it depends on.
 *
 * `rootRange` accepts an exact version, a semver range, or "latest".
 */
export async function resolveGraph(
  provider: RegistryProvider,
  scope: string,
  name: string,
  rootRange: string
): Promise<ResolutionResult> {
  // Package identity -> the version chosen for it, so a diamond dependency is
  // built once and shared.
  const chosen = new Map<string, ResolvedPackage>();
  const versionCache = new Map<string, RegistryVersion[]>();
  const ordered: ResolvedPackage[] = [];

  async function versionsOf(pkgScope: string, pkgName: string): Promise<RegistryVersion[]> {
    const id = `${pkgScope}/${pkgName}`.toLowerCase();
    const cached = versionCache.get(id);
    if (cached) return cached;
    const fetched = await provider.fetchVersions(pkgScope, pkgName);
    versionCache.set(id, fetched);
    return fetched;
  }

  /**
   * Resolve one package and, depth-first, its dependencies. Returns the shared
   * ResolvedPackage. Cycles terminate because a package is inserted into
   * `chosen` *before* its dependencies are walked.
   */
  async function resolve(
    pkgScope: string,
    pkgName: string,
    range: string,
    isRoot: boolean
  ): Promise<ResolvedPackage | null> {
    const identity = `${pkgScope}/${pkgName}`.toLowerCase();

    const existing = chosen.get(identity);
    if (existing) {
      // Already resolved. Reuse it when the range allows, so the graph shares
      // one copy; otherwise this dependent keeps the version it asked for.
      if (!semver.valid(existing.version) || semver.satisfies(existing.version, range, { includePrerelease: true })) {
        return existing;
      }
    }

    const versions = await versionsOf(pkgScope, pkgName);
    if (versions.length === 0) {
      if (isRoot) throw new RegistryNotFound(`'${pkgScope}/${pkgName}' has no installable versions`);
      console.warn(`[resolver] '${identity}' has no installable versions; skipping`);
      return null;
    }

    const picked = pickVersion(versions, range);
    if (!picked) {
      if (isRoot) throw new RegistryNotFound(`No version of '${pkgScope}/${pkgName}' satisfies '${range}'`);
      console.warn(`[resolver] no version of '${identity}' satisfies '${range}'; skipping`);
      return null;
    }

    const key = containerKey(pkgScope, pkgName, picked.version);
    const alreadyBuilt = ordered.find((p) => p.key === key);
    if (alreadyBuilt) {
      if (!existing) chosen.set(identity, alreadyBuilt);
      return alreadyBuilt;
    }

    if (ordered.length >= MAX_PACKAGES) {
      throw new Error(`Dependency graph exceeds ${MAX_PACKAGES} packages; refusing to resolve further`);
    }

    const instanceName = instanceNameFor(pkgName);
    const built = await provider.build(pkgScope, pkgName, picked.version, instanceName);

    const resolved: ResolvedPackage = {
      scope: pkgScope,
      name: pkgName,
      version: picked.version,
      key,
      instanceName,
      entryPath: built.entryPath,
      dependencies: picked.dependencies,
      tree: built.tree,
    };

    // Record before recursing so a dependency cycle resolves to this entry
    // instead of looping forever.
    if (!existing) chosen.set(identity, resolved);
    ordered.push(resolved);

    for (const dep of picked.dependencies) {
      try {
        await resolve(dep.scope, dep.name, dep.range, false);
      } catch (error) {
        if (error instanceof RegistryNotFound) {
          console.warn(`[resolver] dependency '${dep.scope}/${dep.name}' of '${identity}': ${error.message}`);
          continue;
        }
        throw error;
      }
    }

    return resolved;
  }

  const root = await resolve(scope, name, rootRange, true);
  if (!root) throw new RegistryNotFound(`Could not resolve '${scope}/${name}@${rootRange}'`);

  return { root: assemble(provider, root, ordered), packages: ordered };
}

/**
 * Build the final instance tree: an `_Index` of every resolved package, plus
 * the link modules that connect them.
 */
function assemble(
  provider: RegistryProvider,
  root: ResolvedPackage,
  packages: ResolvedPackage[]
): InstanceNode {
  const rootNode = makeInstance('Folder', root.instanceName);
  const index = makeInstance('Folder', '_Index');

  // Resolve a dependency alias to the container that satisfies it. Mirrors the
  // selection made during the walk: exact version match where possible.
  const byIdentity = new Map<string, ResolvedPackage[]>();
  for (const pkg of packages) {
    const id = `${pkg.scope}/${pkg.name}`.toLowerCase();
    byIdentity.set(id, [...(byIdentity.get(id) || []), pkg]);
  }

  function targetFor(dep: RegistryDep): ResolvedPackage | null {
    const candidates = byIdentity.get(`${dep.scope}/${dep.name}`.toLowerCase());
    if (!candidates || candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const match = semver.maxSatisfying(
      candidates.filter((c) => semver.valid(c.version)).map((c) => c.version),
      dep.range,
      { includePrerelease: true }
    );
    return (match && candidates.find((c) => c.version === match)) || candidates[0];
  }

  for (const pkg of packages) {
    const container = makeInstance('Folder', pkg.key);
    container.Children.push(pkg.tree);

    if (pkg.dependencies.length > 0) {
      // Where the links go, and therefore how far it is back up to `_Index`.
      // Links beside the package: _Index/<container>/<Link>       -> 2 hops
      // Links inside a folder:    _Index/<container>/<Pkg>/<dir>/<Link> -> 4 hops
      let linkParent = container;
      let hopsToIndex = 2;

      if (provider.depsFolder) {
        const folder = makeInstance('Folder', provider.depsFolder);
        pkg.tree.Children.push(folder);
        linkParent = folder;
        hopsToIndex = 4;
      }

      for (const dep of pkg.dependencies) {
        const target = targetFor(dep);
        if (!target) continue;

        const path = [
          `script${'.Parent'.repeat(hopsToIndex)}`,
          luaIndex(target.key),
          luaIndex(target.instanceName),
          ...target.entryPath.map(luaIndex),
        ].join('');

        linkParent.Children.push(
          setSource(
            makeInstance('ModuleScript', dep.alias),
            `-- Cealshell dependency link: ${target.scope}/${target.name}@${target.version}\nreturn require(${path})\n`
          )
        );
      }
    }

    index.Children.push(container);
  }

  rootNode.Children.push(index);

  // The `.index` module the plugin copies into CealPackages/<name>, so
  // `require(Packages.Component)` reaches the real module. It is evaluated from
  // CealPackages, hence the `src.<Root>` prefix.
  const entry = [
    `script.Parent.src${luaIndex(root.instanceName)}`,
    '._Index',
    luaIndex(root.key),
    luaIndex(root.instanceName),
    ...root.entryPath.map(luaIndex),
  ].join('');

  rootNode.Children.push(
    setSource(
      makeInstance('ModuleScript', '.index'),
      `-- Generated by Cealshell (${provider.label}: ${root.scope}/${root.name}@${root.version})\nreturn require(${entry})\n`
    )
  );

  return rootNode;
}
