import { Injectable } from '@nestjs/common';
import { Prisma, type official_fiscal_versions } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  colombiaToday,
  OFFICIAL_FISCAL_KINDS,
  type OfficialFiscalKind,
  type OfficialProductCategoryData,
  type OfficialWithholdingData,
  parseOfficialFiscalData,
  SALARY_TABLE_CODE,
} from '@common/services/official-fiscal-resolver';
import { AuditResource, AuditService } from '@common/audit/audit.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  CreateOfficialFiscalVersionDto,
  UpdateOfficialFiscalVersionDto,
} from './dto';

/** draft = borrador · scheduled = aún no empieza · current = rige hoy. */
export type OfficialFiscalState = 'draft' | 'scheduled' | 'current' | 'past';

const dateOnly = (value: Date): string => value.toISOString().slice(0, 10);
const toDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

const invalid = (message: string): VendixHttpException =>
  new VendixHttpException(ErrorCodes.OFFICIAL_FISCAL_INVALID, message);

/**
 * QUI-1208 — tabla oficial fiscal, administrada por el súper admin.
 *
 * Un borrador no lo lee nadie. Una versión activa que ya empezó a regir no se
 * edita ni se borra: hay documentos calculados con ella, así que un cambio de
 * ley es una versión nueva con su fecha de inicio. Si salió con un error, se
 * retira (`withdraw`) y vuelve a ser un borrador corregible.
 */
@Injectable()
export class OfficialFiscalService {
  constructor(
    private readonly globalPrisma: GlobalPrismaService,
    private readonly audit: AuditService,
  ) {}

  async findAll() {
    const rows = await this.globalPrisma.official_fiscal_versions.findMany({
      orderBy: [{ kind: 'asc' }, { code: 'asc' }, { effective_from: 'desc' }],
    });
    const today = colombiaToday();
    const in_force = new Set<string>();
    return rows.map((row) => {
      const effective_from = dateOnly(row.effective_from);
      const key = `${row.kind}:${row.code}`;
      let state: OfficialFiscalState = 'draft';
      if (row.status === 'active') {
        if (effective_from > today) state = 'scheduled';
        else if (in_force.has(key)) state = 'past';
        else {
          state = 'current';
          in_force.add(key);
        }
      }
      return { ...row, effective_from, state };
    });
  }

  async create(dto: CreateOfficialFiscalVersionDto, user_id: number | null) {
    const effective_from = this.parseDate(dto.effective_from);
    const data = this.parseData(dto.kind, dto.data);
    await this.assertConsistent(dto.kind, dto.code, data);

    try {
      return await this.globalPrisma.official_fiscal_versions.create({
        data: {
          kind: dto.kind,
          code: dto.code,
          name: dto.name.trim(),
          data,
          effective_from,
          status: 'draft',
          needs_review: dto.needs_review ?? false,
          source_ref: dto.source_ref?.trim() || null,
          source_url: dto.source_url?.trim() || null,
          notes: dto.notes?.trim() || null,
          updated_by: user_id,
        },
      });
    } catch (error) {
      throw this.asDuplicate(error);
    }
  }

  async update(
    id: number,
    dto: UpdateOfficialFiscalVersionDto,
    user_id: number | null,
  ) {
    const current = await this.findOne(id);
    this.assertEditable(current);
    const kind = current.kind as OfficialFiscalKind;

    const data: Prisma.official_fiscal_versionsUpdateManyMutationInput = {
      updated_by: user_id,
      updated_at: new Date(),
    };
    if (dto.data) {
      const parsed = this.parseData(kind, dto.data);
      await this.assertConsistent(kind, current.code, parsed, id);
      data.data = parsed;
    }
    if (dto.effective_from) {
      data.effective_from = this.parseDate(dto.effective_from);
    }
    if (dto.name) data.name = dto.name.trim();
    if (dto.source_ref !== undefined)
      data.source_ref = dto.source_ref?.trim() || null;
    if (dto.source_url !== undefined)
      data.source_url = dto.source_url?.trim() || null;
    if (dto.notes !== undefined) data.notes = dto.notes?.trim() || null;
    if (dto.needs_review != null) data.needs_review = dto.needs_review;
    // Lo activo ya fue validado: si cambia, vuelve a borrador para validarlo.
    data.status = 'draft';

    try {
      const { count } = await this.globalPrisma.official_fiscal_versions.updateMany(
        { where: this.editableWhere(id), data },
      );
      if (count === 0) throw this.locked();
    } catch (error) {
      throw this.asDuplicate(error);
    }
    return this.findOne(id);
  }

  /** Solo borradores: lo activo puede estar aplicado en documentos. */
  async remove(id: number) {
    const { count } = await this.globalPrisma.official_fiscal_versions.deleteMany(
      { where: { id, status: 'draft' } },
    );
    if (count === 0) {
      await this.findOne(id);
      throw this.locked();
    }
    return { id };
  }

  async activate(id: number, reviewed: boolean, user_id: number | null) {
    const version = await this.findOne(id);
    if (version.status === 'active') return version;
    if (!reviewed) {
      throw invalid('Confirma que ya lo validaste con el contador.');
    }
    const blocker = await this.activationBlocker(version);
    if (blocker) throw invalid(blocker);

    // Solo se activa lo que se acaba de revisar: si otra persona editó el
    // borrador entretanto, sus valores ya no coinciden.
    const { count } = await this.globalPrisma.official_fiscal_versions.updateMany(
      {
        where: {
          id,
          status: 'draft',
          effective_from: version.effective_from,
          data: { equals: version.data as Prisma.InputJsonValue },
        },
        data: {
          status: 'active',
          needs_review: false,
          updated_by: user_id,
          updated_at: new Date(),
        },
      },
    );
    if (count === 0) {
      throw invalid('Alguien cambió este borrador. Vuelve a revisarlo.');
    }
    return this.findOne(id);
  }

  /**
   * Retira la versión vigente que salió con un error: deja de regir ya y vuelve
   * a borrador, con su misma fecha, para corregirla. Los documentos calculados
   * guardan su propia tarifa y no cambian. Queda «por validar», así que no se
   * reactiva en lote, y el motivo y los valores anteriores quedan registrados.
   */
  async withdraw(id: number, reason: string, user_id: number | null) {
    const version = await this.findOne(id);
    const today = colombiaToday();
    const effective_from = dateOnly(version.effective_from);
    if (version.status !== 'active' || effective_from > today) {
      throw invalid('Solo se retira una versión vigente.');
    }
    const newer = await this.globalPrisma.official_fiscal_versions.findFirst({
      where: {
        kind: version.kind,
        code: version.code,
        status: 'active',
        effective_from: { gt: version.effective_from, lte: toDate(today) },
      },
    });
    if (newer) throw invalid('Solo se retira una versión vigente.');

    const trace = `Retirada el ${today}: ${reason}`;
    const { count } = await this.globalPrisma.official_fiscal_versions.updateMany(
      {
        where: { id, status: 'active' },
        data: {
          status: 'draft',
          needs_review: true,
          notes: version.notes ? `${version.notes}\n${trace}` : trace,
          updated_by: user_id,
          updated_at: new Date(),
        },
      },
    );
    if (count === 0) throw invalid('Alguien ya la retiró.');
    await this.audit.log({
      userId: user_id ?? undefined,
      action: 'OFFICIAL_FISCAL_WITHDRAWN',
      resource: AuditResource.TAXES,
      resourceId: id,
      oldValues: {
        kind: version.kind,
        code: version.code,
        name: version.name,
        data: version.data,
        effective_from,
        status: version.status,
      },
      newValues: { status: 'draft' },
      metadata: { reason },
    });
    return this.findOne(id);
  }

  /** Activa de una vez los borradores de un tipo que no tienen dudas. */
  async activateConfirmed(
    kind: OfficialFiscalKind,
    reviewed: boolean,
    user_id: number | null,
  ) {
    if (!reviewed) {
      throw invalid('Confirma que ya los validaste con el contador.');
    }
    const drafts = await this.globalPrisma.official_fiscal_versions.findMany({
      where: { kind, status: 'draft', needs_review: false },
      orderBy: { effective_from: 'asc' },
    });
    const skipped: Array<{ id: number; name: string; reason: string }> = [];
    let activated = 0;
    for (const draft of drafts) {
      try {
        await this.activate(draft.id, true, user_id);
        activated += 1;
      } catch (error) {
        if (!(error instanceof VendixHttpException)) throw error;
        skipped.push({ id: draft.id, name: draft.name, reason: error.message });
      }
    }
    return { activated, skipped };
  }

  private async findOne(id: number): Promise<official_fiscal_versions> {
    const row = await this.globalPrisma.official_fiscal_versions.findUnique({
      where: { id },
    });
    if (!row) {
      throw new VendixHttpException(ErrorCodes.OFFICIAL_FISCAL_NOT_FOUND);
    }
    return row;
  }

  private editableWhere(id: number): Prisma.official_fiscal_versionsWhereInput {
    return {
      id,
      OR: [
        { status: 'draft' },
        { effective_from: { gt: toDate(colombiaToday()) } },
      ],
    };
  }

  private assertEditable(row: official_fiscal_versions): void {
    if (
      row.status === 'active' &&
      dateOnly(row.effective_from) <= colombiaToday()
    ) {
      throw this.locked();
    }
  }

  private locked(): VendixHttpException {
    return new VendixHttpException(ErrorCodes.OFFICIAL_FISCAL_LOCKED);
  }

  private parseDate(value: string): Date {
    const date = toDate(value);
    if (Number.isNaN(date.getTime()) || dateOnly(date) !== value) {
      throw invalid('Esa fecha de inicio no existe.');
    }
    return date;
  }

  private parseData(
    kind: OfficialFiscalKind,
    raw: unknown,
  ): Prisma.InputJsonObject {
    const { data, error } = parseOfficialFiscalData(kind, raw);
    if (!data) throw invalid(error ?? 'Revisa los valores.');
    return data as unknown as Prisma.InputJsonObject;
  }

  /**
   * Una versión nueva cambia valores, no de qué trata el código: las
   * organizaciones que lo siguen aceptaron ese concepto y no otro.
   */
  private async assertConsistent(
    kind: OfficialFiscalKind,
    code: string,
    data: Prisma.InputJsonObject,
    except_id?: number,
  ): Promise<void> {
    if (kind === 'salary_table' && code !== SALARY_TABLE_CODE) {
      throw invalid(`La tabla de salarios usa el código ${SALARY_TABLE_CODE}.`);
    }
    if (kind === 'product_category') {
      const { tax_rate_code } = data as unknown as OfficialProductCategoryData;
      const rate = await this.globalPrisma.official_fiscal_versions.findFirst({
        where: { kind: 'tax_rate', code: tax_rate_code },
      });
      if (!rate) throw invalid(`No existe la tarifa oficial ${tax_rate_code}.`);
    }
    if (kind !== 'withholding') return;

    const sibling = await this.globalPrisma.official_fiscal_versions.findFirst({
      where: { kind, code, ...(except_id ? { id: { not: except_id } } : {}) },
    });
    if (!sibling) return;
    const before = sibling.data as unknown as OfficialWithholdingData;
    const after = data as unknown as OfficialWithholdingData;
    if (
      before.withholding_type !== after.withholding_type ||
      before.applies_to !== after.applies_to ||
      before.supplier_type_filter !== after.supplier_type_filter
    ) {
      throw invalid(
        'Las versiones de un concepto comparten impuesto, operación y tipo de proveedor. Para otra operación crea un concepto con otro código.',
      );
    }
  }

  private async activationBlocker(
    version: official_fiscal_versions,
  ): Promise<string | null> {
    if (!version.source_ref || !version.source_url) {
      return 'Escribe la norma y el enlace oficial antes de activarla.';
    }
    const kind = version.kind as OfficialFiscalKind;
    if (!OFFICIAL_FISCAL_KINDS.includes(kind)) return 'Tipo desconocido.';
    const { data, error } = parseOfficialFiscalData(kind, version.data);
    if (!data) return error ?? 'Revisa los valores.';
    if (kind !== 'product_category') return null;

    const { tax_rate_code } = data as OfficialProductCategoryData;
    const rate = await this.globalPrisma.official_fiscal_versions.findFirst({
      where: {
        kind: 'tax_rate',
        code: tax_rate_code,
        status: 'active',
        effective_from: { lte: version.effective_from },
      },
    });
    return rate
      ? null
      : `Activa primero la tarifa ${tax_rate_code}, vigente en esa fecha.`;
  }

  private asDuplicate(error: unknown): unknown {
    return (error as { code?: string })?.code === 'P2002'
      ? new VendixHttpException(ErrorCodes.OFFICIAL_FISCAL_EXISTS)
      : error;
  }
}
