import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { isStoreCustomer, resolveCrmViewer } from '../shared/crm-access';
import { CrmSegmentQueryService, SavedSegmentRef } from './crm-segment-query.service';

/** How a customer belongs to a segment. */
export type SegmentMembershipVia = 'rule' | 'manual' | 'both';

export interface CustomerSegmentMembership {
  id: number;
  name: string;
  is_dynamic: boolean;
  via: SegmentMembershipVia;
}

/** Where a manual segment change came from (QUI-1135), shown in the history. */
export const SEGMENT_CHANGE_SOURCES = ['manual', 'pipeline', 'stage_rule', 'task'] as const;
export type SegmentChangeSource = (typeof SEGMENT_CHANGE_SOURCES)[number];

/**
 * Origin of a membership change. `source_label` is a snapshot of what the
 * person saw (opportunity title, task title, stage name), so the history
 * reads the same after renames and deletions.
 */
export interface SegmentChangeOrigin {
  source: SegmentChangeSource;
  source_label?: string | null;
  opportunity_id?: number | null;
  task_id?: number | null;
  stage_id?: number | null;
}

/** Segment rule of a pipeline stage: on entering, add to / remove from. */
export interface StageSegmentRule {
  id: number;
  name: string;
  on_enter_add_segment_id: number | null;
  on_enter_remove_segment_id: number | null;
}

const MANUAL_ORIGIN: SegmentChangeOrigin = { source: 'manual' };

/** Outcome of adding several customers to a segment by hand. */
export interface BulkAddResult {
  added: number;
  /** Already members by hand: nothing changed for them. */
  already: number;
  /** Ids that are not customers of this store. */
  not_found: number[];
  /** Size of the segment after the change. */
  total: number | null;
}

export interface ImportMembersResult extends Omit<BulkAddResult, 'not_found'> {
  /** Customers found by the identifiers of the file. */
  matched: number;
  /** Identifiers of the file without a customer of this store. */
  not_found: string[];
}

/** Customers of the store behind a list of identifiers. */
export interface MatchIdentifiersResult {
  /** Identifier (trimmed, as given) → customer id. */
  matched: Map<string, number>;
  /** Identifiers without a customer of this store. */
  not_found: string[];
  /** Matched identifiers several customers share → all of them. */
  shared: Map<string, number[]>;
}

/** Customers added or removed in one request. */
export const BULK_MEMBERS_MAX = 500;
/** Identifiers read from one imported file. */
export const IMPORT_IDENTIFIERS_MAX = 5000;

const digitsOf = (value: string) => value.replace(/[^0-9]/g, '');
/** Phones compare by their last 10 digits, so `+57 300…` matches `300…`. */
const phoneKey = (value: string) => digitsOf(value).slice(-10);

export interface CustomerTagRef {
  id: number;
  name: string;
  color: string | null;
}

export interface CustomerCrmMemberships {
  customer_id: number;
  tags: CustomerTagRef[];
  segments: CustomerSegmentMembership[];
}

/**
 * Segments and tags of given customers (a page of the customer list or one
 * profile), and the manual membership of a customer in a segment.
 *
 * A segment is its rules ∪ its manual members (`crm_segment_members`):
 * adding by hand writes a member row; removing deletes only that row, so a
 * customer that also matches the rules stays in the segment.
 */
@Injectable()
export class CrmSegmentMembersService {
  private readonly logger = new Logger(CrmSegmentMembersService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly query: CrmSegmentQueryService,
  ) {}

  async membershipsOf(customerIds: number[]): Promise<CustomerCrmMemberships[]> {
    const ids = [...new Set(customerIds)];
    if (!ids.length) return [];
    const now = new Date();

    const [segments, manualRows, tagRows] = await Promise.all([
      this.prisma.crm_segments.findMany({
        orderBy: { name: 'asc' },
        select: { id: true, name: true, filter: true, is_dynamic: true },
      }),
      this.prisma.crm_segment_members.findMany({
        where: { customer_id: { in: ids } },
        select: { segment_id: true, customer_id: true },
      }),
      this.prisma.crm_customer_tags.findMany({
        where: { customer_id: { in: ids } },
        select: {
          customer_id: true,
          tag: { select: { id: true, name: true, color: true } },
        },
        orderBy: { tag: { name: 'asc' } },
      }),
    ]);

    const manual = new Set(
      manualRows.map((row) => `${row.segment_id}:${row.customer_id}`),
    );
    const ruleMembers = new Map<number, Set<number>>();
    const matched = await this.query.ruleMembersOf(
      segments.filter((segment) => segment.is_dynamic),
      ids,
      now,
    );
    for (const [segmentId, members] of matched) {
      if (members instanceof Error) {
        // A segment whose rules no longer compile (a deleted tag or stage)
        // must not hide the rest; it shows only its manual members.
        this.logger.warn(`Segment ${segmentId} skipped in memberships: ${members.message}`);
        continue;
      }
      ruleMembers.set(segmentId, new Set(members));
    }

    return ids.map((customerId) => ({
      customer_id: customerId,
      tags: tagRows
        .filter((row) => row.customer_id === customerId)
        .map((row) => row.tag),
      segments: segments.flatMap((segment) => {
        const byRule = ruleMembers.get(segment.id)?.has(customerId) ?? false;
        const byHand = manual.has(`${segment.id}:${customerId}`);
        if (!byRule && !byHand) return [];
        const via: SegmentMembershipVia =
          byRule && byHand ? 'both' : byRule ? 'rule' : 'manual';
        return [{ id: segment.id, name: segment.name, is_dynamic: segment.is_dynamic, via }];
      }),
    }));
  }

  /**
   * Adds the customer to the segment by hand; adding twice is a no-op. Only a
   * real change is written to the customer history, with its origin.
   */
  async add(
    customerId: number,
    segmentId: number,
    origin: SegmentChangeOrigin = MANUAL_ORIGIN,
  ) {
    await this.assertCustomer(customerId);
    const segment = await this.assertSegment(segmentId);
    await this.write('added', customerId, segment, origin);
    return this.single(customerId);
  }

  /** Removes the manual membership; membership by rule is not touched. */
  async remove(
    customerId: number,
    segmentId: number,
    origin: SegmentChangeOrigin = MANUAL_ORIGIN,
  ) {
    await this.assertCustomer(customerId);
    const segment = await this.assertSegment(segmentId);
    await this.write('removed', customerId, segment, origin);
    return this.single(customerId);
  }

  /**
   * Turns the origin sent by the client into a trusted one: the opportunity
   * or task must belong to this customer, and its label is read here, never
   * taken from the request.
   */
  async resolveOrigin(
    customerId: number,
    input: {
      source?: 'manual' | 'pipeline' | 'task';
      opportunity_id?: number;
      task_id?: number;
    },
  ): Promise<SegmentChangeOrigin> {
    if (input.source === 'pipeline') {
      const opportunity = input.opportunity_id
        ? await this.prisma.crm_opportunities.findFirst({
            where: { id: input.opportunity_id, customer_id: customerId },
            select: { id: true, title: true, stage_id: true },
          })
        : null;
      if (!opportunity) throw new VendixHttpException(ErrorCodes.CRM_OPPORTUNITY_001);
      return {
        source: 'pipeline',
        source_label: opportunity.title,
        opportunity_id: opportunity.id,
        stage_id: opportunity.stage_id,
      };
    }
    if (input.source === 'task') {
      const task = input.task_id
        ? await this.prisma.crm_tasks.findFirst({
            where: { id: input.task_id, customer_id: customerId },
            select: { id: true, title: true, opportunity_id: true },
          })
        : null;
      if (!task) throw new VendixHttpException(ErrorCodes.CRM_TASK_001);
      return {
        source: 'task',
        source_label: task.title,
        task_id: task.id,
        opportunity_id: task.opportunity_id,
      };
    }
    return MANUAL_ORIGIN;
  }

  /**
   * QUI-1135: an opportunity entered `stage`; applies its optional segment
   * rule (add to one segment, remove from another). Off when both are null.
   * Best effort: a missing segment or a failure is logged and never undoes
   * or blocks the stage change. Answers what was applied.
   */
  async applyStageRule(
    customerId: number,
    stage: StageSegmentRule,
    opportunityId: number,
  ): Promise<{ added: number | null; removed: number | null }> {
    const applied = { added: null as number | null, removed: null as number | null };
    const steps: Array<['added' | 'removed', number | null]> = [
      ['removed', stage.on_enter_remove_segment_id],
      ['added', stage.on_enter_add_segment_id],
    ];
    const origin: SegmentChangeOrigin = {
      source: 'stage_rule',
      source_label: stage.name,
      stage_id: stage.id,
      opportunity_id: opportunityId,
    };
    for (const [action, segmentId] of steps) {
      if (!segmentId) continue;
      try {
        const segment = await this.prisma.crm_segments.findFirst({
          where: { id: segmentId },
          select: { id: true, name: true, filter: true, is_dynamic: true },
        });
        if (!segment) continue;
        if (await this.write(action, customerId, segment, origin)) {
          applied[action] = segmentId;
        }
      } catch (error) {
        this.logger.warn(
          `Stage ${stage.id} segment rule (${action} ${segmentId}) skipped for customer ${customerId}: ${(error as Error).message}`,
        );
      }
    }
    return applied;
  }

  /**
   * Writes the manual membership change and, when it really changed, its
   * history row. Answers whether something changed.
   */
  private async write(
    action: 'added' | 'removed',
    customerId: number,
    segment: SavedSegmentRef & { name: string },
    origin: SegmentChangeOrigin,
  ): Promise<boolean> {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CUSTOMER_001);
    const changed =
      action === 'added'
        ? await this.prisma.crm_segment_members.createMany({
            data: [
              {
                store_id: viewer.store_id,
                segment_id: segment.id,
                customer_id: customerId,
                created_by_user_id: viewer.user_id,
              },
            ],
            skipDuplicates: true,
          })
        : await this.prisma.crm_segment_members.deleteMany({
            where: { segment_id: segment.id, customer_id: customerId },
          });
    if (!changed.count) return false;
    await this.prisma.crm_segment_member_events.create({
      data: {
        store_id: viewer.store_id,
        segment_id: segment.id,
        segment_name: segment.name,
        customer_id: customerId,
        action,
        source: origin.source,
        source_label: origin.source_label?.slice(0, 200) ?? null,
        opportunity_id: origin.opportunity_id ?? null,
        task_id: origin.task_id ?? null,
        stage_id: origin.stage_id ?? null,
        created_by_user_id: viewer.user_id,
      },
    });
    await this.refreshCount(segment);
    return true;
  }

  /**
   * Adds several customers by hand (customer list, file import, Vex). Ids that
   * are not customers of this store are skipped and reported, never written.
   */
  async addMany(segmentId: number, customerIds: number[]): Promise<BulkAddResult> {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_SEGMENT_002);
    const segment = await this.assertSegment(segmentId);
    const ids = [...new Set(customerIds)];
    const customers = ids.length
      ? await this.prisma.store_users.findMany({
          // Archived customers are not addable, same as the import.
          where: { user_id: { in: ids }, user: { state: { not: 'archived' } } },
          select: { user_id: true },
        })
      : [];
    const valid = new Set(customers.map((row) => row.user_id));
    const existing = valid.size
      ? await this.prisma.crm_segment_members.findMany({
          where: { segment_id: segmentId, customer_id: { in: [...valid] } },
          select: { customer_id: true },
        })
      : [];
    const already = new Set(existing.map((row) => row.customer_id));
    const toAdd = ids.filter((id) => valid.has(id) && !already.has(id));
    let added = 0;
    if (toAdd.length) {
      const result = await this.prisma.crm_segment_members.createMany({
        data: toAdd.map((customerId) => ({
          store_id: viewer.store_id,
          segment_id: segmentId,
          customer_id: customerId,
          created_by_user_id: viewer.user_id,
        })),
        skipDuplicates: true,
      });
      added = result.count;
      if (added) await this.recordEvents('added', toAdd, segment);
    }
    return {
      added,
      already: already.size,
      not_found: ids.filter((id) => !valid.has(id)),
      total: await this.refreshCount(segment),
    };
  }

  /**
   * QUI-1411 — manual change of ONE customer in several segments inside the
   * caller's transaction (bulk edit), with its history. The caller refreshes
   * the counts once at the end ({@link refreshCounts}).
   */
  async changeInTransaction(
    tx: Prisma.TransactionClient,
    action: 'added' | 'removed',
    customerId: number,
    segments: Array<{ id: number; name: string }>,
  ): Promise<void> {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CUSTOMER_001);
    for (const segment of segments) {
      const { count } =
        action === 'added'
          ? await tx.crm_segment_members.createMany({
              data: [
                {
                  store_id: viewer.store_id,
                  segment_id: segment.id,
                  customer_id: customerId,
                  created_by_user_id: viewer.user_id,
                },
              ],
              skipDuplicates: true,
            })
          : await tx.crm_segment_members.deleteMany({
              where: {
                store_id: viewer.store_id,
                segment_id: segment.id,
                customer_id: customerId,
              },
            });
      if (!count) continue;
      await tx.crm_segment_member_events.create({
        data: {
          store_id: viewer.store_id,
          segment_id: segment.id,
          segment_name: segment.name,
          customer_id: customerId,
          action,
          source: MANUAL_ORIGIN.source,
          created_by_user_id: viewer.user_id,
        },
      });
    }
  }

  async refreshCounts(segmentIds: number[]): Promise<void> {
    if (!segmentIds.length) return;
    const segments = await this.prisma.crm_segments.findMany({
      where: { id: { in: segmentIds } },
      select: { id: true, name: true, filter: true, is_dynamic: true },
    });
    for (const segment of segments) await this.refreshCount(segment);
  }

  /** Removes the manual rows of several customers; rules are not touched. */
  async removeMany(segmentId: number, customerIds: number[]) {
    const segment = await this.assertSegment(segmentId);
    const ids = [...new Set(customerIds)];
    const members = ids.length
      ? await this.prisma.crm_segment_members.findMany({
          where: { segment_id: segmentId, customer_id: { in: ids } },
          select: { customer_id: true },
        })
      : [];
    const removedIds = members.map((row) => row.customer_id);
    const { count } = removedIds.length
      ? await this.prisma.crm_segment_members.deleteMany({
          where: { segment_id: segmentId, customer_id: { in: removedIds } },
        })
      : { count: 0 };
    if (count) await this.recordEvents('removed', removedIds, segment);
    return { removed: count, total: await this.refreshCount(segment) };
  }

  /** History rows (QUI-1135) of a bulk change made by hand. */
  private async recordEvents(
    action: 'added' | 'removed',
    customerIds: number[],
    segment: SavedSegmentRef & { name: string },
  ) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_SEGMENT_002);
    await this.prisma.crm_segment_member_events.createMany({
      data: customerIds.map((customerId) => ({
        store_id: viewer.store_id,
        segment_id: segment.id,
        segment_name: segment.name,
        customer_id: customerId,
        action,
        source: MANUAL_ORIGIN.source,
        created_by_user_id: viewer.user_id,
      })),
    });
  }

  /**
   * Finds the customer of this store behind each identifier: an email, a
   * document number or a phone (case, spaces, dots and the country prefix do
   * not matter). Only reads; the universal importer uses it row by row.
   */
  async matchIdentifiers(identifiers: string[]): Promise<MatchIdentifiersResult> {
    const values = [
      ...new Set(identifiers.map((value) => String(value ?? '').trim()).filter(Boolean)),
    ];
    const emails = values.filter((v) => v.includes('@')).map((v) => v.toLowerCase());
    const numbers = values.filter((v) => !v.includes('@'));
    const docs = [...new Set(numbers.map(digitsOf).filter(Boolean))];
    const phones = [...new Set(numbers.map(phoneKey).filter((v) => v.length >= 7))];

    const storeId = resolveCrmViewer(ErrorCodes.CRM_SEGMENT_002).store_id;
    const rows =
      emails.length || docs.length || phones.length
        ? await this.prisma.withoutScope().$queryRaw<
            Array<{ id: number; email: string | null; document: string; phone: string }>
          >(Prisma.sql`
            SELECT u."id",
                   LOWER(u."email") AS "email",
                   REGEXP_REPLACE(COALESCE(u."document_number", ''), '[^0-9]', '', 'g') AS "document",
                   RIGHT(REGEXP_REPLACE(COALESCE(u."phone", ''), '[^0-9]', '', 'g'), 10) AS "phone"
            FROM "store_users" su
            JOIN "users" u ON u."id" = su."user_id"
            WHERE su."store_id" = ${storeId}
              AND u."state" <> 'archived'
              AND (
                LOWER(u."email") IN (${Prisma.join(emails.length ? emails : [''])})
                OR REGEXP_REPLACE(COALESCE(u."document_number", ''), '[^0-9]', '', 'g')
                   IN (${Prisma.join(docs.length ? docs : ['-'])})
                OR RIGHT(REGEXP_REPLACE(COALESCE(u."phone", ''), '[^0-9]', '', 'g'), 10)
                   IN (${Prisma.join(phones.length ? phones : ['-'])})
              )`)
        : [];

    const byEmail = new Map<string, number[]>();
    const byDocument = new Map<string, number[]>();
    const byPhone = new Map<string, number[]>();
    const keep = (index: Map<string, number[]>, key: string | null, id: number): void => {
      if (key) index.set(key, [...(index.get(key) ?? []), id]);
    };
    for (const row of rows) {
      const id = Number(row.id);
      keep(byEmail, row.email, id);
      keep(byDocument, row.document, id);
      keep(byPhone, row.phone, id);
    }
    const matched = new Map<string, number>();
    const shared = new Map<string, number[]>();
    const notFound: string[] = [];
    for (const value of values) {
      const ids = value.includes('@')
        ? byEmail.get(value.toLowerCase())
        : (byDocument.get(digitsOf(value)) ?? byPhone.get(phoneKey(value)));
      if (!ids) {
        notFound.push(value);
        continue;
      }
      // The last one, as always; who needs to tell them apart reads `shared`.
      matched.set(value, ids[ids.length - 1]);
      if (ids.length > 1) shared.set(value, ids);
    }
    return { matched, not_found: notFound, shared };
  }

  /** Adds the customers of an imported file ({@link matchIdentifiers}). */
  async importIdentifiers(
    segmentId: number,
    identifiers: string[],
  ): Promise<ImportMembersResult> {
    await this.assertSegment(segmentId);
    const { matched: byIdentifier, not_found: notFound } = await this.matchIdentifiers(identifiers);
    const matched = new Set(byIdentifier.values());
    const result = matched.size
      ? await this.addMany(segmentId, [...matched])
      : { added: 0, already: 0, total: null };
    return {
      added: result.added,
      already: result.already,
      total: result.total,
      matched: matched.size,
      not_found: notFound,
    };
  }

  /** Segments and tags of one customer of this store. */
  async ofCustomer(customerId: number): Promise<CustomerCrmMemberships> {
    await this.assertCustomer(customerId);
    return this.single(customerId);
  }

  /**
   * Keeps `last_count` (shown in the segment list) in step with a manual
   * change. Best effort: a segment whose rules no longer compile keeps the
   * old count instead of failing the membership change.
   */
  private async refreshCount(segment: SavedSegmentRef): Promise<number | null> {
    try {
      const total = await this.query.count(await this.query.resolveSaved(segment));
      await this.prisma.crm_segments.updateMany({
        where: { id: segment.id },
        data: { last_count: total, last_counted_at: new Date() },
      });
      return total;
    } catch (error) {
      this.logger.warn(`Segment ${segment.id} count not refreshed: ${(error as Error).message}`);
      return null;
    }
  }

  private async single(customerId: number): Promise<CustomerCrmMemberships> {
    const [memberships] = await this.membershipsOf([customerId]);
    return memberships;
  }

  private async assertCustomer(customerId: number) {
    if (!(await isStoreCustomer(this.prisma, customerId))) {
      throw new VendixHttpException(ErrorCodes.CRM_CUSTOMER_001);
    }
  }

  private async assertSegment(
    segmentId: number,
  ): Promise<SavedSegmentRef & { name: string }> {
    const segment = await this.prisma.crm_segments.findFirst({
      where: { id: segmentId },
      select: { id: true, name: true, filter: true, is_dynamic: true },
    });
    if (!segment) throw new VendixHttpException(ErrorCodes.CRM_SEGMENT_002);
    return segment;
  }
}
