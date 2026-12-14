import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHmac } from 'crypto';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { IMPORT_MAPPING_CACHE_TTL_DAYS } from '../contracts/import-decisions';
import {
  isImportMovementKind,
  isImportTargetKey,
  type ImportFormatClass,
  type ImportTargetKey,
  type MovementKind,
} from '../contracts/imports-contract';
import { finishClassifierText, maskClassifierText } from './masker';

/**
 * C · Store mapping cache (plan §3.3 level C, §4 `import_mapping_cache`, D15).
 *
 * Per store it remembers `{ header_key → field }` plus the table decision
 * (target, movement). `header_key = HMAC-SHA256(store key, header)` where the
 * header is normalized and MASKED like the classifier payload (§3.4 rule 1)
 * and the store key is derived from a server secret and the `store_id`: the
 * same header gives a different key in another store and the key does not
 * identify the header outside it. The table never holds a header, a value or
 * a column index.
 *
 * A new file looks up each column's key: a hit is field by field, whatever
 * the column order. When a required field of the remembered target is not
 * among the hits, the lookup is a miss and the table goes on down the
 * cascade (K / U). Entries unused for 180 days are swept.
 */

/**
 * Server secret of the cache keys, its own (never another secret such as
 * `JWT_SECRET`: rotating that one would silently empty the cache of every
 * store). Without it outside development / test the cache is off: every
 * lookup misses, nothing is remembered, the cascade goes on to K / U and
 * nothing breaks; an error is logged once so the deploy sets it.
 */
export const IMPORT_MAPPING_CACHE_SECRET_ENV = 'IMPORT_MAPPING_CACHE_SECRET';
/** Dev / test-only secret. Any other environment needs the variable above. */
const DEV_SECRET = 'vendix-dev-import-mapping-cache-do-not-use-in-prod';
const DEV_ENVIRONMENTS = new Set(['development', 'test']);

/** Entries read per lookup when the exact signature is not stored. */
export const IMPORT_MAPPING_CACHE_SCAN_LIMIT = 200;
/** Rows deleted per statement by the 180-day sweep. */
export const IMPORT_MAPPING_CACHE_PURGE_CHUNK = 5_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** What `import_mapping_cache.decision` holds: never headers, values or indexes. */
export interface MappingCacheDecision {
  v: 1;
  target_key: ImportTargetKey;
  movement: MovementKind | null;
  format_class: ImportFormatClass;
  /** `header_key` → field of the target. */
  fields: Record<string, string>;
}

export interface MappingCacheLookupInput {
  store_id: number;
  /** Headers of the new table, in column order. */
  headers: readonly string[];
  format: ImportFormatClass;
  /** Required field groups of a target (OR inside a group); `null` = unknown target. */
  requiredGroupsFor(target: ImportTargetKey): readonly (readonly string[])[] | null;
}

export interface MappingCacheHit {
  entry_id: number;
  target_key: ImportTargetKey;
  movement: MovementKind | null;
  /** Column index of the NEW table → remembered field. */
  columns: Map<number, string>;
  /** `last_used_at` before this hit: «Recordado de tu importación del 4 dic». */
  remembered_at: string;
}

export interface MappingCacheRememberInput {
  store_id: number;
  organization_id: number;
  headers: readonly string[];
  format: ImportFormatClass;
  target_key: ImportTargetKey;
  movement: MovementKind | null;
  /** Column index → field (only decided columns). */
  columns: ReadonlyMap<number, string>;
}

/** The header text that is hashed: masked like K sees it, then `headerKey`. */
export function mappingCacheHeaderText(header: string): string {
  return headerKey(finishClassifierText(maskClassifierText(String(header ?? '').trim())));
}

/** Store key: HMAC(server secret, store id). Different store → different keys. */
export function mappingCacheStoreKey(secret: string, storeId: number): Buffer {
  return createHmac('sha256', secret).update(`import-mapping-cache:v1:store:${storeId}`).digest();
}

/** `header_key` of one header in one store (hex, 64 chars). */
export function mappingCacheHeaderKey(storeKey: Buffer, header: string): string {
  return createHmac('sha256', storeKey).update(mappingCacheHeaderText(header)).digest('hex');
}

/** HMAC of the SORTED set of header keys + format class (candidate lookup only). */
export function mappingCacheSignature(
  storeKey: Buffer,
  headerKeys: readonly string[],
  format: ImportFormatClass,
): string {
  const set = [...new Set(headerKeys)].sort();
  return createHmac('sha256', storeKey).update(`sig:v1:${format}:${set.join(',')}`).digest('hex');
}

function isStoreId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function parseDecision(value: unknown): MappingCacheDecision | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const d = value as Record<string, unknown>;
  if (!isImportTargetKey(d.target_key)) return null;
  const fields = d.fields;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null;
  const clean: Record<string, string> = {};
  for (const [key, field] of Object.entries(fields as Record<string, unknown>)) {
    if (/^[0-9a-f]{64}$/.test(key) && typeof field === 'string' && field) clean[key] = field;
  }
  return {
    v: 1,
    target_key: d.target_key,
    movement: isImportMovementKind(d.movement) ? d.movement : null,
    format_class: (typeof d.format_class === 'string' ? d.format_class : 'sheet') as ImportFormatClass,
    fields: clean,
  };
}

interface CacheRow {
  id: number;
  signature_hash: string;
  decision: unknown;
  last_used_at: Date;
}

@Injectable()
export class MappingCacheService {
  private readonly logger = new Logger(MappingCacheService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  private missingLogged = false;

  /**
   * Secret of the store keys. Outside development / test a missing secret
   * throws, which `lookup` / `remember` turn into a miss (never a failed run).
   */
  private secret(): string {
    const read = (name: string) =>
      (this.config?.get<string>(name) ?? process.env[name] ?? '').trim();
    const own = read(IMPORT_MAPPING_CACHE_SECRET_ENV);
    if (own) return own;
    if (DEV_ENVIRONMENTS.has(read('NODE_ENV'))) return DEV_SECRET;
    if (!this.missingLogged) {
      this.missingLogged = true;
      this.logger.error(`IMPORT_MAPPING_CACHE_SECRET_MISSING: ${IMPORT_MAPPING_CACHE_SECRET_ENV} is not set; the store mapping cache is off`);
    }
    throw new Error(`${IMPORT_MAPPING_CACHE_SECRET_ENV} is required outside development`);
  }

  /** `header_key` of each header for this store, in column order. */
  headerKeys(storeId: number, headers: readonly string[]): string[] {
    const storeKey = mappingCacheStoreKey(this.secret(), storeId);
    return headers.map((header) => mappingCacheHeaderKey(storeKey, header));
  }

  /**
   * Looks the table up in the store cache. `null` = miss (no entry, or the
   * best entry lacks a required field of its target in this file). Read
   * only: the caller calls `touch` once it actually applies the hit, so an
   * entry the cascade discards still ages toward the 180-day purge. Never
   * throws: a cache failure is a miss.
   */
  async lookup(input: MappingCacheLookupInput): Promise<MappingCacheHit | null> {
    if (!isStoreId(input.store_id) || input.headers.length === 0) return null;
    try {
      const storeKey = mappingCacheStoreKey(this.secret(), input.store_id);
      const keys = input.headers.map((h) => mappingCacheHeaderKey(storeKey, h));
      const signature = mappingCacheSignature(storeKey, keys, input.format);
      const select = { id: true, signature_hash: true, decision: true, last_used_at: true } as const;
      const exact = (await this.prisma.import_mapping_cache.findFirst({
        where: { store_id: input.store_id, signature_hash: signature },
        select,
      })) as CacheRow | null;
      const rows: CacheRow[] = exact
        ? [exact]
        : ((await this.prisma.import_mapping_cache.findMany({
            where: { store_id: input.store_id },
            orderBy: { last_used_at: 'desc' },
            take: IMPORT_MAPPING_CACHE_SCAN_LIMIT,
            select,
          })) as CacheRow[]);

      let best: { row: CacheRow; decision: MappingCacheDecision; columns: Map<number, string> } | null = null;
      for (const row of rows) {
        const decision = parseDecision(row.decision);
        if (!decision) continue;
        const columns = new Map<number, string>();
        const used = new Set<string>();
        keys.forEach((key, index) => {
          const field = decision.fields[key];
          if (field && !used.has(field)) {
            columns.set(index, field);
            used.add(field);
          }
        });
        if (columns.size === 0) continue;
        const groups = input.requiredGroupsFor(decision.target_key);
        if (!groups) continue;
        if (!groups.every((group) => group.some((field) => used.has(field)))) continue;
        if (!best || columns.size > best.columns.size) best = { row, decision, columns };
      }
      if (!best) return null;
      return {
        entry_id: best.row.id,
        target_key: best.decision.target_key,
        movement: best.decision.movement,
        columns: best.columns,
        remembered_at: new Date(best.row.last_used_at).toISOString(),
      };
    } catch (err) {
      this.logger.warn(`IMPORT_MAPPING_CACHE_LOOKUP_FAILED store=${input.store_id}: ${(err as Error)?.message}`);
      return null;
    }
  }

  /**
   * Marks an applied hit as used: `hits` and `last_used_at` move (the purge
   * reads `last_used_at`). Never throws: a failure only ages the entry.
   */
  async touch(storeId: number, entryId: number, now = new Date()): Promise<void> {
    if (!isStoreId(storeId)) return;
    try {
      await this.prisma.import_mapping_cache.updateMany({
        where: { id: entryId, store_id: storeId },
        data: { hits: { increment: 1 }, last_used_at: now },
      });
    } catch (err) {
      this.logger.warn(`IMPORT_MAPPING_CACHE_TOUCH_FAILED store=${storeId}: ${(err as Error)?.message}`);
    }
  }

  /**
   * Remembers the decision of a table in the store: one entry per signature
   * (set of header keys + format), replaced on every new decision. Never
   * throws: a cache failure only costs a future hit.
   */
  async remember(input: MappingCacheRememberInput, now = new Date()): Promise<void> {
    if (!isStoreId(input.store_id) || input.headers.length === 0) return;
    try {
      const storeKey = mappingCacheStoreKey(this.secret(), input.store_id);
      const keys = input.headers.map((h) => mappingCacheHeaderKey(storeKey, h));
      const fields: Record<string, string> = {};
      for (const [index, field] of input.columns) {
        const key = keys[index];
        if (key && field && !(key in fields)) fields[key] = field;
      }
      if (Object.keys(fields).length === 0) return;
      const signature = mappingCacheSignature(storeKey, keys, input.format);
      const decision: MappingCacheDecision = {
        v: 1,
        target_key: input.target_key,
        movement: input.movement,
        format_class: input.format,
        fields,
      };
      const data = {
        header_keys: [...new Set(keys)].sort(),
        decision: decision as unknown as Prisma.InputJsonValue,
        last_used_at: now,
      };
      const where = { store_id: input.store_id, signature_hash: signature };
      const updated = await this.prisma.import_mapping_cache.updateMany({ where, data });
      if (updated.count > 0) return;
      try {
        await this.prisma.import_mapping_cache.create({
          data: {
            ...data,
            store_id: input.store_id,
            organization_id: input.organization_id,
            signature_hash: signature,
          },
        });
      } catch (err) {
        // A concurrent analysis created it first: take its row.
        if ((err as { code?: string })?.code !== 'P2002') throw err;
        await this.prisma.import_mapping_cache.updateMany({ where, data });
      }
    } catch (err) {
      this.logger.warn(`IMPORT_MAPPING_CACHE_REMEMBER_FAILED store=${input.store_id}: ${(err as Error)?.message}`);
    }
  }

  /**
   * Platform sweep (cron, no store context): deletes entries unused for
   * `IMPORT_MAPPING_CACHE_TTL_DAYS` (180) days, by chunks. Returns how many.
   * Unscoped on purpose: the only predicate is `last_used_at` and nothing is
   * read back but ids. The cron that calls it belongs to the retention unit
   * (D15 purge job); nothing in u2-02 schedules it.
   */
  async purgeUnused(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - IMPORT_MAPPING_CACHE_TTL_DAYS * DAY_MS);
    const client = this.prisma.withoutScope();
    let deleted = 0;
    for (;;) {
      const ids = (
        await client.import_mapping_cache.findMany({
          where: { last_used_at: { lt: cutoff } },
          select: { id: true },
          take: IMPORT_MAPPING_CACHE_PURGE_CHUNK,
        })
      ).map((row) => row.id);
      if (ids.length === 0) break;
      const result = await client.import_mapping_cache.deleteMany({
        where: { id: { in: ids }, last_used_at: { lt: cutoff } },
      });
      deleted += result.count;
      if (ids.length < IMPORT_MAPPING_CACHE_PURGE_CHUNK) break;
    }
    return deleted;
  }
}
