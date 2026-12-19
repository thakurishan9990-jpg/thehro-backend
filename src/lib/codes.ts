import { randomInt } from 'node:crypto';

// No 0/O, 1/I/L — easy to read out over the phone or type from a printed card.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export function randomCode(length: number): string {
  let s = '';
  for (let i = 0; i < length; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

/** Normalise what a guest types: uppercase, strip spaces/dashes. */
export const normaliseCode = (s: string) => s.toUpperCase().replace(/[\s-]/g, '');

/** e.g. "deodar-view" → "DEOD" */
export function hotelPrefix(slug: string) {
  const letters = slug.toUpperCase().replace(/[^A-Z]/g, '');
  return (letters + 'XXXX').slice(0, 4);
}
