/**
 * GitHub source provider.
 *
 * Resolves `owner/repo` to its published GitHub releases, keeping only releases
 * that ship a `.rbxm` asset (the installable Roblox model). This is the same
 * release-scanning logic the legacy `syncGitHubReleases` used, lifted behind the
 * SourceProvider interface so the proxy and the registry don't hard-code GitHub.
 */
import axios from 'axios';
import { normalizeVersion } from '../../utils.js';
import { ProviderVersion, RepoManifest, SourceProvider, ProviderNotFound } from './types.js';

const GITHUB_API = 'https://api.github.com';
const GITHUB_RAW = 'https://raw.githubusercontent.com';

function authHeaders(token?: string): Record<string, string> {
  const bearer = token || process.env.GITHUB_TOKEN;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github.v3+json',
    'User-Agent': 'cealshell-registry',
  };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  return headers;
}

export const githubSource: SourceProvider = {
  id: 'github',
  label: 'GitHub',

  repoUrl(owner: string, repo: string): string {
    return `https://github.com/${owner}/${repo}`;
  },

  async fetchVersions(owner: string, repo: string, token?: string): Promise<ProviderVersion[]> {
    const url = `${GITHUB_API}/repos/${owner}/${repo}/releases`;
    let data: any[];
    try {
      const response = await axios.get(url, { headers: authHeaders(token) });
      data = response.data;
    } catch (error: any) {
      if (error.response?.status === 404) {
        throw new ProviderNotFound(`GitHub repository '${owner}/${repo}' not found`);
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
    // `HEAD` resolves to the repo's default branch on raw.githubusercontent.com.
    const base = `${GITHUB_RAW}/${owner}/${repo}/HEAD`;
    const bearer = token || process.env.GITHUB_TOKEN;
    try {
      const response = await axios.get(`${base}/cealshell.toml`, {
        responseType: 'text',
        transformResponse: (d) => d, // keep raw text; don't JSON-parse
        headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined,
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
