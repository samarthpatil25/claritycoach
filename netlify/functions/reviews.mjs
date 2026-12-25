import { getStore } from '@netlify/blobs';
import { handle } from '../lib/reviews-core.mjs';

export default async (req) => {
  try {
    return await handle(req, getStore({ name: 'moreway-reviews', consistency: 'strong' }));
  } catch (e) {
    console.error(e);
    return new Response(JSON.stringify({ ok: false, error: 'Something went wrong. Please try again.' }), {
      status: 500, headers: { 'content-type': 'application/json' }
    });
  }
};

export const config = { path: '/api/reviews/*' };
