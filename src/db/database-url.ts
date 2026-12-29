/**
 * The address of a database, from the setting called `name`.
 *
 * Netlify's deploy contexts keep the databases apart: the same name holds the live
 * address for Production and the test project's for previews and branch deploys.
 * Set each context's own value there, never one value for all of them.
 */
export function databaseUrl(name: string): string {
  const url = process.env[name];
  if (!url) throw new Error(`${name} is not set for this deploy. Add it in Netlify, or in .env.local for local work.`);
  return url;
}
