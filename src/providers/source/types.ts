/**
 * Source providers — where packages come from.
 *
 * A source provider knows how to turn an `owner/repo` reference into a set of
 * installable versions (each backed by a Roblox `.rbxm`/`.rbxmx` asset). GitHub and
 * Codeberg (Forgejo) are the providers today; the abstraction exists so others
 * can be added without touching the proxy/registry plumbing. Note the contract
 * assumes a release-with-attached-asset model — platforms without releases
 * (e.g. Tangled) don't map onto it cleanly.
 */

export interface ProviderVersion {
  /** Normalised version string, e.g. "1.2.0". */
  version: string;
  /** Raw upstream release/tag identifier, e.g. "v1.2.0". */
  rawTag: string;
  releaseNotes: string | null;
  /** Direct download URL for the .rbxm/.rbxmx asset. */
  rbxmUrl: string;
  /** Upstream release id (for de-duplication / change detection). */
  releaseId: string | null;
  publishedAt: string | null;
}

/**
 * A repository's `cealshell.toml`, fetched from the default branch. Lets a
 * creator point the proxy at a `.rbxm` committed in the repo instead of
 * cutting a release with an attached asset.
 */
export interface RepoManifest {
  /** Raw text of `cealshell.toml`. */
  toml: string;
  /**
   * Build a directly-downloadable URL for a repo-relative path on the default
   * branch (used to resolve a manifest's `rbxm = "path/to/file.rbxm"`).
   */
  rawUrl(path: string): string;
}

export interface SourceProvider {
  /** Stable identifier used in URLs, the registry and the `provider` column. */
  readonly id: string;
  /** Human-facing name. */
  readonly label: string;

  /** Canonical web URL for a repository on this provider. */
  repoUrl(owner: string, repo: string): string;

  /**
   * Fetch every installable version for a repo, newest first. `token` is an
   * optional per-package credential for private repositories; implementations
   * may fall back to a platform-wide token.
   *
   * Throws on transport/auth failure; returns [] for a repo with no usable
   * releases. Distinguish "repo not found" by throwing a {@link ProviderNotFound}.
   */
  fetchVersions(owner: string, repo: string, token?: string): Promise<ProviderVersion[]>;

  /**
   * Fetch the repo's `cealshell.toml` from the default branch, or null when the
   * repo has none (caller then falls back to {@link fetchVersions}). A missing
   * repo is reported as null here too — `fetchVersions` is responsible for
   * raising {@link ProviderNotFound}. Throws only on unexpected transport errors.
   */
  fetchManifest(owner: string, repo: string, token?: string): Promise<RepoManifest | null>;
}

/**
 * Pick the installable model asset from a release's asset list.
 *
 * Roblox ships models in two interchangeable containers: `.rbxm` (binary) and
 * `.rbxmx` (XML). `rbx-reader` parses both, so accept either and prefer the
 * binary when a release attaches both.
 */
export function pickModelAsset(assets: any[] | null | undefined): any | null {
  const named = (assets || []).filter((a: any) => typeof a?.name === 'string');
  return (
    named.find((a: any) => a.name.toLowerCase().endsWith('.rbxm')) ||
    named.find((a: any) => a.name.toLowerCase().endsWith('.rbxmx')) ||
    null
  );
}

/** Thrown when a repository does not exist (or is not visible) on the provider. */
export class ProviderNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderNotFound';
  }
}
