import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CallbackRecord } from '../types/events.js';

export interface CallbackStoreOptions {
  hmacSecret?: string;
  filePath?: string;
}

export interface SaveCallbackInput {
  callerAlias: string;
  lostSummary: string;
  claimCode: string;
}

/**
 * Privacy-preserving callback memory keyed exclusively by HMAC-SHA256(phone).
 * Raw caller phone numbers are NEVER persisted to memory records or disk.
 */
export class CallbackStore {
  private readonly hmacSecret: string;
  private readonly filePath?: string;
  private readonly records = new Map<string, CallbackRecord>();

  constructor(options: CallbackStoreOptions = {}) {
    this.hmacSecret =
      options.hmacSecret && options.hmacSecret.trim().length > 0
        ? options.hmacSecret.trim()
        : crypto.randomBytes(32).toString('hex');
    this.filePath =
      options.filePath && options.filePath.trim().length > 0
        ? options.filePath.trim()
        : undefined;

    if (this.filePath) {
      this.loadFromDisk();
    }
  }

  public normalizePhone(rawPhone: string): string {
    const trimmed = rawPhone.trim();
    if (!trimmed) return '';
    const leadingPlus = trimmed.startsWith('+') ? '+' : '';
    const digits = trimmed.replace(/\D/g, '');
    return digits ? `${leadingPlus}${digits}` : trimmed.toLowerCase();
  }

  public hashPhone(rawPhone: string): string {
    const normalized = this.normalizePhone(rawPhone);
    return crypto
      .createHmac('sha256', this.hmacSecret)
      .update(normalized)
      .digest('hex');
  }

  public lookup(rawPhone?: string): CallbackRecord | undefined {
    if (!rawPhone || !rawPhone.trim()) return undefined;
    const phoneHash = this.hashPhone(rawPhone);
    const existing = this.records.get(phoneHash);
    return existing ? { ...existing } : undefined;
  }

  public save(rawPhone: string | undefined, input: SaveCallbackInput): CallbackRecord | undefined {
    if (!rawPhone || !rawPhone.trim()) return undefined;
    const phoneHash = this.hashPhone(rawPhone);
    const existing = this.records.get(phoneHash);
    const record: CallbackRecord = {
      phoneHash,
      callerAlias: input.callerAlias || existing?.callerAlias || 'Night Caller',
      lostSummary: input.lostSummary || existing?.lostSummary || 'something unnamed',
      claimCode: input.claimCode,
      visitCount: (existing?.visitCount ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    this.records.set(phoneHash, record);
    this.persistToDisk();
    return { ...record };
  }

  public size(): number {
    return this.records.size;
  }

  public clear(): void {
    this.records.clear();
    this.persistToDisk();
  }

  public listAllHashed(): CallbackRecord[] {
    return Array.from(this.records.values()).map((r) => ({ ...r }));
  }

  private loadFromDisk(): void {
    if (!this.filePath) return;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const content = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(content) as CallbackRecord[];
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.phoneHash === 'string' && typeof item.claimCode === 'string') {
            this.records.set(item.phoneHash, item);
          }
        }
      }
    } catch {
      // Non-fatal: fall back to clean in-memory store
    }
  }

  private persistToDisk(): void {
    if (!this.filePath) return;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify(this.listAllHashed(), null, 2);
      fs.writeFileSync(this.filePath, payload, 'utf-8');
    } catch {
      // Non-fatal in read-only environments
    }
  }
}
