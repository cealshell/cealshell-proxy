/**
 * Source provider registry.
 *
 * Register providers here; the proxy looks them up by id. `DEFAULT_SOURCE`
 * is used when a request carries no explicit provider prefix (e.g. a bare
 * `janisfox:marble` resolves through GitHub).
 */
import { SourceProvider } from './types.js';
import { githubSource } from './github.js';
import { codebergSource } from './codeberg.js';

export * from './types.js';

const providers = new Map<string, SourceProvider>();

export function registerSourceProvider(provider: SourceProvider): void {
  providers.set(provider.id, provider);
}

registerSourceProvider(githubSource);
registerSourceProvider(codebergSource);

export const DEFAULT_SOURCE = 'github';

export function getSourceProvider(id?: string): SourceProvider | undefined {
  return providers.get((id || DEFAULT_SOURCE).toLowerCase());
}

export function listSourceProviders(): SourceProvider[] {
  return [...providers.values()];
}
