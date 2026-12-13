import { Injectable } from '@nestjs/common';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import {
  CreateTaxCategoryDto,
  UpdateTaxCategoryDto,
  TaxCategoryQueryDto,
  TaxFiscalType,
} from '../../store/taxes/dto';
import {
  buildCategoryUpdateData,
  buildRateUpdateData,
  computeTaxStats,
  archiveFilter,
} from '../../store/taxes/utils/tax-category-persistence.util';
import {
  assertSalesTaxType,
  isWithholdingTaxType,
  salesTaxTypeWhere,
  LEGACY_WITHHOLDING_NAME_CONFLICT_MESSAGE,
} from '../../store/taxes/utils/sales-tax-type.util';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  FiscalScopeService,
  OrganizationFiscalScope,
} from '@common/services/fiscal-scope.service';

/** Name clash with a visible category of the same scope. */
const NAME_CONFLICT_MESSAGE =
  'Ya existe una categoría con ese nombre. Usa otro nombre para el impuesto de venta.';

/**
 * Organization-level twin of the store TaxesService.
 *
 * Since the `add_organization_id_to_tax_categories` migration, the
 * `tax_categories` table carries an `organization_id` column with a
 * CHECK constraint enforcing that exactly one of (store_id, organization_id)
 * is set. Org-level tax categories are stored with
 * `organization_id = <ctx.organization_id>` and `store_id = NULL`.
 *
 * `findAll` returns org-scoped rows only (organization_id matches).
 * Per-store rows belonging to stores of the org are managed by the
 * store-level service, not this one.
 */
@Injectable()
export class OrgTaxesService {
  constructor(
    private readonly prisma: OrganizationPrismaService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  private requireOrganizationId(): number {
    const context = RequestContextService.getContext();
    if (!context || typeof context.organization_id !== 'number') {
      throw new VendixHttpException(
        ErrorCodes.ORG_CONTEXT_001,
        'Falta el contexto de la organización. Vuelve a iniciar sesión e inténtalo de nuevo.',
      );
    }
    return context.organization_id;
  }

  private async resolveTaxTarget(store_id?: number): Promise<{
    organization_id: number;
    fiscal_scope: OrganizationFiscalScope;
    store_id: number | null;
  }> {
    const organization_id = this.requireOrganizationId();
    const fiscal_scope =
      await this.fiscalScope.requireFiscalScope(organization_id);

    if (fiscal_scope === 'ORGANIZATION') {
      return { organization_id, fiscal_scope, store_id: null };
    }

    if (store_id) {
      const store = await this.prisma.withoutScope().stores.findFirst({
        where: { id: store_id, organization_id, is_active: true },
        select: { id: true },
      });
      if (!store) {
        throw new VendixHttpException(ErrorCodes.TAX_STORE_NOT_IN_ORGANIZATION_001);
      }
      return { organization_id, fiscal_scope, store_id: store.id };
    }

    const stores = await this.prisma.withoutScope().stores.findMany({
      where: { organization_id, is_active: true },
      select: { id: true },
      take: 2,
    });
    if (stores.length === 1) {
      return { organization_id, fiscal_scope, store_id: stores[0].id };
    }

    throw new VendixHttpException(ErrorCodes.TAX_STORE_REQUIRED_001);
  }

  async create(dto: CreateTaxCategoryDto, _user: any) {
    // A3/A5: withholdings are not sales taxes.
    assertSalesTaxType(dto.tax_type);
    const target = await this.resolveTaxTarget(dto.store_id);
    const is_inclusive = dto.is_inclusive ?? false;

    // H4: the DB forbids two categories with the same name in a scope; a hidden
    // legacy withholding must yield a clear error, never a raw unique violation.
    const legacy = await this.prisma.withoutScope().tax_categories.findFirst({
      where: target.store_id
        ? { name: dto.name, store_id: target.store_id }
        : { name: dto.name, organization_id: target.organization_id, store_id: null },
      select: { id: true, tax_type: true },
    });
    if (legacy) {
      // Same text as the store service when the clash is a hidden legacy
      // withholding; a visible sales tax with that name gets the generic one.
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        isWithholdingTaxType(legacy.tax_type)
          ? LEGACY_WITHHOLDING_NAME_CONFLICT_MESSAGE
          : NAME_CONFLICT_MESSAGE,
      );
    }

    try {
      return await this.createCategory(dto, target, is_inclusive);
    } catch (error) {
      // The findFirst + create pair is not atomic: a concurrent create with the
      // same name hits the unique index. Answer with the same 409 as above.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          NAME_CONFLICT_MESSAGE,
        );
      }
      throw error;
    }
  }

  private createCategory(
    dto: CreateTaxCategoryDto,
    target: { store_id: number | null; organization_id: number },
    is_inclusive: boolean,
  ) {
    return this.prisma.withoutScope().tax_categories.create({
      data: {
        name: dto.name,
        description: dto.description,
        tax_type: dto.tax_type ?? TaxFiscalType.IVA,
        is_inclusive,
        organization_id: target.store_id ? null : target.organization_id,
        store_id: target.store_id,
        tax_rates: {
          create: {
            name: dto.name,
            rate: Number(dto.rate) / 100,
            store_id: target.store_id,
            is_compound: dto.is_compound || false,
            priority: dto.sort_order || 0,
            is_inclusive,
          },
        },
      },
      include: { tax_rates: true },
    });
  }

  async findAll(query: TaxCategoryQueryDto) {
    const target = await this.resolveTaxTarget(query.store_id);
    const { page = 1, limit = 10, search, status } = query;
    const skip = (page - 1) * limit;
    // A4: legacy withholding categories are kept but no longer listed.
    const where: any = target.store_id
      ? {
          store_id: target.store_id,
          ...archiveFilter(status),
          AND: [salesTaxTypeWhere()],
        }
      : {
          organization_id: target.organization_id,
          store_id: null,
          ...archiveFilter(status),
          AND: [salesTaxTypeWhere()],
        };

    if (search) {
      where.name = { contains: search, mode: 'insensitive' };
    }

    const [taxCategories, total] = await Promise.all([
      this.prisma.withoutScope().tax_categories.findMany({
        where,
        skip,
        take: limit,
        include: { tax_rates: true },
      }),
      this.prisma.withoutScope().tax_categories.count({ where }),
    ]);

    return {
      data: taxCategories,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /** KPI counts over every category of the target scope, not one page. */
  async getStats(store_id?: number) {
    const target = await this.resolveTaxTarget(store_id);
    const where = target.store_id
      ? { store_id: target.store_id, AND: [salesTaxTypeWhere()] }
      : {
          organization_id: target.organization_id,
          store_id: null,
          AND: [salesTaxTypeWhere()],
        };
    const categories = await this.prisma
      .withoutScope()
      .tax_categories.findMany({ where, include: { tax_rates: true } });
    return computeTaxStats(categories);
  }

  async findOne(id: number, _user: any) {
    const organization_id = this.requireOrganizationId();
    const storeIds = await this.prisma.withoutScope().stores.findMany({
      where: { organization_id, is_active: true },
      select: { id: true },
    });
    const taxCategory = await this.prisma.withoutScope().tax_categories.findFirst({
      where: {
        id,
        OR: [
          { organization_id, store_id: null },
          { store_id: { in: storeIds.map((store) => store.id) } },
        ],
      },
      include: { tax_rates: true },
    });
    if (!taxCategory) throw new VendixHttpException(ErrorCodes.CAT_FIND_001);

    return taxCategory;
  }

  async update(id: number, dto: UpdateTaxCategoryDto, user: any) {
    const current = await this.findOne(id, user);
    assertSalesTaxType(dto.tax_type, current.tax_type);

    // Same mapping as the store service: tax_type and is_inclusive on the
    // category, percentage / is_inclusive on the rate (kept in sync).
    const updated = await this.prisma.withoutScope().tax_categories.update({
      where: { id },
      data: buildCategoryUpdateData(dto) as Prisma.tax_categoriesUpdateInput,
      include: { tax_rates: true },
    });

    const rateData = buildRateUpdateData(dto);

    if (Object.keys(rateData).length > 0) {
      await this.prisma.withoutScope().tax_rates.updateMany({
        where: { tax_category_id: id },
        data: rateData,
      });
      return this.findOne(id, user);
    }

    return updated;
  }

  /** FQ5 (RQ5.8 · I-08): «Archivar» no borra; se puede restaurar. */
  async remove(id: number, user: any) {
    await this.findOne(id, user);
    return this.prisma.withoutScope().tax_categories.update({
      where: { id },
      data: { archived_at: new Date() },
      include: { tax_rates: true },
    });
  }

  /** FQ5 (RQ5.8): devuelve una categoría archivada al catálogo activo. */
  async restore(id: number, user: any) {
    await this.findOne(id, user);
    return this.prisma.withoutScope().tax_categories.update({
      where: { id },
      data: { archived_at: null },
      include: { tax_rates: true },
    });
  }
}
