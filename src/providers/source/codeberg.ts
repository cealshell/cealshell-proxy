/**
 * Codeberg source provider.
 *
 * Codeberg runs Forgejo, whose REST API is Gitea-compatible and mirrors GitHub's
 * release model closely: `GET /api/v1/repos/{owner}/{repo}/releases` returns
 * releases, each carrying `assets[]` with a `browser_download_url`. As with the
 * GitHub provider we keep only releases that ship a `.rbxm` asset.
 */
import axios from 'axios';
import { normalizeVersion } from '../../utils.js';
import { ProviderVersion, RepoManifest, SourceProvider, ProviderNotFound } from './types.js';

const CODEBERG_API = 'https://codeberg.org/api/v1';

function authHeaders(token?: string): Record<string, string> {
  const bearer = token || process.env.CODEBERG_TOKEN;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'cealshell-registry',
  };
  // Forgejo/Gitea use the `token` auth scheme.
  if (bearer) headers.Authorization = `token ${bearer}`;
  return headers;
}

export const codebergSource: SourceProvider = {
  id: 'codeberg',
  label: 'Codeberg',

  repoUrl(owner: string, repo: string): string {
    return `https://codeberg.org/${owner}/${repo}`;
  },

  async fetchVersions(owner: string, repo: string, token?: string): Promise<ProviderVersion[]> {
    const url = `${CODEBERG_API}/repos/${owner}/${repo}/releases`;
    let data: any[];
    try {
      const response = await axios.get(url, { headers: authHeaders(token) });
      data = response.data;
    } catch (error: any) {
      if (error.response?.status === 404) {
        throw new ProviderNotFound(`Codeberg repository '${owner}/${repo}' not found`);
      }
      throw error;
    }

    const versions: ProviderVersion[] = [];
    for (const release of data) {
      if (release.draft) continue;
      const rbxmAsset = (release.assets || []).find((a: any) => typeof a.name === 'string' && a.name.endsWith('.rbxm'));
      if (!rbxmAsset) continue;

      versions.push({
        version: normalizeVersion(release.tag_name),
        rawTag: release.tag_name,
        releaseNotes: release.body || null,
        rbxmUrl: rbxmAsset.browser_download_url,
        releaseId: release.id != null ? String(release.id) : null,
        publishedAt: release.published_at || null,
      });
    }
    return versions;
  },

  async fetchManifest(owner: string, repo: string, token?: string): Promise<RepoManifest | null> {
    // Forgejo's `/raw/{filepath}` serves the default branch and returns the file
    // bytes directly (no `ref` => default branch), so the same base resolves
    // both the manifest and any `.rbxm` it references.
    const base = `${CODEBERG_API}/repos/${owner}/${repo}/raw`;
    try {
      const response = await axios.get(`${base}/cealshell.toml`, {
        responseType: 'text',
        transformResponse: (d) => d,
        headers: authHeaders(token),
      });
      return {
        toml: String(response.data),
        rawUrl: (path: string) => `${base}/${encodeURI(path.replace(/^\/+/, ''))}`,
      };
    } catch (error: any) {
      if (error.response?.status === 404) return null; // no manifest (or no repo)
      throw error;
    }
  },
};
