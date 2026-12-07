/**
 * auth-secret.ts — Validación de entropía mínima para AUTH_SECRET / NEXTAUTH_SECRET
 * SIGPDA-EMS · Seguridad S1 (A11)
 */

export const MIN_PROD_AUTH_SECRET_BYTES = 32;

const WEAK_AUTH_SECRETS = new Set([
  'secret',
  'changeme',
  'change-me',
  'default',
  'development',
  'test-secret',
  'your-secret-key',
  'nextauth-secret',
]);

export function validateAuthSecret(
  secret: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV
): string {
  const trimmed = secret?.trim() ?? '';
  if (!trimmed) {
    throw new Error('AUTH_SECRET or NEXTAUTH_SECRET environment variable is required');
  }

  if (nodeEnv === 'production') {
    const byteLength = Buffer.byteLength(trimmed, 'utf8');
    if (byteLength < MIN_PROD_AUTH_SECRET_BYTES || WEAK_AUTH_SECRETS.has(trimmed.toLowerCase())) {
      throw new Error(
        `AUTH_SECRET/NEXTAUTH_SECRET in production must be a strong secret of at least ${MIN_PROD_AUTH_SECRET_BYTES} bytes`
      );
    }
  }

  return trimmed;
}
