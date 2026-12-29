import type { APIRoute } from 'astro';
import { fail, json } from '../../lib/admin/http';
import { siteFor } from '../../lib/admin/site';
import { authorizationServerMetadata } from '../../lib/oauth/config';

export const GET: APIRoute = ({ url }) => {
  const site = siteFor(url);
  return site ? json(authorizationServerMetadata(site)) : fail(404, 'not_found');
};
