/**
 * `cealshell.toml` support — the creator-authored manifest that points the proxy
 * at a `.rbxm` committed in the repository instead of a release asset.
 *
 * The supported schema is intentionally small (a single current version):
 *
 *   [package]
 *   name = "marble"                 # optional, defaults to the repo name
 *   version = "1.2.0"               # required
 *   rbxm = "dist/Marble.rbxm"       # required: repo-relative path OR absolute URL
 *   description = "A bouncing marble"   # optional
 *   release_notes = "..."           # optional, shown as the install notes
 *
 * Keys may also be written at the document root (without the `[package]`
 * header). Because the manifest is read from the default branch, a manifest
 * install always tracks the file at HEAD — bumping `version` simply re-labels
 * the same rolling source (unlike release assets, which are immutable).
 *
 * A deliberately minimal TOML reader lives here rather than a dependency: the
 * schema is flat strings, so we only need section headers, comments and quoted/
 * bare scalar values.
 */

export interface CealshellManifest {
  version: string;
  /** Repo-relative path to the `.rbxm`, or an absolute http(s) URL. */
  rbxm: string;
  name?: string;
  description?: string;
  releaseNotes?: string;
}

export type TomlTable = Record<string, unknown>;

/**
 * Parse a (small, flat) TOML document into nested plain objects. Exported
 * because the registry providers read `pesde.toml` with the same reader.
 */
export function parseToml(text: string): TomlTable {
  const root: TomlTable = {};
  let current: TomlTable = root;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;

    const section = line.match(/^\[([^\]]+)\]$/);
    if (section) {
      current = root;
      for (const part of section[1].split('.')) {
        const key = part.trim();
        if (!key) continue;
        if (typeof current[key] !== 'object' || current[key] === null) {
          current[key] = {};
        }
        current = current[key] as TomlTable;
      }
      continue;
    }

    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    if (!key) continue;
    current[key] = parseValue(line.slice(eq + 1).trim());
  }

  return root;
}

/** Remove a trailing `# comment`, ignoring `#` inside quoted strings. */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseValue(raw: string): unknown {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    return raw
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t');
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1); // literal string, no escapes
  }
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  // Single-line inline array, e.g. pesde's `build_files = ["src"]`. Nested
  // arrays and multi-line arrays aren't emitted by the manifests we read.
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const body = raw.slice(1, -1).trim();
    if (!body) return [];
    return splitTopLevel(body).map((item) => parseValue(item.trim()));
  }
  return raw; // bare/unquoted fallback
}

/** Split on commas that aren't inside a quoted string. */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (ch === quote && body[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/** Read a string array (a missing or non-array key yields undefined). */
export function readStringArray(table: TomlTable, key: string): string[] | undefined {
  const v = table[key];
  if (!Array.isArray(v)) return undefined;
  const items = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '');
  return items.length > 0 ? items : undefined;
}

function readString(table: TomlTable, key: string): string | undefined {
  const v = table[key];
  if (typeof v === 'string') return v.trim() || undefined;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

/**
 * Parse and validate a `cealshell.toml`. Returns null when the document is
 * unreadable or is missing the required `version`/`rbxm` fields.
 */
export function parseCealshellManifest(text: string): CealshellManifest | null {
  let doc: TomlTable;
  try {
    doc = parseToml(text);
  } catch {
    return null;
  }

  const pkg = (typeof doc.package === 'object' && doc.package !== null)
    ? (doc.package as TomlTable)
    : doc;

  const version = readString(pkg, 'version');
  const rbxm = readString(pkg, 'rbxm');
  if (!version || !rbxm) return null;

  return {
    version,
    rbxm,
    name: readString(pkg, 'name'),
    description: readString(pkg, 'description'),
    releaseNotes: readString(pkg, 'release_notes'),
  };
}

/** True when `rbxm` is an absolute URL rather than a repo-relative path. */
export function isAbsoluteUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}
