import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AuditService } from '../../../../../common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { CrmViewer, resolveCrmViewer } from '../shared/crm-access';
import { CrmPipelineService } from './crm-pipeline.service';
import { DuplicateCrmPipelineDto, UpdateCrmPipelineDto } from './dto/crm-pipeline.dto';

/**
 * Pipeline manager (QUI-1220): rename, lost reasons, default, archive,
 * duplicate, order of pipelines and of a pipeline's stages, and the
 * viewer's pinned pipeline. Configuration needs see-all (owner/admin);
 * pinning is personal and only needs pipeline read.
 *
 * Archiving never hides business in progress: the default pipeline and a
 * pipeline with open opportunities cannot be archived.
 */
@Injectable()
export class CrmPipelineConfigService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly audit: AuditService,
    private readonly pipelines: CrmPipelineService,
  ) {}

  /** Every pipeline, archived included, in manager order. */
  async list() {
    const rows = await this.pipelines.listPipelines({ includeArchived: true });
    const counts = await this.prisma.crm_opportunities.groupBy({
      by: ['pipeline_id'],
      where: { status: 'open' },
      _count: { _all: true },
    });
    const open = new Map(counts.map((row) => [row.pipeline_id, row._count._all]));
    return rows.map((row) => ({
      ...row,
      lost_reasons: this.pipelines.lostReasons(row.lost_reasons),
      open_count: open.get(row.id) ?? 0,
    }));
  }

  async update(id: number, dto: UpdateCrmPipelineDto) {
    const viewer = this.configViewer();
    const current = await this.find(id);
    const data: Prisma.crm_pipelinesUncheckedUpdateManyInput = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.lost_reasons !== undefined) {
      data.lost_reasons = [
        ...new Set(dto.lost_reasons.map((reason) => reason.trim()).filter(Boolean)),
      ];
    }
    const archiving = dto.is_archived === true && !current.is_archived;
    if (dto.is_archived !== undefined) data.is_archived = dto.is_archived;
    if (archiving && current.is_default) {
      throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_010);
    }
    const makeDefault = dto.is_default === true && !current.is_default;
    if (makeDefault && (dto.is_archived ?? current.is_archived)) {
      throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_012);
    }

    try {
      if (makeDefault) {
        // One default per store (partial unique index): unset, then set.
        await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
          await tx.crm_pipelines.updateMany({
            where: { store_id: viewer.store_id, is_default: true },
            data: { is_default: false },
          });
          await tx.crm_pipelines.updateMany({
            where: { id, store_id: viewer.store_id },
            data: { ...data, is_default: true },
          });
        });
      } else if (archiving) {
        // Check and write in one statement (H17): an opportunity opened in
        // between makes it match nothing instead of hiding a live deal.
        const archived = await this.prisma.crm_pipelines.updateMany({
          where: { id, opportunities: { none: { status: 'open' } } },
          data,
        });
        if (!archived.count) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_011);
      } else if (Object.keys(data).length) {
        await this.prisma.crm_pipelines.updateMany({ where: { id }, data });
      }
    } catch (error) {
      throw this.mapUnique(error);
    }

    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'UPDATE',
      resource: 'crm_pipelines',
      resourceId: id,
      oldValues: {
        name: current.name,
        is_default: current.is_default,
        is_archived: current.is_archived,
        lost_reasons: current.lost_reasons,
      },
      newValues: { ...data, ...(makeDefault ? { is_default: true } : {}) },
      metadata: { reason: 'crm_pipeline_manager' },
    });
    return this.readOne(id);
  }

  /**
   * Copy with the active stages (name, kind, color, probability, segment
   * rules, stale days) and the lost reasons. Never the default, never with
   * opportunities.
   */
  async duplicate(id: number, dto: DuplicateCrmPipelineDto) {
    const viewer = this.configViewer();
    const source = await this.prisma.crm_pipelines.findFirst({
      where: { id },
      select: {
        id: true,
        lost_reasons: true,
        stages: {
          where: { is_active: true },
          orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
          select: {
            name: true,
            kind: true,
            color: true,
            probability: true,
            on_enter_add_segment_id: true,
            on_enter_remove_segment_id: true,
            stale_after_days: true,
          },
        },
      },
    });
    if (!source) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_001);
    const last = await this.prisma.crm_pipelines.findFirst({
      orderBy: { sort_order: 'desc' },
      select: { sort_order: true },
    });
    let created: { id: number };
    try {
      created = await this.prisma.crm_pipelines.create({
        data: {
          store_id: viewer.store_id,
          name: dto.name.trim(),
          is_default: false,
          sort_order: (last?.sort_order ?? 0) + 1,
          lost_reasons: source.lost_reasons ?? [],
          stages: {
            create: source.stages.map((stage, index) => ({
              ...stage,
              store_id: viewer.store_id,
              sort_order: index,
            })),
          },
        },
        select: { id: true },
      });
    } catch (error) {
      throw this.mapUnique(error);
    }
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'CREATE',
      resource: 'crm_pipelines',
      resourceId: created.id,
      newValues: { name: dto.name.trim(), duplicated_from: id },
    });
    return this.readOne(created.id);
  }

  /** New order of every pipeline of the store (archived included). */
  async reorder(ids: number[]) {
    const viewer = this.configViewer();
    const rows = await this.prisma.crm_pipelines.findMany({ select: { id: true } });
    this.assertSameSet(rows.map((row) => row.id), ids);
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      for (const [index, id] of ids.entries()) {
        await tx.crm_pipelines.updateMany({
          where: { id, store_id: viewer.store_id },
          data: { sort_order: index },
        });
      }
    });
    return this.list();
  }

  /** New order of every stage of one pipeline (inactive ones included). */
  async reorderStages(pipelineId: number, ids: number[]) {
    const viewer = this.configViewer();
    await this.find(pipelineId);
    const rows = await this.prisma.crm_pipeline_stages.findMany({
      where: { pipeline_id: pipelineId },
      select: { id: true },
    });
    this.assertSameSet(rows.map((row) => row.id), ids);
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      for (const [index, id] of ids.entries()) {
        await tx.crm_pipeline_stages.updateMany({
          where: { id, pipeline_id: pipelineId, store_id: viewer.store_id },
          data: { sort_order: index },
        });
      }
    });
    return this.readOne(pipelineId);
  }

  /** Pins (or with null unpins) the viewer's pipeline in this store. */
  async pin(pipelineId: number | null) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_PIPELINE_001);
    if (pipelineId === null) {
      await this.prisma.crm_pipeline_user_prefs.deleteMany({
        where: { user_id: viewer.user_id },
      });
      return { pipeline_id: null };
    }
    const pipeline = await this.find(pipelineId);
    if (pipeline.is_archived) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_001);
    // Atomic (QUI-1220 H16): two quick clicks never race on (store, user).
    // `upsert` is not auto-scoped: the key carries the viewer's store.
    await this.prisma.crm_pipeline_user_prefs.upsert({
      where: {
        store_id_user_id: { store_id: viewer.store_id, user_id: viewer.user_id },
      },
      create: {
        store_id: viewer.store_id,
        user_id: viewer.user_id,
        pipeline_id: pipelineId,
      },
      update: { pipeline_id: pipelineId },
    });
    return { pipeline_id: pipelineId };
  }

  private configViewer(): CrmViewer {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_PIPELINE_001);
    if (!viewer.can_see_all) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_007);
    return viewer;
  }

  private async find(id: number) {
    const row = await this.prisma.crm_pipelines.findFirst({
      where: { id },
      select: {
        id: true,
        name: true,
        is_default: true,
        is_archived: true,
        lost_reasons: true,
      },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_001);
    return row;
  }

  private async readOne(id: number) {
    const row = (await this.list()).find((pipeline) => pipeline.id === id);
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_001);
    return row;
  }

  private assertSameSet(current: number[], wanted: number[]) {
    const unique = new Set(wanted);
    if (
      unique.size !== wanted.length ||
      unique.size !== current.length ||
      current.some((id) => !unique.has(id))
    ) {
      throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_013);
    }
  }

  private mapUnique(error: unknown): unknown {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      return new VendixHttpException(ErrorCodes.CRM_PIPELINE_009);
    }
    return error;
  }
}
