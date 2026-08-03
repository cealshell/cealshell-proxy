/**
 * Small helpers shared by the proxy/registry core.
 *
 * (In the full cealshell backend this module also holds auth/validation
 * helpers; the open-source proxy only needs slug + version normalisation.)
 */

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 100);
}

export function normalizeVersion(version: string): string {
  // Normalize semantic versioning (strip a leading "v", as in "v1.2.0"). Only
  // when a digit follows, so a non-semver tag like "very-cool-update" keeps its
  // first letter instead of resolving to "ery-cool-update".
  return version.replace(/^v(?=\d)/, '').trim();
}
