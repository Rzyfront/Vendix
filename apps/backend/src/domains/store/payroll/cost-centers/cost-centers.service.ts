import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { AuditService } from '../../../../common/audit/audit.service';
import { importUndoneEmployeeIds } from '../../../../common/utils/import-undone-employees.util';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  COST_CENTER_KIND_LABELS,
  COST_CENTER_KIND_PUC,
  CostCenterKind,
  DEFAULT_COST_CENTERS,
  ensureDefaultCostCenters,
  normalizeCostCenterCode,
} from './cost-center.shared';
import { CreateCostCenterDto, UpdateCostCenterDto } from './dto/cost-center.dto';

/** Lo que se audita y se muestra de un centro (sin ids, DT-68). */
export interface CostCenterSnapshot {
  code: string;
  name: string;
  kind: CostCenterKind;
  is_active: boolean;
}

export interface CostCenterView extends CostCenterSnapshot {
  id: number;
  kind_label: string;
  puc_group: string;
  active_employees: number;
}

export interface CostCenterAuditSource {
  /** `ai_agent` cuando lo escribe Vex; la pantalla no lo manda. */
  source?: 'ai_agent';
  tool?: string;
}

const AUDIT_RESOURCE = 'cost_centers';

function snapshot(row: any): CostCenterSnapshot {
  return {
    code: row.code,
    name: row.name,
    kind: row.kind,
    is_active: Boolean(row.is_active),
  };
}

/**
 * FV6 fix1 (P-FV6.1 = A): centros de costo de la tienda. La pantalla
 * (Nómina > Configuración) y Vex usan este mismo servicio; cada alta o cambio
 * deja su fila en `audit_logs` con el antes y el después.
 */
@Injectable()
export class CostCentersService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly audit: AuditService,
  ) {}

  private context() {
    const context = RequestContextService.getContext();
    if (!context?.organization_id || !context?.store_id) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_VALIDATE_001,
        'Los centros de costo se administran dentro de una tienda.',
      );
    }
    return {
      organization_id: context.organization_id,
      store_id: context.store_id,
      user_id: context.user_id,
    };
  }

  /**
   * Centros de la tienda con su grupo PUC y empleados activos. Una tienda sin
   * centros recibe los tres por defecto; con `read_only` se responden igual
   * pero sin guardarlos (`id` 0), porque una consulta no debe escribir.
   */
  async findAll(
    options: { include_inactive?: boolean; read_only?: boolean } = {},
  ): Promise<CostCenterView[]> {
    const ctx = this.context();
    if (options.read_only) {
      const any_center = await this.prisma.cost_centers.findFirst({ select: { id: true } });
      if (!any_center) {
        return [...DEFAULT_COST_CENTERS]
          .sort((a, b) => a.code.localeCompare(b.code))
          .map((c) => this.view({ id: 0, ...c, is_active: true }, 0));
      }
    } else {
      await ensureDefaultCostCenters(this.prisma as any, ctx.organization_id, ctx.store_id);
    }
    const centers = await this.prisma.cost_centers.findMany({
      where: options.include_inactive ? {} : { is_active: true },
      orderBy: [{ is_active: 'desc' }, { code: 'asc' }],
    });
    const counts = await this.activeEmployeeCounts(centers.map((c) => c.id));
    return centers.map((c) => this.view(c, counts.get(c.id) ?? 0));
  }

  /** Centro activo o inactivo de la tienda por su código (Vex nunca usa ids). */
  async findByCode(code: string): Promise<CostCenterView | null> {
    const ctx = this.context();
    await ensureDefaultCostCenters(this.prisma as any, ctx.organization_id, ctx.store_id);
    const row = await this.prisma.cost_centers.findFirst({
      where: { code: normalizeCostCenterCode(code) },
    });
    if (!row) return null;
    const counts = await this.activeEmployeeCounts([row.id]);
    return this.view(row, counts.get(row.id) ?? 0);
  }

  async create(dto: CreateCostCenterDto, source: CostCenterAuditSource = {}): Promise<CostCenterView> {
    const ctx = this.context();
    await ensureDefaultCostCenters(this.prisma as any, ctx.organization_id, ctx.store_id);
    const data = {
      code: normalizeCostCenterCode(dto.code),
      name: dto.name.trim(),
      kind: (dto.kind ?? 'administrative') as CostCenterKind,
    };
    await this.assertUnique(data.code, data.name);
    const created = await this.prisma.cost_centers.create({
      data: {
        organization_id: ctx.organization_id,
        store_id: ctx.store_id,
        ...data,
        is_active: true,
      },
    });
    await this.audit.log({
      userId: ctx.user_id,
      storeId: ctx.store_id,
      organizationId: ctx.organization_id,
      action: 'CREATE',
      resource: AUDIT_RESOURCE,
      resourceId: created.id,
      oldValues: null,
      newValues: snapshot(created),
      metadata: { ...source },
    });
    return this.view(created, 0);
  }

  async update(
    id: number,
    dto: UpdateCostCenterDto,
    source: CostCenterAuditSource = {},
  ): Promise<CostCenterView> {
    const ctx = this.context();
    const before = await this.prisma.cost_centers.findFirst({ where: { id } });
    if (!before) throw new VendixHttpException(ErrorCodes.PAYROLL_COST_CENTER_FIND_001);

    const data: Partial<CostCenterSnapshot> = {};
    if (dto.code !== undefined) data.code = normalizeCostCenterCode(dto.code);
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.kind !== undefined) data.kind = dto.kind;
    if (dto.is_active !== undefined) data.is_active = dto.is_active;
    for (const key of Object.keys(data) as (keyof CostCenterSnapshot)[]) {
      if (data[key] === (before as any)[key]) delete data[key];
    }

    const active_employees = (await this.activeEmployeeCounts([id])).get(id) ?? 0;
    if (Object.keys(data).length === 0) return this.view(before, active_employees);

    if (data.code !== undefined || data.name !== undefined) {
      await this.assertUnique(data.code, data.name, id);
    }
    if (data.is_active === false && active_employees > 0) {
      throw new VendixHttpException(ErrorCodes.PAYROLL_COST_CENTER_IN_USE_001);
    }

    const after = await this.prisma.$transaction(async (tx: any) => {
      const updated = await tx.cost_centers.update({ where: { id }, data });
      // El grupo vive también en el empleado (lo lee la causación): se
      // mantienen iguales para que los asientos sigan al centro.
      if (data.kind !== undefined) {
        await tx.employees.updateMany({
          where: { cost_center_id: id },
          data: { cost_center: data.kind },
        });
      }
      return updated;
    });

    await this.audit.log({
      userId: ctx.user_id,
      storeId: ctx.store_id,
      organizationId: ctx.organization_id,
      action: 'UPDATE',
      resource: AUDIT_RESOURCE,
      resourceId: id,
      oldValues: snapshot(before),
      newValues: snapshot(after),
      metadata: { ...source },
    });
    return this.view(after, active_employees);
  }

  private async assertUnique(code?: string, name?: string, except_id?: number) {
    const or: any[] = [];
    if (code) or.push({ code });
    if (name) or.push({ name: { equals: name, mode: 'insensitive' } });
    if (or.length === 0) return;
    const clash = await this.prisma.cost_centers.findFirst({
      where: { OR: or, ...(except_id != null && { id: { not: except_id } }) },
      select: { id: true },
    });
    if (clash) throw new VendixHttpException(ErrorCodes.PAYROLL_COST_CENTER_DUP_001);
  }

  private async activeEmployeeCounts(ids: number[]): Promise<Map<number, number>> {
    if (ids.length === 0) return new Map();
    // Quien salió de su tienda al deshacer una importación no cuenta aquí ni en la nómina.
    const undone = await importUndoneEmployeeIds(this.prisma.withoutScope(), this.context().organization_id);
    const rows = await this.prisma.employees.groupBy({
      by: ['cost_center_id'],
      where: { cost_center_id: { in: ids }, status: 'active', ...(undone.length ? { id: { notIn: undone } } : {}) },
      _count: { _all: true },
    } as any);
    return new Map(
      (rows as any[]).map((r) => [Number(r.cost_center_id), Number(r._count?._all ?? 0)]),
    );
  }

  private view(row: any, active_employees: number): CostCenterView {
    const kind = row.kind as CostCenterKind;
    return {
      id: row.id,
      ...snapshot(row),
      kind_label: COST_CENTER_KIND_LABELS[kind] ?? kind,
      puc_group: COST_CENTER_KIND_PUC[kind] ?? '',
      active_employees,
    };
  }
}
