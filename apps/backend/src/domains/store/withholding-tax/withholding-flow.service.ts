import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import {
  localDateString,
  localYear,
  resolveStoreTimezoneOrDefault,
} from '@common/utils/store-timezone.util';
import { startRead } from '@common/utils/start-read.util';
import { civilDateForYear } from '@common/services/official-fiscal-resolver';
import { WithholdingResolverService } from './withholding-resolver.service';
import { WithholdingCalculatorService } from './withholding-calculator.service';
import { isLaborWithholdingConcept } from './labor-withholding-concept.util';
import {
  deriveCounterpartyType,
  isSimpleRegime,
} from './withholding-classification.util';
import type {
  OperationFallback,
  TenantFiscalProfile,
  WithholdingSharedReads,
} from './withholding-resolver.service';
import {
  WithholdingLine,
  WithholdingRoleValue,
} from 'src/common/interfaces/withholding-breakdown.interface';

/**
 * Cliente Prisma mínimo que la cadena de retenciones necesita, para poder pasarle
 * el `tx` de una transacción en curso.
 *
 * Por qué existe: sin él, cada método sale por `this.prisma`, o sea por OTRA
 * conexión del pool. Llamado desde dentro de un `$transaction` eso toma una
 * segunda conexión mientras la primera sostiene locks — con 10 conexiones
 * (`base-prisma.service.ts:18` crea `new Pool(...)` sin `max`) y suficientes
 * cobros concurrentes, el pool se agota y ninguna transacción avanza. Y peor:
 * `persistWithholdingLines` ESCRIBÍA fuera de la transacción, así que un fallo
 * posterior revertía la venta y dejaba las filas de `withholding_calculations`
 * huérfanas.
 *
 * Seguridad multi-tenant: el `tx` sale del `baseClient`
 * (`base-prisma.service.ts:43-45`), NO del `scoped_client`, así que no lleva el
 * scoping de la extensión. No se pierde aislamiento porque las seis lecturas de
 * esta cadena ya filtran explícitamente por `organization_id`/`store_id` — es
 * intencional y está documentado en cada una.
 */
export interface WithholdingDbClient {
  /** Lo consume `FiscalScopeService.requireFiscalScope`, al que se le reenvía. */
  organizations: { findUnique: (args: any) => any };
  users: { findFirst: (args: any) => any };
  suppliers: { findFirst: (args: any) => any };
  store_settings: { findFirst: (args: any) => any };
  organization_settings: { findFirst: (args: any) => any };
  uvt_values: { findMany: (args: any) => any };
  official_uvt_values: { findFirst: (args: any) => any };
  withholding_concepts: { findMany: (args: any) => any };
  official_fiscal_versions: { findMany: (args: any) => any };
  withholding_calculations: { createMany: (args: any) => any };
}

/** Lo que comparten los grupos (bienes y servicios) de UNA venta. */
interface SufferedSharedReads extends WithholdingSharedReads {
  customer?: Promise<{
    is_withholding_agent: boolean;
    tax_regime: string | null;
    person_type: string | null;
  } | null>;
  context?: Promise<{
    year: number;
    on_date: string;
    tenant: TenantFiscalProfile;
  }>;
}

/**
 * Shape returned by both resolve* methods so the FLOW layer (invoice-flow /
 * payments) gets everything it needs to persist + emit the accounting event in
 * one pass: the resolved lines, the UVT used (for the calculation record), and
 * the derived counterparty type (for the calculation record / reporting).
 */
export interface WithholdingResolution {
  lines: WithholdingLine[];
  uvt_value_used: number;
  counterparty_type: string | null;
  /**
   * Solo con `with_review`: honorarios o arriendos activos que también servían
   * para los servicios de esta compra y no se aplicaron.
   */
  review_concepts?: string[];
  /**
   * Solo con `with_review`: la mercancía va sin retefuente porque la organización
   * tiene otros conceptos, pero ninguno de «Compras» para este proveedor.
   */
  missing_purchase_concept?: boolean;
}

/**
 * Persisted-context for a batch of withholding lines. `supplier_id` is only
 * written for role='practiced' (Caso 1, we withhold a supplier); `customer_id`
 * is only written for role='suffered' (Caso 2, a customer withholds us).
 *
 * `role='self'` (Caso 3, autorretención) NO escribe ninguna de las dos: la
 * autorretención no tiene contraparte, y apuntar al cliente de la venta que la
 * originó haría creer que ese cliente retuvo algo. Queda atada al documento por
 * `invoice_id`, que es lo único cierto.
 */
export interface PersistWithholdingContext {
  organization_id: number;
  store_id?: number | null;
  accounting_entity_id?: number | null;
  invoice_id?: number | null;
  /**
   * Orden que originó la retención (PR #858 hallazgo 2). Los cobros
   * (`flow/pay`, POS) persisten la sufrida con `invoice_id: null` y este
   * `order_id`; al aceptarse la factura de esa orden, `invoice-flow` ENLAZA
   * esas filas (les pone `invoice_id`) en vez de insertar otras.
   */
  order_id?: number | null;
  /**
   * R9 · DT-76 — compra sobre la que se practicó una retención tardía. La
   * pareja (compra, concepto) es única: con este campo la escritura omite los
   * conceptos que esa compra ya tiene (`skipDuplicates`) en vez de duplicarlos.
   */
  purchase_order_id?: number | null;
  supplier_id?: number | null;
  customer_id?: number | null;
  role: WithholdingRoleValue;
  counterparty_type?: string | null;
  uvt_value_used: number;
  year?: number;
  lines: WithholdingLine[];
  /**
   * La nota de ajuste devuelve lo retenido: las filas van en negativo, así la
   * declaración y el certificado del proveedor suman solo lo que quedó vigente.
   */
  reversal?: boolean;
  /**
   * Cliente de la transacción en curso. Pasarlo cuando el llamador ya está dentro
   * de un `$transaction`: las filas deben nacer y morir con la operación que las
   * originó. Sin él la escritura queda fuera de la transacción y un rollback
   * posterior deja retenciones sin venta.
   */
  client?: WithholdingDbClient;
}

const roundMoney = (value: number): number =>
  Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * Una línea/renglón de la venta, tal como cada llamador la tiene a mano: apenas
 * lo necesario para decidir el grupo (bien vs servicio) y aportar su base/IVA
 * al grupo. NO es `EvaluableConcept` — es el dato de la VENTA, no del catálogo
 * de conceptos. Consumido por `resolveSufferedByOperation`.
 */
export interface SufferedOperationItem {
  /**
   * `physical` | `service` | `prepared` | `custom` | `null` | cualquier otro
   * valor sin clasificar. Sólo `'service'` va al grupo `service`; todo lo
   * demás (bienes, `prepared`, sin producto/tipo determinable) va a
   * `purchase` — decisión del dueño (2026-09-26).
   */
  product_type?: string | null;
  /** Base neta (subtotal) atribuible a esta línea. */
  base: number;
  /** IVA atribuible a esta línea (reteIVA del grupo se calcula sobre esto). */
  ivaAmount?: number;
}

/** Concepto que la vista previa de la compra revisa para avisar. */
interface ReviewableConcept {
  id: number;
  name: string;
  applies_to: string;
}

/** Parte de una compra que se retiene como una sola operación. */
export interface PracticedOperation {
  appliesTo: 'purchase' | 'service';
  base: number;
  ivaAmount: number;
  fallback: OperationFallback;
}

const ANY_OPERATION = [['purchase', 'service', 'rent', 'fees', 'other']];

/**
 * QUI-1208 — separa una compra en bienes y servicios, con la misma regla que la
 * venta (solo `service` es servicio). Sin esto competían todos los conceptos y
 * la mercancía podía salir con la tarifa de arriendo u honorarios.
 *
 * Las líneas dan la proporción y los grupos suman exactamente `base` e
 * `ivaAmount`, que ya traen el descuento general.
 *
 * ReteIVA y reteICA suelen ser un solo concepto para todo: si no hay uno de la
 * operación, siguen con el que exista. La retefuente depende de la compra:
 * - Servicio: un honorario o un arriendo también es una línea `service`, así que
 *   sin concepto de «Servicios» usa el de honorarios o arriendo, y si no «Otros».
 * - Mercancía: solo «Compras»; nunca la tarifa de un servicio.
 * - Ninguna línea de bienes dice qué se compró (escrita a mano): el que exista.
 */
export function splitPracticedOperations(params: {
  base: number;
  ivaAmount?: number;
  items: SufferedOperationItem[];
}): PracticedOperation[] {
  const base = Number(params.base) || 0;
  const ivaAmount = Number(params.ivaAmount) || 0;
  const { items } = params;
  const isService = (item: SufferedOperationItem) =>
    item.product_type === 'service';
  const share = (value: (item: SufferedOperationItem) => number): number => {
    const sum = (rows: SufferedOperationItem[]) =>
      rows.reduce((acc, item) => acc + Math.max(value(item) || 0, 0), 0);
    const total = sum(items);
    return total > 0 ? sum(items.filter(isService)) / total : 0;
  };

  const common: OperationFallback = {
    reteiva: ANY_OPERATION,
    reteica: ANY_OPERATION,
  };
  const service_fallback: OperationFallback = {
    ...common,
    retefuente: [['fees', 'rent'], ['other']],
  };
  if (items.length > 0 && items.every(isService)) {
    return [
      { appliesTo: 'service', base, ivaAmount, fallback: service_fallback },
    ];
  }

  const service_base = roundMoney(base * share((i) => Number(i.base)));
  const service_iva = roundMoney(ivaAmount * share((i) => Number(i.ivaAmount)));
  const goods: PracticedOperation = {
    appliesTo: 'purchase',
    base: roundMoney(base - service_base),
    ivaAmount: roundMoney(ivaAmount - service_iva),
    fallback: items.some((item) => item.product_type && !isService(item))
      ? common
      : { ...common, retefuente: ANY_OPERATION },
  };
  if (service_base <= 0) return [{ ...goods, ivaAmount }];
  return [
    goods,
    {
      appliesTo: 'service',
      base: service_base,
      ivaAmount: service_iva,
      fallback: service_fallback,
    },
  ];
}

/**
 * FLOW-layer orchestrator for Colombian withholdings (Block C).
 *
 * The deterministic legal core lives in {@link WithholdingResolverService}; this
 * service is the thin shared adapter the invoice/payment flow consumes to:
 *   1. assemble the fiscal profiles (tenant + counterparty),
 *   2. delegate resolution to the resolver,
 *   3. persist the resulting `withholding_calculations` rows.
 *
 * Zero-regression contract: when the tenant is NOT a withholding agent (default
 * `is_withholding_agent=false`) or there is no counterparty, every resolve*
 * method returns `lines: []` and never throws — the sale/purchase flow proceeds
 * unchanged. A missing UVT for the year is swallowed (lines:[], uvt 0) for the
 * same reason: withholding is an add-on, never a blocker.
 */
@Injectable()
export class WithholdingFlowService {
  private readonly logger = new Logger(WithholdingFlowService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly resolver: WithholdingResolverService,
    private readonly calculator: WithholdingCalculatorService,
  ) {}

  /**
   * Reads the tenant fiscal snapshot (withholding role flags + tax_regime) for a
   * given organization/store.
   *
   * Implementation note: we deliberately do NOT call
   * `SettingsService.getFiscalData()` here. That method reads the request's
   * AsyncLocalStorage context (no parameters) and throws `STORE_CONTEXT_001`
   * when no `store_id` is present — which would break the zero-regression
   * contract for purchase/POP flows that legitimately run org-scoped. There is
   * also no module cycle to avoid (SettingsModule does not import
   * withholding-tax), so the choice is driven by the parameterized,
   * never-throw requirement rather than by a circular dependency.
   *
   * Instead we read the `fiscal_data` JSON directly via the scoped Prisma
   * service for the *passed* organization/store, honoring fiscal scope:
   *   - fiscal_scope=ORGANIZATION → read `organization_settings`.
   *   - fiscal_scope=STORE        → read `store_settings` (falling back to the
   *     organization's fiscal_data when the store has not captured its own).
   * Any failure degrades gracefully to an empty (non-agent) profile.
   */
  private async getTenantFiscalProfile(
    organization_id: number,
    store_id?: number | null,
    client?: WithholdingDbClient,
  ): Promise<TenantFiscalProfile> {
    const empty: TenantFiscalProfile = {
      is_withholding_agent: false,
      is_self_withholder: false,
      tax_regime: null,
    };

    try {
      let fiscalScope: string | null = null;
      try {
        // `requireFiscalScope` ya acepta el cliente de transacción; pasarlo evita
        // que esta lectura salga por una segunda conexión del pool.
        fiscalScope = await this.fiscalScope.requireFiscalScope(
          organization_id,
          client,
        );
      } catch {
        // Org not resolvable / no fiscal scope → treat as STORE-style read.
        fiscalScope = null;
      }

      // Org-consolidated identity lives on organization_settings.
      if (fiscalScope === 'ORGANIZATION' || !store_id) {
        const orgFiscal = await this.readOrgFiscalData(organization_id, client);
        if (orgFiscal) return this.mapTenantProfile(orgFiscal);
        // No store_id and no org fiscal_data → empty profile.
        if (!store_id) return empty;
      }

      // Store-level identity lives on store_settings; fall back to org-level
      // fiscal_data when the store has not captured its own flags.
      const storeFiscal = await this.readStoreFiscalData(store_id!, client);
      if (storeFiscal && this.hasWithholdingFlags(storeFiscal)) {
        return this.mapTenantProfile(storeFiscal);
      }

      const orgFiscal = await this.readOrgFiscalData(organization_id, client);
      if (orgFiscal) return this.mapTenantProfile(orgFiscal);

      return storeFiscal ? this.mapTenantProfile(storeFiscal) : empty;
    } catch (error) {
      this.logger.warn(
        `getTenantFiscalProfile failed (org=${organization_id}, store=${store_id ?? 'null'}); defaulting to non-agent: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return empty;
    }
  }

  /**
   * QUI-1208 — la tienda se autorretiene renta en sus ventas. Mismas puertas
   * del caso `self` de `evaluate`: autorretenedora y fuera del régimen simple.
   */
  async selfWithholdsIncomeTax(
    organization_id: number,
    store_id?: number | null,
  ): Promise<boolean> {
    const tenant = await this.getTenantFiscalProfile(organization_id, store_id);
    return tenant.is_self_withholder === true && !isSimpleRegime(tenant.tax_regime);
  }

  /** True when the fiscal_data carries at least one withholding role flag. */
  private hasWithholdingFlags(fiscal: Record<string, unknown>): boolean {
    return (
      fiscal.is_withholding_agent !== undefined ||
      fiscal.is_self_withholder !== undefined
    );
  }

  /** Maps a raw `fiscal_data` JSON blob to the resolver tenant profile shape. */
  private mapTenantProfile(
    fiscal: Record<string, unknown>,
  ): TenantFiscalProfile {
    return {
      is_withholding_agent: fiscal.is_withholding_agent === true,
      is_self_withholder: fiscal.is_self_withholder === true,
      tax_regime:
        typeof fiscal.tax_regime === 'string' ? fiscal.tax_regime : null,
    };
  }

  /** Scope-safe read of `store_settings.settings.fiscal_data`. */
  private async readStoreFiscalData(
    store_id: number,
    client?: WithholdingDbClient,
  ): Promise<Record<string, unknown> | null> {
    // findFirst (not findUnique) so the scoped extension can merge the store_id
    // tenant filter without producing an invalid `{ AND: [...] }` WhereUnique.
    // El `store_id` explícito mantiene la lectura tenant-safe también cuando
    // llega un `client` sin scoping (el `tx` de una transacción).
    const row = await (client ?? this.prisma).store_settings.findFirst({
      where: { store_id },
      select: { settings: true },
    });
    return this.extractFiscalData(row?.settings);
  }

  /** Scope-safe read of `organization_settings.settings.fiscal_data`. */
  private async readOrgFiscalData(
    organization_id: number,
    client?: WithholdingDbClient,
  ): Promise<Record<string, unknown> | null> {
    const row = await (client ?? this.prisma).organization_settings.findFirst({
      where: { organization_id },
      select: { settings: true },
    });
    return this.extractFiscalData(row?.settings);
  }

  /** Pulls the `fiscal_data` object out of a settings JSON column. */
  private extractFiscalData(
    settings: Prisma.JsonValue | null | undefined,
  ): Record<string, unknown> | null {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return null;
    }
    const fiscal = (settings as Record<string, unknown>).fiscal_data;
    if (!fiscal || typeof fiscal !== 'object' || Array.isArray(fiscal)) {
      return null;
    }
    return fiscal as Record<string, unknown>;
  }

  /**
   * Hoy en la zona horaria de la tienda, para los llamadores que no pasan el
   * año ni la fecha del documento (cobros). El reloj del servidor está en UTC: el 31 de diciembre
   * desde las 7 p. m. de Colombia ya usaría la UVT del año siguiente. Sin tienda
   * o si la lectura falla, usa la hora de Colombia.
   */
  private async currentCivilDate(
    store_id?: number | null,
    client?: WithholdingDbClient,
  ): Promise<string> {
    return localDateString(new Date(), await this.timezone(store_id, client));
  }

  private async currentCivilYear(
    store_id?: number | null,
    client?: WithholdingDbClient,
  ): Promise<number> {
    return localYear(new Date(), await this.timezone(store_id, client));
  }

  private timezone(
    store_id?: number | null,
    client?: WithholdingDbClient,
  ): Promise<string> {
    return resolveStoreTimezoneOrDefault(
      (client ?? this.prisma) as StorePrismaService,
      store_id,
      (error) =>
        this.logger.warn(
          `No se pudo leer la zona horaria de la tienda ${store_id}; se usa la de Colombia: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
    );
  }

  /**
   * Año (UVT) y fecha civil (versión de la tabla oficial, QUI-1208) del
   * documento. Los cobros no pasan ninguno: es hoy en la zona de la tienda.
   */
  private async documentPeriod(params: {
    year?: number;
    on_date?: string;
    store_id?: number | null;
    client?: WithholdingDbClient;
  }): Promise<{ year: number; on_date: string }> {
    const on_date =
      params.on_date ??
      (params.year
        ? civilDateForYear(params.year)
        : await this.currentCivilDate(params.store_id, params.client));
    return { year: params.year ?? Number(on_date.slice(0, 4)), on_date };
  }

  /**
   * Fecha del documento y perfil fiscal de la tienda. Sin `client` se leen a la
   * vez; con un `tx` van en fila, porque comparten su única conexión.
   */
  private async documentContext(params: {
    organization_id: number;
    store_id?: number | null;
    year?: number;
    on_date?: string;
    client?: WithholdingDbClient;
  }): Promise<{ year: number; on_date: string; tenant: TenantFiscalProfile }> {
    const readTenant = () =>
      this.getTenantFiscalProfile(
        params.organization_id,
        params.store_id ?? null,
        params.client,
      );
    const early_tenant = params.client ? undefined : startRead(readTenant);
    const period = await this.documentPeriod(params);
    return { ...period, tenant: await (early_tenant ?? readTenant()) };
  }

  /** Resolves the UVT for the year, swallowing WHT_UVT_NOT_FOUND → 0. */
  private async safeUvtValue(
    organization_id: number,
    year: number,
    client?: WithholdingDbClient,
    /** La UVT que ya leyó el cálculo de estas mismas líneas. */
    already_read?: Promise<number>,
  ): Promise<number> {
    try {
      if (already_read) return await already_read;
      return await this.calculator.getUvtValue(organization_id, year, client);
    } catch {
      // No UVT configured for the year → withholding cannot be computed, but the
      // flow must not break. Resolver lines already came back []; uvt 0 is fine.
      return 0;
    }
  }

  /**
   * CASO 1 — practiced. The tenant buys from a supplier and may withhold them.
   * Resolves the applicable withholding lines (liabilities, 2365/2367/2368).
   *
   * Returns `lines: []` when there is no supplier (no counterparty → nothing to
   * withhold) or the supplier cannot be found.
   */
  async resolvePracticed(params: {
    organization_id: number;
    store_id?: number | null;
    supplier_id?: number | null;
    base: number;
    ivaAmount?: number;
    /**
     * Líneas de la compra: separan bienes de servicios (ver
     * {@link splitPracticedOperations}). Solo dan la proporción; el valor
     * retenido sale de `base` e `ivaAmount`.
     */
    items: SufferedOperationItem[];
    year?: number;
    /** Fecha civil ('YYYY-MM-DD') del documento; sin ella se deduce de `year`. */
    on_date?: string;
    /** Vista previa: informa qué conceptos conviene revisar. No cambia el valor. */
    with_review?: boolean;
    /** Cliente de la transacción en curso; ver {@link WithholdingDbClient}. */
    client?: WithholdingDbClient;
  }): Promise<WithholdingResolution> {
    if (!params.supplier_id) {
      // No counterparty → we never withhold.
      return { lines: [], uvt_value_used: 0, counterparty_type: null };
    }

    const early_context = params.client
      ? undefined
      : startRead(() => this.documentContext(params));
    // Scoped read; explicit organization_id keeps the query tenant-safe even if
    // the scope context is not fully populated.
    // Sin filtro de `state` a propósito: la retención se calcula sobre la
    // clasificación fiscal que el proveedor tenía al momento del documento, y
    // ese documento sigue existiendo aunque hoy esté inactivo o archivado.
    const supplier = await (params.client ?? this.prisma).suppliers.findFirst({
      where: { id: params.supplier_id, organization_id: params.organization_id },
      select: {
        tax_regime: true,
        person_type: true,
        is_self_withholder: true,
      },
    });

    if (!supplier) {
      return { lines: [], uvt_value_used: 0, counterparty_type: null };
    }

    const { year, on_date, tenant } = await (early_context ??
      this.documentContext(params));
    const shared: WithholdingSharedReads = {};

    const counterparty_type = deriveCounterpartyType(
      supplier.tax_regime,
      supplier.person_type,
    );

    const operations = splitPracticedOperations(params);
    // Secuencial a propósito: `client` suele ser un `tx` interactivo.
    const resolveOperations = async (
      thresholdBase?: number,
    ): Promise<WithholdingLine[][]> => {
      const result: WithholdingLine[][] = [];
      for (const operation of operations) {
        result.push(
          await this.resolver.resolve({
            role: 'practiced',
            organization_id: params.organization_id,
            base: operation.base,
            ivaAmount: operation.ivaAmount,
            year,
            on_date,
            appliesTo: operation.appliesTo,
            fallback: operation.fallback,
            thresholdBase,
            tenant,
            supplier: {
              tax_regime: supplier.tax_regime,
              person_type: supplier.person_type,
              is_self_withholder: supplier.is_self_withholder,
            },
            client: params.client,
            shared,
          }),
        );
      }
      return result;
    };

    let by_operation = await resolveOperations();
    if (operations.length > 1) {
      by_operation = this.shareMinimumBase(
        by_operation,
        await resolveOperations(Number(params.base) || 0),
      );
    }

    const lines: WithholdingLine[] = [];
    for (const resolved of by_operation) {
      for (const line of resolved) {
        // Un mismo concepto (reteIVA) puede cubrir bienes y servicios: una sola
        // línea, porque el cálculo es único por compra y concepto.
        const same = lines.find((l) => l.concept_id === line.concept_id);
        if (same && line.concept_id !== undefined) {
          same.base = roundMoney(same.base + line.base);
          // Sobre la base sumada: sumar dos valores redondeados corre un centavo.
          same.amount = roundMoney(same.base * same.rate);
        } else {
          lines.push({ ...line });
        }
      }
    }

    const uvt_value_used = await this.safeUvtValue(
      params.organization_id,
      year,
      params.client,
      shared.uvt,
    );

    if (!params.with_review) {
      return { lines, uvt_value_used, counterparty_type };
    }

    // Mismas puertas legales de la retefuente practicada (`evaluate`): si no
    // aplica ninguna, no hay concepto que revisar.
    const may_withhold =
      tenant.is_withholding_agent === true &&
      supplier.is_self_withholder !== true &&
      counterparty_type !== 'regimen_simple';
    const usable = may_withhold
      ? await this.usableRetefuenteConcepts(
          params.organization_id,
          counterparty_type,
        )
      : [];
    return {
      lines,
      uvt_value_used,
      counterparty_type,
      review_concepts: params.items.some((i) => i.product_type === 'service')
        ? this.unusedServiceConcepts(usable, lines)
        : [],
      missing_purchase_concept:
        usable.length > 0 &&
        usable.every((c) => c.applies_to !== 'purchase') &&
        params.items.some(
          (i) =>
            i.product_type &&
            i.product_type !== 'service' &&
            Number(i.base) > 0,
        ),
    };
  }

  /**
   * QUI-1208 — base mínima de una compra mixta. Si el mismo concepto cubre los
   * bienes y los servicios (un único reteIVA o reteICA), la operación es la
   * compra completa y rige `whole`. Con un concepto para cada parte, cada una se
   * compara sola y rige `separate`.
   */
  private shareMinimumBase(
    separate: WithholdingLine[][],
    whole: WithholdingLine[][],
  ): WithholdingLine[][] {
    const [first, ...rest] = whole;
    const shared = new Set(
      first
        .filter((line) =>
          rest.every((lines) =>
            lines.some((l) => l.concept_id === line.concept_id),
          ),
        )
        .map((line) => line.withholding_type),
    );
    return separate.map((lines, index) => [
      ...lines.filter((l) => !shared.has(l.withholding_type)),
      ...whole[index].filter((l) => shared.has(l.withholding_type)),
    ]);
  }

  /** Conceptos activos de retefuente que sirven para el tipo de proveedor. */
  private async usableRetefuenteConcepts(
    organization_id: number,
    counterparty_type: string,
  ): Promise<ReviewableConcept[]> {
    const concepts = await this.prisma.withholding_concepts.findMany({
      where: {
        organization_id,
        is_active: true,
        withholding_type: 'retefuente',
      },
      select: {
        id: true,
        code: true,
        name: true,
        applies_to: true,
        supplier_type_filter: true,
      },
      orderBy: { name: 'asc' },
    });
    return concepts.filter(
      (c) =>
        !isLaborWithholdingConcept(c) &&
        (c.supplier_type_filter === 'any' ||
          c.supplier_type_filter === counterparty_type),
    );
  }

  /**
   * QUI-1208 — la compra no dice si un servicio es honorario o arriendo. Rige
   * «Servicios» y, sin él, uno de los otros dos ({@link splitPracticedOperations}).
   * Devuelve los nombres de los que quedaron por fuera, para avisar.
   */
  private unusedServiceConcepts(
    concepts: ReviewableConcept[],
    lines: WithholdingLine[],
  ): string[] {
    const usable = concepts.filter((c) =>
      ['service', 'fees', 'rent'].includes(c.applies_to),
    );
    const operations = new Set<string>(usable.map((c) => c.applies_to));
    if (operations.size < 2) return [];
    const applied = operations.has('service')
      ? 'service'
      : usable.find((c) => lines.some((l) => l.concept_id === c.id))
          ?.applies_to;
    return usable.filter((c) => c.applies_to !== applied).map((c) => c.name);
  }

  /**
   * CASO 2 — suffered. The tenant sells to a customer who, if a withholding
   * agent, withholds the tenant. Resolves the applicable withholding lines
   * (assets, 1355xx).
   *
   * Returns `lines: []` when there is no customer (counter-anonymous B2C sale →
   * never suffered) or the customer cannot be found.
   */
  async resolveSuffered(params: {
    organization_id: number;
    store_id?: number | null;
    customer_id?: number | null;
    base: number;
    ivaAmount?: number;
    appliesTo?: string | string[];
    year?: number;
    /** Fecha civil ('YYYY-MM-DD') del documento; sin ella se deduce de `year`. */
    on_date?: string;
    /** Cliente de la transacción en curso; ver {@link WithholdingDbClient}. */
    client?: WithholdingDbClient;
    /** Lecturas que comparten los grupos de una misma venta. */
    shared?: SufferedSharedReads;
  }): Promise<WithholdingResolution> {
    if (!params.customer_id) {
      // Anonymous / counter B2C sale → a customer can never withhold us.
      return { lines: [], uvt_value_used: 0, counterparty_type: null };
    }

    // `users` getter returns the unscoped base client, so filter explicitly by
    // organization to keep the lookup tenant-safe.
    const shared = params.shared ?? {};
    const readContext = () =>
      (shared.context ??= startRead(() => this.documentContext(params)));
    if (!params.client) readContext();
    shared.customer ??= startRead(() =>
      (params.client ?? this.prisma).users.findFirst({
        where: {
          id: params.customer_id,
          organization_id: params.organization_id,
        },
        select: {
          is_withholding_agent: true,
          tax_regime: true,
          person_type: true,
        },
      }),
    );
    const customer = await shared.customer;

    if (!customer) {
      return { lines: [], uvt_value_used: 0, counterparty_type: null };
    }

    const { year, on_date, tenant } = await readContext();

    const counterparty_type = deriveCounterpartyType(
      customer.tax_regime,
      customer.person_type,
    );

    const lines = await this.resolver.resolve({
      role: 'suffered',
      organization_id: params.organization_id,
      base: params.base,
      ivaAmount: params.ivaAmount,
      year,
      on_date,
      appliesTo: params.appliesTo,
      tenant,
      customer: {
        is_withholding_agent: customer.is_withholding_agent,
        tax_regime: customer.tax_regime,
        person_type: customer.person_type,
      },
      client: params.client,
      shared,
    });

    const uvt_value_used = await this.safeUvtValue(
      params.organization_id,
      year,
      params.client,
      shared.uvt,
    );

    return { lines, uvt_value_used, counterparty_type };
  }

  /**
   * CASO 2 — suffered, POR TIPO DE OPERACIÓN. Agrupa las líneas de la venta en
   * `purchase` (bienes: `physical`, `prepared`, sin producto o sin tipo
   * determinable) y `service` (`service`), y resuelve `resolveSuffered` UNA
   * VEZ POR GRUPO — cada uno con su propia base, su propio IVA y su propio
   * umbral UVT — para que una venta mixta produzca una línea de retefuente por
   * bien y otra por servicio en vez de una sola tarifa promediada o elegida al
   * azar. Decisión del dueño (2026-09-26): «por separado».
   *
   * Existe porque ningún llamador pasaba `appliesTo` a `resolveSuffered`:
   * `WithholdingResolverService.evaluate()` recibía todos los conceptos sin
   * filtrar por `applies_to`, y la especificidad (ahora corregida en el
   * resolver) premiaba conceptos con `supplier_type_filter !== 'any'`
   * (p.ej. `RTE_HONOR_PN`) que nada tenían que ver con lo vendido.
   *
   * Un grupo vacío o con base `<= 0` NUNCA llama a `resolveSuffered` — ni
   * siquiera con `base: 0`, que degradaría a un umbral UVT trivialmente
   * superado en threshold 0 (p.ej. `RTE_HONOR`). Cero-regresión: sin líneas o
   * sin base, `lines: []`.
   */
  async resolveSufferedByOperation(params: {
    organization_id: number;
    store_id?: number | null;
    customer_id?: number | null;
    items: SufferedOperationItem[];
    year?: number;
    /** Fecha civil ('YYYY-MM-DD') del documento; sin ella se deduce de `year`. */
    on_date?: string;
    /** Cliente de la transacción en curso; ver {@link WithholdingDbClient}. */
    client?: WithholdingDbClient;
  }): Promise<WithholdingResolution> {
    const groups = new Map<
      'purchase' | 'service',
      { base: number; ivaAmount: number }
    >();

    for (const item of params.items) {
      const base = Number(item.base || 0);
      if (base <= 0) continue;

      // Regla del dueño: `prepared` y las líneas sin tipo determinable
      // (custom / sin producto / null) cuentan como bienes. Sólo `service`
      // va al grupo de servicios.
      const bucket: 'purchase' | 'service' =
        item.product_type === 'service' ? 'service' : 'purchase';

      const acc = groups.get(bucket) ?? { base: 0, ivaAmount: 0 };
      acc.base += base;
      acc.ivaAmount += Number(item.ivaAmount || 0);
      groups.set(bucket, acc);
    }

    if (groups.size === 0) {
      return { lines: [], uvt_value_used: 0, counterparty_type: null };
    }

    // Secuencial a propósito: `client` suele ser un `tx` interactivo de
    // Prisma, que no admite consultas concurrentes sobre la misma conexión. El
    // segundo grupo reutiliza lo que leyó el primero (cliente, tienda, fecha,
    // UVT y conceptos son los mismos), así que no vuelve a consultar.
    const shared: SufferedSharedReads = {};
    const resolutions: WithholdingResolution[] = [];
    for (const [appliesTo, group] of groups.entries()) {
      resolutions.push(
        await this.resolveSuffered({
          organization_id: params.organization_id,
          store_id: params.store_id,
          customer_id: params.customer_id,
          base: group.base,
          ivaAmount: group.ivaAmount,
          appliesTo,
          year: params.year,
          on_date: params.on_date,
          client: params.client,
          shared,
        }),
      );
    }

    const lines = resolutions.flatMap((resolution) => resolution.lines);
    // Los dos grupos comparten tenant y cliente, así que el UVT usado y el
    // tipo de contraparte son el mismo dato repetido — no hay nada que
    // sumar; se toma el primero que haya resuelto (ambos degradan igual a
    // 0/null cuando no hay cliente/agente retenedor).
    const uvt_value_used =
      resolutions.find((resolution) => resolution.uvt_value_used > 0)
        ?.uvt_value_used ?? 0;
    const counterparty_type =
      resolutions.find((resolution) => resolution.counterparty_type != null)
        ?.counterparty_type ?? null;

    return { lines, uvt_value_used, counterparty_type };
  }

  /**
   * CASO 3 — self (AUTORRETENCIÓN). La tienda vende y se retiene a sí misma.
   * Resuelve las líneas aplicables (pasivos propios, 2365/2368).
   *
   * NO recibe contraparte, y eso no es una simplificación: la autorretención
   * nace de una calidad del EMISOR (Decreto 2201/2016 para renta; régimen
   * municipal para ICA), así que aplica igual en una venta de mostrador anónima
   * que en una venta a un gran contribuyente. Pedir un `customer_id` aquí
   * habría hecho que las ventas B2C —donde no hay cliente— dejaran de
   * autorretener, que es exactamente donde más se factura.
   *
   * Mismo contrato de cero-regresión que sus dos hermanas: si el emisor no es
   * autorretenedor (`is_self_withholder` false, el default), devuelve
   * `lines: []` y nunca lanza.
   */
  async resolveSelf(params: {
    organization_id: number;
    store_id?: number | null;
    base: number;
    appliesTo?: string | string[];
    year?: number;
    /** Fecha civil ('YYYY-MM-DD') del documento; sin ella se deduce de `year`. */
    on_date?: string;
    /** Cliente de la transacción en curso; ver {@link WithholdingDbClient}. */
    client?: WithholdingDbClient;
  }): Promise<WithholdingResolution> {
    const tenant = await this.getTenantFiscalProfile(
      params.organization_id,
      params.store_id ?? null,
      params.client,
    );

    // Corte temprano: sin la calidad de autorretenedor no hay nada que
    // resolver, y así se ahorra la lectura de conceptos y de UVT en el 100 %
    // de las tiendas, que es el caso normal.
    if (tenant.is_self_withholder !== true) {
      return { lines: [], uvt_value_used: 0, counterparty_type: null };
    }

    const { year, on_date } = await this.documentPeriod(params);
    const shared: WithholdingSharedReads = {};

    const lines = await this.resolver.resolveSelfWithholding({
      organization_id: params.organization_id,
      base: params.base,
      year,
      on_date,
      appliesTo: params.appliesTo,
      tenant,
      client: params.client,
      shared,
    });

    const uvt_value_used = await this.safeUvtValue(
      params.organization_id,
      year,
      params.client,
      shared.uvt,
    );

    // `counterparty_type` queda en null a propósito: no hay contraparte cuya
    // clasificación fiscal haya intervenido en la decisión.
    return { lines, uvt_value_used, counterparty_type: null };
  }

  /**
   * Persists one `withholding_calculations` row per resolved line that carries a
   * `concept_id` and a positive `amount`. Lines without a `concept_id` (pure
   * `evaluate()` outputs) or with a zero amount are skipped — they cannot be
   * persisted (FK to `withholding_concepts`) and carry no fiscal value.
   *
   * `supplier_id` is only written for role='practiced'; `customer_id` only for
   * role='suffered'. Idempotency is the caller's responsibility (called once per
   * operation).
   */
  async persistWithholdingLines(ctx: PersistWithholdingContext): Promise<void> {
    const persistable = ctx.lines.filter(
      (line): line is WithholdingLine & { concept_id: number } =>
        typeof line.concept_id === 'number' && line.amount > 0,
    );

    if (persistable.length === 0) {
      return;
    }

    const year =
      ctx.year ?? (await this.currentCivilYear(ctx.store_id, ctx.client));

    const sign = ctx.reversal ? -1 : 1;
    const rows = persistable.map((line) => ({
      organization_id: ctx.organization_id,
      store_id: ctx.store_id ?? null,
      accounting_entity_id: ctx.accounting_entity_id ?? null,
      invoice_id: ctx.invoice_id ?? null,
      order_id: ctx.order_id ?? null,
      ...(ctx.purchase_order_id != null
        ? { purchase_order_id: ctx.purchase_order_id }
        : {}),
      supplier_id: ctx.role === 'practiced' ? (ctx.supplier_id ?? null) : null,
      customer_id: ctx.role === 'suffered' ? (ctx.customer_id ?? null) : null,
      concept_id: line.concept_id,
      role: ctx.role,
      counterparty_type: ctx.counterparty_type ?? null,
      withholding_type: line.withholding_type,
      base_amount: new Prisma.Decimal(line.base).times(sign),
      withholding_rate: new Prisma.Decimal(line.rate),
      withholding_amount: new Prisma.Decimal(line.amount).times(sign),
      uvt_value_used: new Prisma.Decimal(ctx.uvt_value_used),
      year,
    }));

    // `ctx.client` = escritura DENTRO de la transacción del llamador. Sin él las
    // filas se confirman por su cuenta y un rollback posterior deja retenciones
    // sin la venta que las originó.
    await (ctx.client ?? this.prisma).withholding_calculations.createMany({
      data: rows,
      ...(ctx.purchase_order_id != null ? { skipDuplicates: true } : {}),
    });
  }
}
