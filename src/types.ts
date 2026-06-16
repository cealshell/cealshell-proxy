// Proxy cache row: one canonical entry per (provider, owner, repo).
export interface Package {
  id: string;
  creator_id?: string | null;
  name: string;
  slug: string;
  description: string;
  github_url: string;
  provider: string;
  source_owner?: string | null;
  source_repo?: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface PackageVersion {
  id: string;
  package_id: string;
  version: string;
  release_notes?: string;
  rbxm_url: string;
  rbxm_file_path?: string;
  github_release_id?: string;
  published_at: Date;
  created_at: Date;
}

export interface APIResponse<T> {
  data?: T;
  error?: string;
  message?: string;
}
