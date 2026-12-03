import { resolve } from 'node:path';
import { readOptionalOwner } from '../identity/owner.ts';
import { imageFailure, prepareImageDelivery } from './response.ts';
import { parseImageRequest } from './links.ts';
import { getServerRuntime } from '../startup/server-start.ts';
import { createRuntimeLogger } from '../runtime/logger.ts';
import { createSecretCrypto } from '../runtime/crypto.ts';

async function handle(request: Request, id: string) {
  try {
    const query = new URL(request.url).searchParams;
    const { selectedVersion, download } = parseImageRequest(id, query);
    if (
      !selectedVersion ||
      download ||
      [...query.keys()].some((key) => key !== 'type' && key !== 'v')
    )
      return imageFailure(request, 'INVALID_IMAGE_REQUEST');
    const server = getServerRuntime();
    return await prepareImageDelivery(request, id, {
      access: 'trash-preview',
      db: server.connection.db,
      storageRoot: resolve(server.config.dataDir, 'storage'),
      secretCrypto: createSecretCrypto(server.config.encryptionKey),
      readOwner: async () => !!(await readOptionalOwner(request)),
      logger: createRuntimeLogger(
        'delivery.trash-preview',
        server.config.logLevel,
      ),
    });
  } catch (err) {
    if (
      err instanceof Error &&
      'code' in err &&
      err.code === 'INVALID_IMAGE_REQUEST'
    )
      return imageFailure(request, 'INVALID_IMAGE_REQUEST');
    createRuntimeLogger('delivery.trash-preview', 'error').error(
      { err },
      'Trash preview failed',
    );
    return imageFailure(request, 'DELIVERY_FAILED');
  }
}

export { handle as GET, handle as HEAD };
