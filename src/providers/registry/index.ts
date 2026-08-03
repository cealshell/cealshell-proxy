/**
 * Registry provider registry.
 *
 * Mirrors `providers/source/index.ts`: register providers here and the proxy
 * mounts a route per id. There is no default — unlike source providers, a
 * registry has to be named explicitly (`/wally/sleitnick:component`), because a
 * bare `owner:repo` reference means "a GitHub repo" throughout Cealshell.
 */
import { RegistryProvider } from './types.js';
import { wallyRegistry } from './wally.js';
import { pesdeRegistry } from './pesde.js';

export * from './types.js';

const providers = new Map<string, RegistryProvider>();

export function registerRegistryProvider(provider: RegistryProvider): void {
  providers.set(provider.id, provider);
}

registerRegistryProvider(wallyRegistry);
registerRegistryProvider(pesdeRegistry);

export function getRegistryProvider(id?: string): RegistryProvider | undefined {
  return id ? providers.get(id.toLowerCase()) : undefined;
}

export function listRegistryProviders(): RegistryProvider[] {
  return [...providers.values()];
}
