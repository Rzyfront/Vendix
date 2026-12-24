import { Injectable } from '@nestjs/common';

import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';

import { WithholdingTaxService as StoreWithholdingTaxService } from '../../store/withholding-tax/withholding-tax.service';
import {
  CreateWithholdingConceptDto,
  UpdateWithholdingConceptDto,
  CalculateWithholdingDto,
  CalculationsQueryDto,
  LateWithholdingsQueryDto,
} from '../../store/withholding-tax/dto';
import {
  LateWithholdingService,
  LateWithholdingView,
} from '../../store/withholding-tax/late-withholding.service';

import { OrgAccountingScopeService } from '../accounting/org-accounting-scope.service';

/** QUI-1142 — retención tardía vista desde la organización: con su tienda. */
export interface OrgLateWithholdingView extends LateWithholdingView {
  store_id: number;
  store_name: string;
}

/**
 * Org-native withholding-tax (retenciones).
 *
 * Mirrors `/api/store/withholding-tax` so the ORG_ADMIN frontend can
 * read/write under its own domain without duplicating business logic.
 *
 * The underlying models (`withholding_concepts`, `uvt_values`,
 * `withholding_calculations`) are organization-scoped (filtered by
 * `organization_id`, fiscally pinned by `accounting_entity_id`). The
 * store-side `WithholdingTaxService` resolves the correct accounting entity
 * from `RequestContext` via `FiscalScopeService.resolveAccountingEntityForFiscal`:
 *
 *  - fiscal_scope=ORGANIZATION → the resolver returns the single consolidated
 *    org entity regardless of the pinned store, so delegating through a pivot
 *    store yields consolidated reads/writes against the ORG entity.
 *  - fiscal_scope=STORE → caller targets a store; the resolver returns that
 *    store's fiscal entity.
 *
 * In both cases we delegate to the existing store-side service by pinning a
 * store into `RequestContext` (`runWithStoreContext`), preserving the single
 * source of truth for withholding rules.
 */
@Injectable()
export class OrgWithholdingTaxService {
  constructor(
    private readonly fiscalScope: FiscalScopeService,
    private readonly orgScope: OrgAccountingScopeService,
    private readonly storeWithholdingTax: StoreWithholdingTaxService,
    private readonly lateWithholding: LateWithholdingService,
    private readonly orgPrisma: OrganizationPrismaService,
  ) {}

  // ===== Concepts =====

  async findAllConcepts(store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.findAllConcepts(),
    );
  }

  async createConcept(dto: CreateWithholdingConceptDto, store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.createConcept(dto),
    );
  }

  async updateConcept(
    id: number,
    dto: UpdateWithholdingConceptDto,
    store_id_filter?: number,
  ) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.updateConcept(id, dto),
    );
  }

  async deactivateConcept(id: number, store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.deactivateConcept(id),
    );
  }

  // ===== Tabla oficial (QUI-1208) =====

  async findOfficialConcepts(store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.findOfficialConcepts(),
    );
  }

  async followOfficialConcept(
    official_code: string,
    concept_id: number | undefined,
    store_id_filter?: number,
  ) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.followOfficialConcept(official_code, concept_id),
    );
  }

  async unfollowOfficialConcept(id: number, store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.unfollowOfficialConcept(id),
    );
  }

  // ===== UVT Values =====

  async findAllUvt(store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.findAllUvt(),
    );
  }

  async createUvt(
    data: { year: number; value_cop: number },
    store_id_filter?: number,
  ) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.createUvt(data),
    );
  }

  async removeUvt(year: number, store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.removeUvt(year),
    );
  }

  // ===== Calculate =====

  async calculateWithholding(dto: CalculateWithholdingDto, store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () =>
        this.storeWithholdingTax.calculateWithholding(
          dto.amount,
          dto.concept_code,
          dto.supplier_type,
        ),
    );
  }

  // ===== Calculations audit + art. 381 certificate (practiced only) =====

  async findAllCalculations(
    query: CalculationsQueryDto,
    store_id_filter?: number,
  ) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.findAllCalculations(query),
    );
  }

  async generateCertificate(
    supplier_id: number,
    year: number,
    store_id_filter?: number,
  ) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.generateCertificate(supplier_id, year),
    );
  }

  // ===== Retención tardía (QUI-1142) =====

  /**
   * Todas las retenciones tardías de la organización, cada una con su tienda.
   *
   * Desde una tienda, `late_withholdings` solo trae las de esa tienda
   * (`storeVisibilityWhere`). Por eso aquí se recorre CADA tienda de la
   * organización en su propio contexto hijo y se reúne el resultado: sin
   * duplicados y con la misma regla de negocio de la tienda (saldo de la
   * compra, monto estimado y acciones). Incluye las tiendas inactivas: su
   * retención pendiente sigue siendo de la organización. Solo lectura: la
   * decisión la toma la tienda dueña de la compra.
   */
  async listLateWithholdings(
    query: LateWithholdingsQueryDto,
    store_id_filter?: number,
  ): Promise<OrgLateWithholdingView[]> {
    if (store_id_filter != null) {
      await this.orgScope.assertStoreInOrg(store_id_filter);
    }
    const stores: Array<{ id: number; name: string }> =
      await this.orgPrisma.stores.findMany({
        where: store_id_filter != null ? { id: store_id_filter } : {},
        select: { id: true, name: true },
        orderBy: { id: 'asc' },
      });

    // De a una tienda: cada `list()` hace varias consultas por fila (saldo de
    // la compra y cálculo estimado); en paralelo sobre todas las tiendas
    // saturaría el pool de Prisma. Si una tienda falla, falla la consulta
    // entera: devolver una lista parcial ocultaría pendientes fiscales.
    const rows: OrgLateWithholdingView[] = [];
    for (const store of stores) {
      const store_rows = await OrgAccountingScopeService.runInChildStoreContext(
        store.id,
        () => this.lateWithholding.list(query),
      );
      for (const row of store_rows) {
        rows.push({ ...row, store_id: store.id, store_name: store.name });
      }
    }

    return rows.sort(
      (a, b) =>
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime() ||
        b.id - a.id,
    );
  }

  // ===== Stats =====

  async getStats(store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeWithholdingTax.getStats(),
    );
  }

  /**
   * Pick any active store of the current org as a pivot when delegating in
   * ORGANIZATION fiscal mode. The store-side service always inspects
   * `RequestContext`, but the accounting_entity it resolves comes from
   * `fiscal_scope`; when that is `ORGANIZATION` the resolved entity is the
   * consolidated ORG one regardless of the pinned pivot store, so the result
   * is consolidated. Throws when the org has no active stores.
   */
  private async pickPivotStoreId(): Promise<number> {
    const storeIds = await this.orgScope.getStoreIdsForOrg();
    if (storeIds.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.STORE_CONTEXT_001,
        'Organization has no active stores',
      );
    }
    return storeIds[0];
  }
}
