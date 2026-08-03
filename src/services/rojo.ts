/**
 * Source tree -> instance tree, following Rojo's file conventions.
 *
 * The GitHub/Codeberg providers ship a prebuilt `.rbxm` that `rbxm.ts` parses
 * straight into instances. Registry providers (wally, pesde) ship *source*, so
 * the mapping from files to instances has to be done here. Rojo's conventions
 * are the de-facto standard every Roblox package is authored against:
 *
 *   init.luau / init.lua      the containing folder becomes a ModuleScript
 *   init.server.luau          ... a Script
 *   init.client.luau          ... a LocalScript
 *   foo.luau / foo.lua        ModuleScript "foo"
 *   foo.server.luau           Script "foo"
 *   foo.client.luau           LocalScript "foo"
 *   foo.json                  ModuleScript "foo" returning the decoded table
 *   foo.txt                   StringValue "foo"
 *   (any other directory)     Folder
 *
 * When the archive carries a `default.project.json`, that wins: the author has
 * described the tree explicitly and guessing from filenames would produce the
 * wrong shape. The supported subset covers `$className`, `$path` and nested
 * children — enough for the library projects that get published to a registry.
 *
 * The emitted shape matches what `rbxm.ts` produces and the plugin's
 * `packager:build` consumes: { ClassName, Name, Properties, Children }.
 */
import { FileMap, readText } from './archive.js';

export interface InstanceNode {
  ClassName: string;
  Name: string;
  Properties: Record<string, { type: string; value: unknown }>;
  Children: InstanceNode[];
}

/** Files that are never useful inside Studio. */
const IGNORED_BASENAMES = new Set([
  'wally.toml',
  'wally.lock',
  'pesde.toml',
  'pesde.lock',
  '.luaurc',
  'default.project.json',
  'selene.toml',
  'stylua.toml',
  'aftman.toml',
  'rokit.toml',
  'foreman.toml',
  '.gitignore',
  '.gitattributes',
]);

/** Test/spec companions bloat the payload and never need to ship. */
function isTestFile(basename: string): boolean {
  return /\.(spec|test)\.(luau?|json)$/i.test(basename);
}

export function makeInstance(className: string, name: string): InstanceNode {
  return { ClassName: className, Name: name, Properties: {}, Children: [] };
}

export function setSource(node: InstanceNode, source: string): InstanceNode {
  node.Properties.Source = { type: 'string', value: source };
  return node;
}

/** Classify a Luau/Lua filename into its script class and instance name. */
function classifyScript(basename: string): { className: string; name: string } | null {
  const m = basename.match(/^(.*?)(?:\.(server|client))?\.(luau|lua)$/i);
  if (!m) return null;
  const [, stem, kind] = m;
  if (!stem) return null;
  const className = kind?.toLowerCase() === 'server' ? 'Script'
    : kind?.toLowerCase() === 'client' ? 'LocalScript'
    : 'ModuleScript';
  return { className, name: stem };
}

// --- JSON -> Lua ------------------------------------------------------------

function luaString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`;
}

/** A bare identifier can be written `key =`; anything else needs `["key"] =`. */
function luaKey(key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `${key} = ` : `[${luaString(key)}] = `;
}

function luaValue(value: unknown, indent: string): string {
  if (value === null || value === undefined) return 'nil';
  if (typeof value === 'string') return luaString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'nil';
  if (typeof value === 'boolean') return String(value);

  const inner = `${indent}\t`;
  if (Array.isArray(value)) {
    if (value.length === 0) return '{}';
    const items = value.map((v) => `${inner}${luaValue(v, inner)},`);
    return `{\n${items.join('\n')}\n${indent}}`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return '{}';
  const items = entries.map(([k, v]) => `${inner}${luaKey(k)}${luaValue(v, inner)},`);
  return `{\n${items.join('\n')}\n${indent}}`;
}

/** Turn a `.json` data file into a ModuleScript that returns the same table. */
function jsonToModuleSource(text: string): string {
  try {
    return `return ${luaValue(JSON.parse(text), '')}\n`;
  } catch {
    return 'return nil\n';
  }
}

// --- Filename-convention build ----------------------------------------------

interface DirNode {
  dirs: Map<string, DirNode>;
  files: Map<string, Buffer>;
}

function emptyDir(): DirNode {
  return { dirs: new Map(), files: new Map() };
}

/** Group a flat path->contents map into a directory tree, rooted at `prefix`. */
function buildDirTree(files: FileMap, prefix = ''): DirNode {
  const root = emptyDir();
  const normalizedPrefix = prefix ? `${prefix.replace(/\/+$/, '')}/` : '';

  for (const [path, contents] of files) {
    if (normalizedPrefix && !path.startsWith(normalizedPrefix)) continue;
    const relative = path.slice(normalizedPrefix.length);
    if (!relative) continue;

    const parts = relative.split('/');
    const basename = parts.pop()!;
    let dir = root;
    for (const part of parts) {
      let next = dir.dirs.get(part);
      if (!next) {
        next = emptyDir();
        dir.dirs.set(part, next);
      }
      dir = next;
    }
    dir.files.set(basename, contents);
  }

  return root;
}

/** Build one non-directory file into an instance, or null when it isn't shippable. */
function fileToInstance(basename: string, contents: Buffer): InstanceNode | null {
  if (IGNORED_BASENAMES.has(basename.toLowerCase()) || isTestFile(basename)) return null;

  const script = classifyScript(basename);
  if (script) return setSource(makeInstance(script.className, script.name), contents.toString('utf8'));

  if (/\.json$/i.test(basename) && !/\.meta\.json$/i.test(basename)) {
    const name = basename.replace(/\.json$/i, '');
    return setSource(makeInstance('ModuleScript', name), jsonToModuleSource(contents.toString('utf8')));
  }

  if (/\.(txt|md)$/i.test(basename)) {
    const node = makeInstance('StringValue', basename.replace(/\.(txt|md)$/i, ''));
    node.Properties.Value = { type: 'string', value: contents.toString('utf8') };
    return node;
  }

  return null;
}

/**
 * Convert a directory to an instance named `name`. A directory containing an
 * `init.*` file collapses into that script (its siblings becoming its children),
 * which is what makes `require(Package)` resolve to the package's own module.
 */
function dirToInstance(dir: DirNode, name: string): InstanceNode {
  let node: InstanceNode | null = null;

  for (const initName of ['init.luau', 'init.lua', 'init.server.luau', 'init.server.lua', 'init.client.luau', 'init.client.lua']) {
    const contents = dir.files.get(initName);
    if (contents) {
      const kind = classifyScript(initName)!;
      node = setSource(makeInstance(kind.className, name), contents.toString('utf8'));
      dir.files.delete(initName);
      break;
    }
  }

  if (!node) node = makeInstance('Folder', name);

  for (const [basename, contents] of dir.files) {
    const child = fileToInstance(basename, contents);
    if (child) node.Children.push(child);
  }
  for (const [dirname, child] of dir.dirs) {
    node.Children.push(dirToInstance(child, dirname));
  }

  return node;
}

// --- default.project.json build ---------------------------------------------

interface ProjectNode {
  $className?: string;
  $path?: string;
  $properties?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Build the subtree a `$path` points at (a directory or a single file). */
function buildFromPath(files: FileMap, path: string, name: string): InstanceNode | null {
  const clean = path.replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');

  const direct = files.get(clean);
  if (direct) {
    const basename = clean.split('/').pop()!;
    const node = fileToInstance(basename, direct);
    if (node) node.Name = name; // the project file names it, not the filename
    return node;
  }

  const hasChildren = [...files.keys()].some((p) => p.startsWith(`${clean}/`));
  if (!hasChildren) return null;
  return dirToInstance(buildDirTree(files, clean), name);
}

function buildProjectNode(files: FileMap, spec: ProjectNode, name: string): InstanceNode | null {
  let node: InstanceNode | null = null;

  if (typeof spec.$path === 'string') {
    node = buildFromPath(files, spec.$path, name);
  }
  if (!node) {
    node = makeInstance(typeof spec.$className === 'string' ? spec.$className : 'Folder', name);
  } else if (typeof spec.$className === 'string' && node.ClassName === 'Folder') {
    node.ClassName = spec.$className;
  }

  if (spec.$properties && typeof spec.$properties === 'object') {
    for (const [key, value] of Object.entries(spec.$properties)) {
      if (typeof value === 'string') node.Properties[key] = { type: 'string', value };
      else if (typeof value === 'number') node.Properties[key] = { type: 'float', value };
      else if (typeof value === 'boolean') node.Properties[key] = { type: 'bool', value };
    }
  }

  for (const [key, value] of Object.entries(spec)) {
    if (key.startsWith('$') || typeof value !== 'object' || value === null) continue;
    const child = buildProjectNode(files, value as ProjectNode, key);
    if (child) {
      // A project child overrides a same-named child produced from $path.
      const existing = node.Children.findIndex((c) => c.Name === key);
      if (existing !== -1) node.Children.splice(existing, 1);
      node.Children.push(child);
    }
  }

  return node;
}

/**
 * Build a package's instance tree from its extracted archive.
 *
 * `name` is the instance name the root should take. `roots` optionally limits
 * the build to specific paths (pesde's `build_files`); when omitted the whole
 * archive is built with the filename conventions, honouring
 * `default.project.json` if the author shipped one.
 */
export function buildPackageTree(files: FileMap, name: string, roots?: string[]): InstanceNode {
  const projectText = readText(files, 'default.project.json');
  if (projectText && !roots) {
    try {
      const project = JSON.parse(projectText) as { tree?: ProjectNode };
      if (project.tree && typeof project.tree === 'object') {
        const built = buildProjectNode(files, project.tree, name);
        if (built) return built;
      }
    } catch {
      // Malformed project file — fall through to the filename conventions.
    }
  }

  if (roots && roots.length > 0) {
    // pesde declares which directories form the built package; everything else
    // in the archive (README, LICENSE, tooling config) is not part of the tree.
    const root = makeInstance('Folder', name);
    for (const entry of roots) {
      const child = buildFromPath(files, entry, entry.replace(/^\.\//, '').replace(/\/+$/, '').split('/').pop() || entry);
      if (child) root.Children.push(child);
    }
    return root;
  }

  return dirToInstance(buildDirTree(files), name);
}
