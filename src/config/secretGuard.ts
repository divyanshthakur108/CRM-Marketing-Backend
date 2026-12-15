import { randomBytes } from 'crypto';

/**
 * Development fallbacks for secrets. They are public (they sit in the source), so they must never
 * protect a real deployment: in production the server refuses to start while any of them is in use.
 */
export const INSECURE_DEFAULTS = {
  JWT_SECRET: 'realcrm_enterprise_jwt_access_secret_key_2026_xyz',
  JWT_REFRESH_SECRET: 'realcrm_enterprise_jwt_refresh_secret_key_2026_abc',
  ENCRYPTION_KEY: 'realcrm_secure_token_encryption_key_32_bytes_len_2026',
  ADMIN_PASSWORD: 'AdminPassword123!',
} as const;

const MIN_SECRET_LENGTH = 32;

/**
 * What to use when a login secret is not set. Development gets a random value that exists only in
 * memory (sessions end when the server restarts, and nothing public can sign a login). Every other
 * mode gets the public default, so production still refuses to start and tests stay predictable.
 */
export function loginSecretFallback(name: 'JWT_SECRET' | 'JWT_REFRESH_SECRET', nodeEnv: string | undefined): { value: string; random: boolean } {
  if ((nodeEnv ?? 'development') === 'development') {
    return { value: randomBytes(48).toString('hex'), random: true };
  }
  return { value: INSECURE_DEFAULTS[name], random: false };
}

/** Names (never values) of secrets that are still a public default, or too short to be safe */
export function findInsecureSecrets(values: Partial<Record<keyof typeof INSECURE_DEFAULTS, string>>): string[] {
  const bad: string[] = [];
  for (const name of Object.keys(INSECURE_DEFAULTS) as Array<keyof typeof INSECURE_DEFAULTS>) {
    const value = values[name];
    if (!value || value === INSECURE_DEFAULTS[name]) {
      bad.push(`${name} (still the public default)`);
    } else if (name !== 'ADMIN_PASSWORD' && value.length < MIN_SECRET_LENGTH) {
      bad.push(`${name} (shorter than ${MIN_SECRET_LENGTH} characters)`);
    }
  }
  return bad;
}

/** Throws in production when a secret is insecure; returns the problems otherwise so development can warn */
export function assertSecretsSafe(
  nodeEnv: string,
  values: Partial<Record<keyof typeof INSECURE_DEFAULTS, string>>
): string[] {
  const problems = findInsecureSecrets(values);
  if (nodeEnv === 'production' && problems.length > 0) {
    throw new Error(
      `Refusing to start in production with insecure secrets: ${problems.join('; ')}. ` +
        'Set strong random values in the environment (for example: openssl rand -hex 48).'
    );
  }
  return problems;
}
