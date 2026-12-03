import type { NextApiRequest, NextApiResponse } from 'next';
import { mediaResponse } from '../../server/delivery/node-http.ts';
import { sendMediaResponse } from '../../server/http/node-response.ts';

export const config = { api: { bodyParser: false, responseLimit: false } };

export default async function handler(
  request: NextApiRequest,
  response: NextApiResponse,
) {
  await sendMediaResponse(request, response, mediaResponse);
}
