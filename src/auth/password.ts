// WASM argon2id: runs the same on Node (local dev, scripts) and Deno (Supabase Edge Functions).
// Hashes are standard PHC strings ($argon2id$v=19$...).
import { argon2id, argon2Verify } from 'hash-wasm';
import { randomBytes } from 'node:crypto';

export const MIN_PASSWORD_LENGTH = 10;

// OWASP-recommended argon2id settings (19 MiB, 2 passes), kept modest for edge CPU limits.
const PARAMS = { parallelism: 1, iterations: 2, memorySize: 19_456, hashLength: 32 } as const;

export function hashPassword(password: string): Promise<string> {
  return argon2id({ ...PARAMS, password, salt: new Uint8Array(randomBytes(16)), outputType: 'encoded' });
}

export async function verifyPassword(passwordHash: string | null, password: string): Promise<boolean> {
  if (!passwordHash) return false;
  try {
    return await argon2Verify({ password, hash: passwordHash });
  } catch {
    return false;
  }
}
