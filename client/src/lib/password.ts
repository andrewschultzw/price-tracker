// The server's minimum (server/src/routes/admin.ts); registration uses the same one.
export const PASSWORD_MIN = 8;

// No look-alikes (0/O, 1/l/I), so a password read out or typed by hand survives.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const GENERATED_LENGTH = 16;

/** A random temporary password from the browser's CSPRNG, without modulo bias. */
export function generatePassword(length = GENERATED_LENGTH): string {
  const limit = 256 - (256 % ALPHABET.length);
  let out = '';
  while (out.length < length) {
    const bytes = crypto.getRandomValues(new Uint8Array(length));
    for (const b of bytes) {
      if (b < limit && out.length < length) out += ALPHABET[b % ALPHABET.length];
    }
  }
  return out;
}
