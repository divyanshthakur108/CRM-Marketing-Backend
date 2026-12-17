import { env } from '../../config/env.js';
import { INSECURE_DEFAULTS } from '../../config/secretGuard.js';
import { AppError } from '../../utils/AppError.js';

/** Real Facebook is refused while the key that locks saved tokens is still the public default */
export function assertSafeToStoreRealTokens(): void {
  if (env.META_ADAPTER === 'meta' && env.ENCRYPTION_KEY === INSECURE_DEFAULTS.ENCRYPTION_KEY) {
    throw new AppError(
      422,
      'ENCRYPTION_KEY_INSECURE',
      'Real Facebook publishing is blocked: ENCRYPTION_KEY is still the public default. Rotate it first (docs/ENCRYPTION_KEY_ROTATION.md).'
    );
  }
}
