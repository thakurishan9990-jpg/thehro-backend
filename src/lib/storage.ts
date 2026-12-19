import type { Config } from '../config.js';
import { ApiError } from './errors.js';

export interface Storage {
  /** Signed URL the admin UI uploads the file to directly (bytes never pass through our API). */
  createUploadUrl(key: string): Promise<{ uploadUrl: string; method: 'PUT' }>;
  publicUrl(key: string): string;
  remove(keys: string[]): Promise<void>;
}

/** Supabase Storage over its REST API, using the service-role key from env. Bucket must be public-read. */
export class SupabaseStorage implements Storage {
  constructor(
    private baseUrl: string,
    private serviceKey: string,
    private bucket: string,
  ) {}

  private headers() {
    return { authorization: `Bearer ${this.serviceKey}`, apikey: this.serviceKey, 'content-type': 'application/json' };
  }

  async createUploadUrl(key: string) {
    const res = await fetch(`${this.baseUrl}/storage/v1/object/upload/sign/${this.bucket}/${encodeKey(key)}`, {
      method: 'POST',
      headers: this.headers(),
      body: '{}',
    });
    if (!res.ok) throw new Error(`storage sign failed: ${res.status} ${await res.text()}`);
    const { url } = (await res.json()) as { url: string };
    return { uploadUrl: `${this.baseUrl}/storage/v1${url}`, method: 'PUT' as const };
  }

  publicUrl(key: string) {
    return `${this.baseUrl}/storage/v1/object/public/${this.bucket}/${encodeKey(key)}`;
  }

  async remove(keys: string[]) {
    if (!keys.length) return;
    const res = await fetch(`${this.baseUrl}/storage/v1/object/${this.bucket}`, {
      method: 'DELETE',
      headers: this.headers(),
      body: JSON.stringify({ prefixes: keys }),
    });
    if (!res.ok) throw new Error(`storage delete failed: ${res.status}`);
  }
}

/** Used until Supabase keys are configured: reads work, uploads answer 503. */
export class UnconfiguredStorage implements Storage {
  async createUploadUrl(): Promise<never> {
    throw new ApiError(503, 'storage_not_configured', 'Photo uploads are not set up yet (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)');
  }
  publicUrl(key: string) {
    return `/media/${encodeKey(key)}`;
  }
  async remove() {}
}

export function createStorage(config: Config): Storage {
  if (config.SUPABASE_URL && config.SUPABASE_SERVICE_ROLE_KEY) {
    return new SupabaseStorage(config.SUPABASE_URL.replace(/\/$/, ''), config.SUPABASE_SERVICE_ROLE_KEY, config.SUPABASE_STORAGE_BUCKET);
  }
  return new UnconfiguredStorage();
}

const encodeKey = (key: string) => key.split('/').map(encodeURIComponent).join('/');
