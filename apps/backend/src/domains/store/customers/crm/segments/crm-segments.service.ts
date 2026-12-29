import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AuditService } from '../../../../../common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { resolveCrmViewer } from '../shared/crm-access';
import {
  CrmSegmentQueryService,
  MANUAL_SEGMENT_FILTER,
} from './crm-segment-query.service';
import { segmentCustomerSearch } from './segment-customer-search';
import { SEGMENT_FILTER_VERSION } from './segment-filter.compiler';
import {
  CreateCrmSegmentDto,
  CrmSegmentCustomersQueryDto,
  FreezeCrmSegmentDto,
  UpdateCrmSegmentDto,
} from './dto/crm-segments.dto';

/** Customers shown with a preview count. */
export const SEGMENT_PREVIEW_SAMPLE = 20;

/** Store customers shown when a search finds nobody in the segment. */
export const SEGMENT_OUTSIDE_SAMPLE = 5;

/**
 * Saved segments (PLAN-CRM §4.5): a name and a v1 filter, evaluated every
 * time they are used. Saving re-validates and recounts the filter, so
 * `last_count` is what the owner saw in the preview. Customers can also be
 * added by hand (`crm_segment_members`): a segment is its rules ∪ those
 * members, and a manual segment (`is_dynamic = false`) is only its members.
 */
@Injectable()
export class CrmSegmentsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly query: CrmSegmentQueryService,
    private readonly audit: AuditService,
  ) {}

  list() {
    return this.prisma.crm_segments.findMany({
      orderBy: { name: 'asc' },
      select: SEGMENT_SELECT,
    });
  }

  async get(id: number) {
    return this.findOrFail(id);
  }

  /** Count and a sample of the filter, without saving anything. */
  async preview(filter: Record<string, unknown>) {
    const segment = await this.query.resolve(filter);
    const [count, sample] = await Promise.all([
      this.query.count(segment),
      this.query.page(segment, 1, SEGMENT_PREVIEW_SAMPLE),
    ]);
    return { count, sample, filter: segment.filter };
  }

  /** Cities offered by the guided `city` condition. */
  cities() {
    return this.query.cities();
  }

  async create(dto: CreateCrmSegmentDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_SEGMENT_002);
    const manual = dto.is_dynamic === false;
    let filter = MANUAL_SEGMENT_FILTER;
    let count = 0;
    if (!manual) {
      const segment = await this.query.resolve(dto.filter);
      filter = segment.filter;
      count = await this.query.count(segment);
    }
    try {
      return await this.prisma.crm_segments.create({
        data: {
          store_id: viewer.store_id,
          name: dto.name.trim(),
          description: dto.description?.trim() || null,
          filter: filter as unknown as Prisma.InputJsonValue,
          filter_version: SEGMENT_FILTER_VERSION,
          is_dynamic: !manual,
          last_count: count,
          last_counted_at: new Date(),
          created_by_user_id: viewer.user_id,
        },
        select: SEGMENT_SELECT,
      });
    } catch (error) {
      throw this.mapUnique(error);
    }
  }

  async update(id: number, dto: UpdateCrmSegmentDto) {
    await this.findOrFail(id);
    const data: Prisma.crm_segmentsUpdateManyMutationInput = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.description !== undefined) data.description = dto.description?.trim() || null;
    if (dto.filter !== undefined) {
      // Giving rules to a manual segment turns it into a rule segment; the
      // customers added by hand stay in it.
      const segment = await this.query.resolveSaved({
        id,
        filter: dto.filter,
        is_dynamic: true,
      });
      data.filter = segment.filter as unknown as Prisma.InputJsonValue;
      data.filter_version = SEGMENT_FILTER_VERSION;
      data.is_dynamic = true;
      data.last_count = await this.query.count(segment);
      data.last_counted_at = new Date();
    }
    try {
      await this.prisma.crm_segments.updateMany({ where: { id }, data });
    } catch (error) {
      throw this.mapUnique(error);
    }
    return this.findOrFail(id);
  }

  /**
   * Freezes a segment: a new manual segment with exactly the customers the
   * original has right now (rules ∪ manual members). Later changes to the
   * original or to the customers never move the copy.
   */
  async freeze(id: number, dto: FreezeCrmSegmentDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_SEGMENT_002);
    const saved = await this.findOrFail(id);
    const members = await this.query.memberIds(await this.query.resolveSaved(saved));
    const now = new Date();
    try {
      // The tx client is unscoped: every write names the store explicitly.
      return await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const segment = await tx.crm_segments.create({
          data: {
            store_id: viewer.store_id,
            name: dto.name.trim(),
            description: dto.description?.trim() || null,
            filter: MANUAL_SEGMENT_FILTER as unknown as Prisma.InputJsonValue,
            filter_version: SEGMENT_FILTER_VERSION,
            is_dynamic: false,
            last_count: members.length,
            last_counted_at: now,
            created_by_user_id: viewer.user_id,
          },
          select: SEGMENT_SELECT,
        });
        for (let i = 0; i < members.length; i += FREEZE_CHUNK) {
          await tx.crm_segment_members.createMany({
            data: members.slice(i, i + FREEZE_CHUNK).map((customerId) => ({
              store_id: viewer.store_id,
              segment_id: segment.id,
              customer_id: customerId,
              created_by_user_id: viewer.user_id,
            })),
            skipDuplicates: true,
          });
        }
        return segment;
      }, FREEZE_TX_OPTIONS);
    } catch (error) {
      throw this.mapUnique(error);
    }
  }

  /** Campaigns keep their history: `crm_campaigns.segment_id` is `SET NULL`. */
  async remove(id: number) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_SEGMENT_002);
    const segment = await this.findOrFail(id);
    await this.prisma.crm_segments.deleteMany({ where: { id } });
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'DELETE',
      resource: 'crm_segments',
      resourceId: id,
      oldValues: { name: segment.name, filter: segment.filter },
    });
    return { id };
  }

  /**
   * Re-evaluates the saved filter now and refreshes `last_count`. With
   * `search`, `total` counts the matches in the whole segment and
   * `segment_total` keeps its size; when nobody matches, `outside` tells which
   * customers of the store do.
   */
  async customers(id: number, query: CrmSegmentCustomersQueryDto) {
    const saved = await this.findOrFail(id);
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const segment = await this.query.resolveSaved(saved);
    const search = segmentCustomerSearch(query.search);
    if (search) {
      const matches = this.query.narrow(segment, search);
      const [segmentTotal, total, data] = await Promise.all([
        this.query.count(segment),
        this.query.count(matches),
        this.query.page(matches, page, limit),
      ]);
      return {
        data,
        meta: {
          total,
          segment_total: segmentTotal,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
        outside: total ? undefined : await this.outside(search),
      };
    }
    const [total, data] = await Promise.all([
      this.query.count(segment),
      this.query.page(segment, page, limit),
    ]);
    await this.prisma.crm_segments.updateMany({
      where: { id },
      data: { last_count: total, last_counted_at: new Date() },
    });
    return {
      data,
      meta: { total, segment_total: total, page, limit, totalPages: Math.ceil(total / limit) },
      outside: undefined,
    };
  }

  /** Store customers that match a search nobody of the segment matches. */
  private async outside(search: Prisma.Sql) {
    const matches = this.query.narrow(this.query.storeCustomers(), search);
    const [total, customers] = await Promise.all([
      this.query.count(matches),
      this.query.page(matches, 1, SEGMENT_OUTSIDE_SAMPLE),
    ]);
    return { total, customers };
  }

  private async findOrFail(id: number) {
    const segment = await this.prisma.crm_segments.findFirst({
      where: { id },
      select: SEGMENT_SELECT,
    });
    if (!segment) throw new VendixHttpException(ErrorCodes.CRM_SEGMENT_002);
    return segment;
  }

  private mapUnique(error: unknown): unknown {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      return new VendixHttpException(ErrorCodes.CRM_SEGMENT_003);
    }
    return error;
  }
}

/** Member rows written per statement when freezing a large segment. */
/** Large segments take many chunks: the 5 s interactive default is too short. */
const FREEZE_TX_OPTIONS = { maxWait: 10_000, timeout: 60_000 };
const FREEZE_CHUNK = 1000;

const SEGMENT_SELECT = {
  id: true,
  name: true,
  description: true,
  filter: true,
  filter_version: true,
  is_dynamic: true,
  last_count: true,
  last_counted_at: true,
  created_by_user_id: true,
  created_at: true,
  updated_at: true,
} as const;
