/**
 * The secret the website, the items API and the web archive share (`IA_FOSS_INTERNAL_TOKEN`):
 * the web archive takes files and changes what it shows only from a caller that sends it.
 * Unset: nothing is sent, for a development copy nobody else reaches.
 */
export function webEngineHeaders(env = process.env): Record<string, string> {
  const token = env.IA_FOSS_INTERNAL_TOKEN?.trim();
  return token ? { 'x-ia-internal-token': token } : {};
}
