import { z } from 'zod';

export const Slug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and dashes')
  .min(3)
  .max(60);

export const PhoneE164 = z
  .string()
  .trim()
  .transform((s) => s.replace(/[\s()-]/g, ''))
  .pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, 'Use international format, e.g. +919876543210'));

export const TimeHHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24h HH:MM');

// UPI IDs look like name@bank
export const UpiVpa = z.string().trim().regex(/^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/, 'Not a valid UPI ID');

export const Uuid = z.string().uuid();

/** Optional text field where "" from a form means "clear it". */
export const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => (s === '' ? null : s))
    .nullable()
    .optional();

export const Paise = z.number().int().min(0).max(100_000_000); // up to ₹10 lakh per night
