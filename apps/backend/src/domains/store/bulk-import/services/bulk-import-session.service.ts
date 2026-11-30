import { randomUUID } from 'crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import {
  BULK_IMPORT_SESSION_TTL_SECONDS,
  BulkImportApplyResult,
  BulkImportSessionRecord,
} from '../bulk-import.types';

/**
 * Apply-lock lifetime. `BulkImportService.apply` renews it while a page runs,
 * so a crashed process frees the session within this window.
 */
export const BULK_IMPORT_APPLY_LOCK_TTL_MS = 120_000;

const COMPARE_AND_DELETE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const COMPARE_AND_PEXPIRE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

/**
 * Multi-tenant ephemeral session store for Vex bulk imports (F1).
 *
 * Every session is keyed by `(store_id, user_id, session_id)` in Redis with a
 * 1-hour TTL. Foreign stores or users get 404 (never leaking existence).
 * Applies are serialized per session by a token lock (`SET ... NX PX` plus
 * compare-and-delete), so two pages of one session never write at once.
 */
@Injectable()
export class BulkImportSessionService {
  private readonly logger = new Logger(BulkImportSessionService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  private sessionKey(
    storeId: number,
    userId: number,
    sessionId: string,
  ): string {
    return `vex:bulk-import:session:${storeId}:${userId}:${sessionId}`;
  }

  private idempotencyResultKey(
    storeId: number,
    sessionId: string,
    idempotencyKey: string,
  ): string {
    return `vex:bulk-import:idem-res:${storeId}:${sessionId}:${idempotencyKey}`;
  }

  private applyLockKey(storeId: number, sessionId: string): string {
    return `vex:bulk-import:idem-lock:${storeId}:${sessionId}`;
  }

  private requireActor(): {
    storeId: number;
    userId: number;
    organizationId: number | null;
  } {
    const storeId = RequestContextService.getStoreId();
    const userId = RequestContextService.getUserId();
    const organizationId = RequestContextService.getOrganizationId() ?? null;
    if (!storeId || !userId) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_CONTEXT_001,
        'Contexto de tienda y usuario requerido para sesiones de carga masiva.',
      );
    }
    return { storeId, userId, organizationId };
  }

  async save(session: BulkImportSessionRecord): Promise<void> {
    const key = this.sessionKey(
      session.store_id,
      session.user_id,
      session.session_id,
    );
    await this.redis.set(
      key,
      JSON.stringify(session),
      'EX',
      BULK_IMPORT_SESSION_TTL_SECONDS,
    );
  }

  async getOrThrow(sessionId: string): Promise<BulkImportSessionRecord> {
    const { storeId, userId } = this.requireActor();
    const raw = await this.redis.get(this.sessionKey(storeId, userId, sessionId));
    if (!raw) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'La sesión de carga masiva expiró o no pertenece a esta tienda y usuario. Vuelve a validar el archivo.',
      );
    }
    try {
      const parsed = JSON.parse(raw) as BulkImportSessionRecord;
      if (parsed.store_id !== storeId || parsed.user_id !== userId) {
        throw new VendixHttpException(
          ErrorCodes.SYS_NOT_FOUND_001,
          'Sesión de carga masiva no encontrada.',
        );
      }
      return parsed;
    } catch (err) {
      if (err instanceof VendixHttpException) throw err;
      this.logger.warn(`Corrupted bulk-import session ${sessionId}`);
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'La sesión de carga masiva está corrupta o expiró. Vuelve a validar el archivo.',
      );
    }
  }

  async getCachedIdempotencyResult(
    storeId: number,
    sessionId: string,
    idempotencyKey: string,
  ): Promise<BulkImportApplyResult | null> {
    const raw = await this.redis.get(
      this.idempotencyResultKey(storeId, sessionId, idempotencyKey),
    );
    if (!raw) return null;
    try {
      return JSON.parse(raw) as BulkImportApplyResult;
    } catch {
      return null;
    }
  }

  /** Returns the lock token, or `null` when another apply holds the session. */
  async acquireApplyLock(
    storeId: number,
    sessionId: string,
  ): Promise<string | null> {
    const token = randomUUID();
    const res = await this.redis.set(
      this.applyLockKey(storeId, sessionId),
      token,
      'PX',
      BULK_IMPORT_APPLY_LOCK_TTL_MS,
      'NX',
    );
    return res === 'OK' ? token : null;
  }

  /** Extends the lock only while `token` still owns it. */
  async renewApplyLock(
    storeId: number,
    sessionId: string,
    token: string,
  ): Promise<boolean> {
    const res = await this.redis.eval(
      COMPARE_AND_PEXPIRE,
      1,
      this.applyLockKey(storeId, sessionId),
      token,
      String(BULK_IMPORT_APPLY_LOCK_TTL_MS),
    );
    return res === 1;
  }

  /** Deletes the lock only while `token` still owns it. */
  async releaseApplyLock(
    storeId: number,
    sessionId: string,
    token: string,
  ): Promise<void> {
    await this.redis.eval(
      COMPARE_AND_DELETE,
      1,
      this.applyLockKey(storeId, sessionId),
      token,
    );
  }

  async saveIdempotencyResult(
    storeId: number,
    sessionId: string,
    idempotencyKey: string,
    result: BulkImportApplyResult,
  ): Promise<void> {
    await this.redis.set(
      this.idempotencyResultKey(storeId, sessionId, idempotencyKey),
      JSON.stringify(result),
      'EX',
      BULK_IMPORT_SESSION_TTL_SECONDS,
    );
  }
}
