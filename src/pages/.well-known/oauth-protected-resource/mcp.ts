import type { APIRoute } from 'astro';
import { fail, json } from '../../../lib/admin/http';
import { siteFor } from '../../../lib/admin/site';
import { protectedResourceMetadata } from '../../../lib/oauth/config';

export const GET: APIRoute = ({ url }) => {
  const site = siteFor(url);
  return site ? json(protectedResourceMetadata(site)) : fail(404, 'not_found');
};
