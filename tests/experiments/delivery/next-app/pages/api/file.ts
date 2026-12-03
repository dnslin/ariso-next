import type { NextApiRequest, NextApiResponse } from 'next';
import { sendMediaResponse } from '../../../../../../src/server/http/node-response.ts';
import { cases, getAuth } from '../../context.ts';
import { deliver } from '../../../fixture.ts';

export const config = { api: { bodyParser: false, responseLimit: false } };

export default async function handler(
  incoming: NextApiRequest,
  outgoing: NextApiResponse,
) {
  await sendMediaResponse(incoming, outgoing, (request) => {
    const url = new URL(request.url);
    const probe =
      url.pathname === '/file' && cases.get(url.searchParams.get('id')!);
    if (!probe) return new Response(null, { status: 404 });
    return deliver(
      request,
      probe,
      process.env.DELIVERY_ROOT!,
      async () =>
        !!(await getAuth().api.getSession({
          headers: request.headers,
          query: { disableRefresh: true },
        })),
    );
  });
}
