/**
 * RBXM parsing — shared by the GitHub proxy.
 *
 * Fetches a release's `.rbxm`/`.rbxmx` asset and converts it into the Lua-friendly
 * instance tree the Cealshell plugin consumes. Lives in services/* (not a
 * route) so the proxy can use it without importing from routes/*.
 */
import axios from 'axios';
import rbxReader from 'rbx-reader';

// Convert parsed rbxm data to a Lua-friendly, JSON-safe format. Reference
// properties (which cause circular structures) are stripped.
function convertToLuaFormat(instances: any[]): any[] {
  if (!instances) return [];

  return instances.map(instance => {
    const luaInstance: any = {
      ClassName: instance.ClassName,
      Name: instance.Name,
      Properties: {}
    };

    if (instance.Properties) {
      for (const [key, prop] of Object.entries(instance.Properties)) {
        // Skip reference properties that cause circular references
        if (key === 'Parent' || key === 'parent') {
          continue;
        }

        try {
          if (prop === null || prop === undefined) {
            luaInstance.Properties[key] = prop;
          } else if (typeof prop === 'object' && 'value' in prop && 'type' in prop) {
            // Property has type/value structure - handle carefully
            const value = (prop as any).value;
            // Skip object/instance references
            if (typeof value === 'object' && value !== null && !(value instanceof Array)) {
              luaInstance.Properties[key] = {
                type: (prop as any).type,
                value: null // Replace object references with null
              };
            } else {
              luaInstance.Properties[key] = {
                type: (prop as any).type,
                value: value
              };
            }
          } else if (typeof prop !== 'object' || prop === null) {
            // Primitives - safe to include
            luaInstance.Properties[key] = prop;
          } else if (Array.isArray(prop)) {
            // Arrays - convert to safe format
            luaInstance.Properties[key] = prop.map((item: any) =>
              typeof item === 'object' && item !== null ? String(item) : item
            );
          }
          // Skip other object types (they likely contain circular refs)
        } catch (e) {
          // Skip properties that cause errors
          console.warn(`Skipped property ${key} due to error`);
        }
      }
    }

    // Convert children recursively
    if (instance.Children && Array.isArray(instance.Children)) {
      luaInstance.Children = convertToLuaFormat(instance.Children);
    } else {
      luaInstance.Children = [];
    }

    return luaInstance;
  });
}

// Parse an rbxm file at `rbxmUrl` into the instance format. `token` is an
// optional GitHub token for fetching assets from private repositories.
export async function parseRbxmToInstances(rbxmUrl: string, token?: string): Promise<any[] | null> {
  try {
    const response = await axios.get(rbxmUrl, {
      responseType: 'arraybuffer',
      headers: token ? { Authorization: `Bearer ${token}`, Accept: 'application/octet-stream' } : undefined
    });
    const buffer = response.data;

    console.log(`[Parse] Fetched rbxm file, size: ${buffer.length} bytes`);

    const parsed = rbxReader.parseBuffer(buffer);
    // For binary `.rbxm` the reader's `result` holds only the roots, but for XML
    // `.rbxmx` it holds every instance flat — taking it as-is would install each
    // descendant a second time at the top level. Keep the parentless ones; the
    // rest come along under `Children`.
    const all = parsed.result || parsed.instances || [];
    const result = Array.isArray(all) ? all.filter((i: any) => !i?.Parent) : all;

    console.log(`[Parse] Parsed result type: ${typeof result}, isArray: ${Array.isArray(result)}, length: ${Array.isArray(result) ? result.length : 'N/A'}`);

    const converted = convertToLuaFormat(result);
    console.log(`[Parse] Converted to ${converted.length} instances`);

    return converted;
  } catch (error) {
    console.error('Error parsing rbxm:', error instanceof Error ? error.message : String(error));
    return null;
  }
}
