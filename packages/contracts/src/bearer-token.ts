const BEARER_PREFIX = 'Bearer ';
const textEncoder = new TextEncoder();

/**
 * Verify a static Bearer token from an Authorization header in constant time.
 *
 * Rejects missing, empty, or whitespace-only expected tokens, requires an exact
 * `Bearer <token>` header format, hashes both values with SHA-256 via Web Crypto
 * to fixed 32-byte digests, and compares all bytes with a bitwise XOR accumulator.
 */
export async function verifyBearerToken(
  authorizationHeader: string | null | undefined,
  expectedToken: string | undefined,
): Promise<boolean> {
  if (expectedToken === undefined || expectedToken.trim().length === 0) {
    return false;
  }
  if (typeof authorizationHeader !== 'string' || !authorizationHeader.startsWith(BEARER_PREFIX)) {
    return false;
  }

  const presentedToken = authorizationHeader.slice(BEARER_PREFIX.length);
  const [presentedDigest, expectedDigest] = await Promise.all([
    globalThis.crypto.subtle.digest('SHA-256', textEncoder.encode(presentedToken)),
    globalThis.crypto.subtle.digest('SHA-256', textEncoder.encode(expectedToken)),
  ]);

  const presentedBytes = new Uint8Array(presentedDigest);
  const expectedBytes = new Uint8Array(expectedDigest);
  if (presentedBytes.byteLength !== expectedBytes.byteLength) {
    return false;
  }

  let diff = 0;
  for (let index = 0; index < expectedBytes.byteLength; index += 1) {
    diff |= presentedBytes[index] ^ expectedBytes[index];
  }
  return diff === 0;
}
