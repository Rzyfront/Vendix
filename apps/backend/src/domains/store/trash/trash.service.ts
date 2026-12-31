import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import type { TrashQueryDto } from './dto/trash.dto';
import { deleteInspected, inspectTrash, readTrashCatalog } from './trash-engine';
import { TrashProductLeftoversService, type ProductLeftovers } from './trash-product-leftovers.service';
import { TRASH_DEFINITIONS, TRASH_TYPES, type TrashType } from './trash-types';

export interface TrashItem {
  type: TrashType;
  type_label: string;
  id: number;
  name: string;
  detail: string | null;
  deleted_at: Date | null;
  deleted_by: string | null;
  /** Why it cannot be deleted for good; `null` when it can. */
  blocked_reason: string | null;
}
export interface TrashPage {
  items: TrashItem[];
  total: number;
  page: number;
  limit: number;
  /** Types with something in the bin, whatever the filter. */
  types: { type: TrashType; label: string; count: number; always_kept: boolean }[];
}
export interface EmptyTrashResult {
  deleted: number;
  /** In use: they stay on purpose. */
  kept: number;
  /** An unexpected error: they can be tried again. */
  failed: number;
  /** Where to continue; `null` when the pass is over. */
  next: string | null;
}

type Row = Omit<TrashItem, 'type_label' | 'blocked_reason' | 'deleted_by'> & { deleted_by_id: number | null };
type Outcome = { done: true; leftovers: ProductLeftovers | null } | { done: false; missing: boolean; reason: string };

/** One call of "empty" stops here and hands over a cursor: nginx cuts at 60 s. */
const EMPTY_BUDGET_MS = 20_000;
const EMPTY_BATCH = 25;
const TX = { timeout: 30_000, maxWait: 10_000 } as const;
const ACCENTS = ['áéíóúüñ', 'aeiouun'] as const;
const IN_USE = 'No se puede eliminar porque otros registros lo están usando.';

@Injectable()
export class TrashService {
  private readonly logger = new Logger(TrashService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly leftovers: TrashProductLeftoversService,
  ) {}

  async list(query: TrashQueryDto): Promise<TrashPage> {
    const storeId = this.storeId();
    const counts = await this.prisma.$queryRaw<{ type: TrashType; count: number }[]>(Prisma.sql`
      SELECT type, COUNT(*)::int AS count FROM (${this.union(TRASH_TYPES, storeId, false)}) bin GROUP BY type`);
    const countOf = new Map(counts.map((row) => [row.type, row.count]));

    const source = this.union(query.type ? [query.type] : TRASH_TYPES, storeId, true);
    const where = this.matches(query.search);
    const [{ total }] = await this.prisma.$queryRaw<{ total: number }[]>(Prisma.sql`
      SELECT COUNT(*)::int AS total FROM (${source}) bin WHERE ${where}`);
    const rows = await this.prisma.$queryRaw<Row[]>(Prisma.sql`
      SELECT type, id, name, detail, deleted_at, deleted_by_id FROM (${source}) bin WHERE ${where}
      ORDER BY deleted_at DESC NULLS LAST, type, id DESC
      LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit}`);

    const [blocked, people] = await Promise.all([this.blockedOf(rows, storeId), this.peopleOf(rows, storeId)]);
    return {
      items: rows.map(({ deleted_by_id: _, ...row }) => ({
        ...row,
        type_label: TRASH_DEFINITIONS[row.type].label,
        deleted_by: people.get(`${row.type}:${row.id}`) ?? null,
        blocked_reason: blocked.get(`${row.type}:${row.id}`) ?? null,
      })),
      total,
      page: query.page,
      limit: query.limit,
      types: TRASH_TYPES.filter((type) => countOf.has(type)).map((type) => ({
        type,
        label: TRASH_DEFINITIONS[type].label,
        count: countOf.get(type)!,
        always_kept: TRASH_DEFINITIONS[type].alwaysKept ?? false,
      })),
    };
  }

  /** Deletes one item for good. */
  async deleteOne(type: TrashType, id: number): Promise<void> {
    const outcome = await this.destroy(type, id, this.storeId());
    if (outcome.done) return;
    throw outcome.missing
      ? new VendixHttpException(ErrorCodes.TRASH_ITEM_NOT_FOUND)
      : new VendixHttpException(ErrorCodes.TRASH_ITEM_IN_USE, outcome.reason);
  }

  /**
   * Deletes everything that can be deleted, each item in its own transaction:
   * one that is in use, or that fails, stays without stopping the rest.
   */
  async empty(cursor?: string): Promise<EmptyTrashResult> {
    const storeId = this.storeId();
    const deadline = Date.now() + EMPTY_BUDGET_MS;
    const catalog = await readTrashCatalog(this.prisma);
    const result: EmptyTrashResult = { deleted: 0, kept: 0, failed: 0, next: null };
    const [startType, startId] = this.parseCursor(cursor);

    for (const type of TRASH_TYPES.slice(TRASH_TYPES.indexOf(startType))) {
      let after = type === startType ? startId : 0;
      for (;;) {
        const { table, inTrash } = TRASH_DEFINITIONS[type];
        const ids = (
          await this.prisma.$queryRaw<{ id: number }[]>(Prisma.sql`
            SELECT t.id FROM ${Prisma.raw(`"${table}"`)} t
            WHERE ${inTrash(storeId)} AND t.id > ${after} ORDER BY t.id LIMIT ${EMPTY_BATCH}`)
        ).map((row) => row.id);
        if (!ids.length) break;
        // One look at the whole batch spares a transaction for each one in use.
        const blocked = await inspectTrash(this.prisma, type, storeId, ids, { catalog }).then(
          (inspection) => inspection.blocked,
          (error: unknown) => {
            // Each one is looked at again on its own.
            this.logger.error(`Trash: a batch of ${type} could not be checked: ${(error as Error)?.message}`);
            return new Map<number, string>();
          },
        );
        for (const id of ids) {
          if (blocked.has(id)) result.kept++;
          else {
            try {
              const outcome = await this.destroy(type, id, storeId);
              if (outcome.done) result.deleted++;
              else if (!outcome.missing) result.kept++;
            } catch (error) {
              result.failed++;
              this.logger.error(`Trash: ${type} #${id} was not deleted: ${(error as Error)?.message}`);
            }
          }
          after = id;
          if (Date.now() >= deadline) return { ...result, next: `${type}:${after}` };
        }
      }
    }
    return result;
  }

  private async destroy(type: TrashType, id: number, storeId: number): Promise<Outcome> {
    let outcome: Outcome;
    try {
      outcome = await this.prisma.$transaction(async (tx: Prisma.TransactionClient): Promise<Outcome> => {
        // The foreign keys are read again here: a stale list could let a new one cascade.
        const inspection = await inspectTrash(tx, type, storeId, [id], { lock: true });
        if (!inspection.present.has(id)) return { done: false, missing: true, reason: '' };
        const reason = inspection.blocked.get(id);
        if (reason) return { done: false, missing: false, reason };
        const leftovers = type === 'products' ? await this.leftovers.read(tx, id) : null;
        await deleteInspected(tx, inspection);
        // Without the name: this row adds no personal data. Earlier audit rows stay as they are.
        await tx.audit_logs.create({
          data: {
            user_id: RequestContextService.getUserId() ?? null,
            organization_id: RequestContextService.getOrganizationId() ?? null,
            store_id: storeId,
            action: 'PERMANENT_DELETE',
            resource: TRASH_DEFINITIONS[type].audit?.resource ?? type,
            resource_id: id,
            metadata: { source: 'trash', type },
          },
        });
        return { done: true, leftovers };
      }, TX);
    } catch (error) {
      if (!isForeignKeyViolation(error)) throw error;
      this.logger.warn(`Trash: ${type} #${id} is still referenced: ${(error as Error).message}`);
      return { done: false, missing: false, reason: IN_USE };
    }
    // Only after the commit: a rolled back deletion keeps its photos.
    if (outcome.done && outcome.leftovers) await this.leftovers.clean(storeId, outcome.leftovers);
    return outcome;
  }

  private union(types: readonly TrashType[], storeId: number, full: boolean): Prisma.Sql {
    return Prisma.join(
      types.map((type) => {
        const d = TRASH_DEFINITIONS[type];
        const columns = full
          ? Prisma.sql`, t.id, (${Prisma.raw(d.name)})::text AS name, (${Prisma.raw(d.detail ?? 'NULL')})::text AS detail,
              (${Prisma.raw(d.deletedAt)})::timestamp AS deleted_at, (${Prisma.raw(d.deletedBy ?? 'NULL')})::int AS deleted_by_id`
          : Prisma.empty;
        return Prisma.sql`SELECT ${type}::text AS type${columns}
          FROM ${Prisma.raw(`"${d.table}"`)} t WHERE ${d.inTrash(storeId)}`;
      }),
      ' UNION ALL ',
    );
  }

  private matches(search?: string): Prisma.Sql {
    if (!search) return Prisma.sql`TRUE`;
    const plain = search
      .toLowerCase()
      .replace(/[áéíóúüñ]/g, (letter) => ACCENTS[1][ACCENTS[0].indexOf(letter)])
      .replace(/[\\%_]/g, '\\$&');
    return Prisma.sql`TRANSLATE(LOWER(CONCAT_WS(' ', name, detail)), ${ACCENTS[0]}, ${ACCENTS[1]}) LIKE ${`%${plain}%`}`;
  }

  private async blockedOf(rows: readonly Row[], storeId: number): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (!rows.length) return result;
    const catalog = await readTrashCatalog(this.prisma);
    for (const type of new Set(rows.map((row) => row.type))) {
      const ids = rows.filter((row) => row.type === type).map((row) => row.id);
      const { blocked } = await inspectTrash(this.prisma, type, storeId, ids, { catalog });
      for (const [id, reason] of blocked) result.set(`${type}:${id}`, reason);
    }
    return result;
  }

  /**
   * Who sent each row to the bin. The audit row must be from the moment of the
   * deletion: an older one belongs to a previous deletion that was restored.
   * And from this store or its organization (suppliers and taxes are also
   * deleted from there): never the name of someone from another company.
   */
  private async peopleOf(rows: readonly Row[], storeId: number): Promise<Map<string, string>> {
    const userOf = new Map<string, number>();
    for (const row of rows) if (row.deleted_by_id) userOf.set(`${row.type}:${row.id}`, row.deleted_by_id);
    for (const type of new Set(rows.map((row) => row.type))) {
      const { audit } = TRASH_DEFINITIONS[type];
      if (!audit) continue;
      const ofType = rows.filter((row) => row.type === type);
      const found = await this.prisma.$queryRaw<{ id: number; user_id: number; created_at: Date }[]>(Prisma.sql`
        SELECT DISTINCT ON (resource_id) resource_id AS id, user_id, created_at FROM audit_logs
        WHERE resource = ${audit.resource} AND action = ANY(${[...audit.actions]})
          AND resource_id = ANY(${ofType.map((row) => row.id)}::int[]) AND user_id IS NOT NULL
          AND (store_id = ${storeId} OR organization_id = (SELECT s.organization_id FROM stores s WHERE s.id = ${storeId}))
        ORDER BY resource_id, created_at DESC`);
      for (const { id, user_id, created_at } of found) {
        const deletedAt = ofType.find((row) => row.id === id)?.deleted_at;
        if (deletedAt && created_at.getTime() >= deletedAt.getTime() - 60_000) userOf.set(`${type}:${id}`, user_id);
      }
    }
    if (!userOf.size) return new Map();
    const users = await this.prisma.users.findMany({
      where: { id: { in: [...new Set(userOf.values())] } },
      select: { id: true, first_name: true, last_name: true },
    });
    const names = new Map(
      users.map((user) => [user.id, [user.first_name, user.last_name].filter(Boolean).join(' ').trim()]),
    );
    return new Map(
      [...userOf].map(([key, id]) => [key, names.get(id) ?? '']).filter(([, name]) => name) as [string, string][],
    );
  }

  private parseCursor(cursor?: string): [TrashType, number] {
    const [type, id] = (cursor ?? `${TRASH_TYPES[0]}:0`).split(':');
    if (!TRASH_TYPES.includes(type as TrashType) || Number(id) > 2_147_483_647) {
      throw new VendixHttpException(ErrorCodes.TRASH_ITEM_NOT_FOUND);
    }
    return [type as TrashType, Number(id)];
  }

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }
}

/** Raw queries report it as P2010 with the SQLSTATE in the message; the typed client, as P2003. */
function isForeignKeyViolation(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return code === 'P2003' || code === '23503' || (code === 'P2010' && /2350[13]|foreign key/i.test(message ?? ''));
}
