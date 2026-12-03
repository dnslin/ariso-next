import { resolve } from 'node:path';
import { createSecretCrypto } from '../runtime/crypto.ts';
import { createRuntimeLogger } from '../runtime/logger.ts';
import { getServerRuntime } from '../startup/server-start.ts';
import { readOptionalOwner } from '../identity/owner.ts';
import {
  imageShareFailure,
  prepareImageShareDelivery,
} from './image-delivery.ts';

async function handle(request: Request, token: string) {
  try {
    const server = getServerRuntime();
    const limited = server.accessProtection.check(
      request,
      !!(await readOptionalOwner(request)),
    );
    if (limited) return limited;
    return await prepareImageShareDelivery(request, token, {
      db: server.connection.db,
      storageRoot: resolve(server.config.dataDir, 'storage'),
      temporaryRoot: resolve(server.config.dataDir, 'tmp'),
      secretCrypto: createSecretCrypto(server.config.encryptionKey),
      logger: createRuntimeLogger(
        'sharing.image.delivery',
        server.config.logLevel,
      ),
    });
  } catch (error) {
    createRuntimeLogger('sharing.image.delivery', 'error').error(
      { err: error },
      'Shared image route failed',
    );
    return imageShareFailure(request, error);
  }
}
export { handle as GET, handle as HEAD };
