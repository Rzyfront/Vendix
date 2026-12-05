import { createHash } from 'crypto';
import { Injectable } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import type { ApiKeyEnvironment } from '../../store/integrations/api-keys/api-key.constants';

export const IDEMPOTENCY_KEY_MAX = 80;

/** A pending row older than this is a crashed request: it can be taken over. */
export const IDEMPOTENCY_PENDING_TTL_MS = 5 * 60_000;

export type ApiV1Resource =
  | 'invoices'
  | 'credit-notes'
  | 'debit-notes'
  | 'payroll-documents'
  | 'support-documents'
  | 'support-adjustment-notes';

export interface IdempotencyScope {
  store_id: number;
  environment: ApiKeyEnvironment;
  resource: ApiV1Resource;
  key: string;
  api_key_id: number;
}

/** `Idempotency-Key` header: required on creation, 1..80 characters. */
export function requireV1IdempotencyKey(
  raw: string | string[] | undefined,
): string {
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!value || value.length > IDEMPOTENCY_KEY_MAX) {
    throw new VendixHttpException(ErrorCodes.API_V1_IDEMPOTENCY_KEY_REQUIRED);
  }
  return value;
}

/** Key order never changes the hash: `{a,b}` and `{b,a}` are the same body. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`,
      );
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function requestHash(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID (v4 layout) made of the first bytes of a SHA-256 hex digest. */
function uuidOf(h: string): string {
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Maps the `Idempotency-Key` to the invoice's existing `client_request_id`
 * (UUID): a UUID key is used as is; any other key becomes a deterministic
 * UUID (v4 layout) of `store + environment + key`.
 */
export function clientRequestIdFor(scope: {
  store_id: number;
  environment: ApiKeyEnvironment;
  key: string;
}): string {
  if (UUID_RE.test(scope.key)) return scope.key.toLowerCase();
  return uuidOf(
    createHash('sha256')
      .update(`api-v1:${scope.store_id}:${scope.environment}:${scope.key}`)
      .digest('hex'),
  );
}

/**
 * `client_request_id` a `/v1` note or support document carries (second
 * idempotency barrier): always derived, never the raw key, and with the
 * resource in it, so it never equals the id of an invoice nor of another
 * kind of document.
 */
export function noteRequestIdFor(scope: {
  store_id: number;
  environment: ApiKeyEnvironment;
  resource: ApiV1Resource;
  key: string;
}): string {
  return uuidOf(
    createHash('sha256')
      .update(`api-v1-note:${scope.store_id}:${scope.environment}:${scope.resource}:${scope.key}`)
      .digest('hex'),
  );
}

export type IdempotencyStart =
  | { kind: 'new'; row_id: number }
  | { kind: 'replay'; document_id: number };

/**
 * Idempotency of `/v1` creations. One row per (store, key environment,
 * resource, key) with the hash of the body:
 *  - first request: row `pending`, the caller creates, then `complete`;
 *  - same key + same body after completion: the same document (`replay`);
 *  - same key + another body: 409 `API_V1_IDEMPOTENCY_CONFLICT`;
 *  - same key while the first is in flight: 409 `API_V1_IDEMPOTENCY_IN_PROGRESS`;
 *  - creation failed before any document existed: `release` deletes the row,
 *    so the client can retry with the same key.
 */
@Injectable()
export class ApiV1IdempotencyService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  private where(scope: IdempotencyScope) {
    return {
      store_id: scope.store_id,
      environment: scope.environment,
      resource: scope.resource,
      idempotency_key: scope.key,
    };
  }

  async begin(
    scope: IdempotencyScope,
    hash: string,
    now = new Date(),
  ): Promise<IdempotencyStart> {
    const table = this.prisma.api_v1_idempotency_keys;
    try {
      const row = await table.create({
        data: {
          ...this.where(scope),
          request_hash: hash,
          status: 'pending',
          api_key_id: scope.api_key_id,
        },
        select: { id: true },
      });
      return { kind: 'new', row_id: row.id };
    } catch (err) {
      if ((err as { code?: string })?.code !== 'P2002') throw err;
    }

    const existing = await table.findFirst({ where: this.where(scope) });
    if (!existing) {
      // Released between our insert and this read: the client may retry.
      throw new VendixHttpException(ErrorCodes.API_V1_IDEMPOTENCY_IN_PROGRESS);
    }
    if (existing.request_hash !== hash) {
      throw new VendixHttpException(ErrorCodes.API_V1_IDEMPOTENCY_CONFLICT);
    }
    if (existing.status === 'completed' && existing.document_id) {
      return { kind: 'replay', document_id: existing.document_id };
    }
    const updatedAt = new Date(existing.updated_at ?? existing.created_at);
    if (now.getTime() - updatedAt.getTime() > IDEMPOTENCY_PENDING_TTL_MS) {
      // Crashed first request: take it over (conditional, so only one wins).
      const taken = await table.updateMany({
        where: { id: existing.id, status: 'pending', updated_at: existing.updated_at },
        data: { updated_at: now, api_key_id: scope.api_key_id },
      });
      if (taken.count === 1) return { kind: 'new', row_id: existing.id };
    }
    throw new VendixHttpException(ErrorCodes.API_V1_IDEMPOTENCY_IN_PROGRESS);
  }

  async complete(row_id: number, document_id: number): Promise<void> {
    await this.prisma.api_v1_idempotency_keys.update({
      where: { id: row_id },
      data: { status: 'completed', document_id },
    });
  }

  /** Only a still-pending row (no document) is removed. */
  async release(row_id: number): Promise<void> {
    await this.prisma.api_v1_idempotency_keys.deleteMany({
      where: { id: row_id, status: 'pending' },
    });
  }
}
