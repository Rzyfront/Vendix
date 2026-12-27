import { randomUUID } from 'node:crypto';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  CreatePurchaseOrderDto,
  PURCHASE_ORDER_UNRESOLVED_ITEMS_MAX,
  ScanAttachmentDto,
  ShippingCostAllocation,
  validateFreightAndTaxHeader,
} from './dto/create-purchase-order.dto';
import { UpdatePurchaseOrderDto } from './dto/update-purchase-order.dto';
import {
  ResolveLineResult,
  ResolvePurchaseOrderLinesDto,
} from './dto/resolve-lines.dto';
import { NewItemConflictsDto } from './dto/new-item-conflicts.dto';
import {
  CheckBulkLineResult,
  CheckBulkPurchaseLinesDto,
} from './dto/check-bulk-lines.dto';
import { matchBulkPurchaseLines } from './purchase-order-bulk-lines.util';
import { loadBulkPurchaseContext } from './purchase-order-bulk-context';
import { PurchaseOrderQueryDto } from './dto/purchase-order-query.dto';
import { ReceivePurchaseOrderDto } from './dto/receive-purchase-order.dto';
import { RegisterPaymentDto } from './dto/register-payment.dto';
import {
  lockPurchaseOrderReceipt,
  lockPurchaseOrderRow,
} from './purchase-order-row-lock';
import {
  DRAFT_EDIT_MAX_LINES,
  DraftEditInput,
  DraftEditPlan,
  DraftHeaderChange,
  DraftLineChange,
  describeTax,
  discountExceeds,
  hasUnconfirmedTax,
  keptRounding,
  matchDraftLines,
  repriceLine,
  retaxLine,
  savedLineNetTotal,
  savedLinePricing,
  savedLineSnapshot,
  savedLineTaxes,
  splitGeneralDiscount,
  UNCONFIRMED_TAX,
} from './purchase-order-draft-edit.util';
import { RequestedAllocation } from './purchase-order-schedule-allocation';
import {
  applyPaymentToPoSchedulesInTx,
  syncApSchedulesFromPoInTx,
} from './purchase-order-schedule-payment';
import { AddAttachmentDto } from './dto/add-attachment.dto';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { isSafeS3Key } from '@common/helpers/s3-url.helper';
import {
  purchase_order_status_enum,
  tax_type_enum,
  Prisma,
} from '@prisma/client';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import { transactionGateRoot } from '../../expenses/expenses.service';
import {
  ApprovalGateInput,
  consumeApproval,
  enforceApproval,
  gateMessage,
  operationIsGoverned,
  peekApproval,
  requestApproval,
} from '../../workflows/gates/approval-gate';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { VendixHttpException } from '@common/errors/vendix-http.exception';
import { ErrorCodes } from '@common/errors/error-codes';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { buildTaxCategoryScopeWhere } from '@common/helpers/tax-category-scope.helper';
import {
  assertProductTaxComboValid,
  effectiveTaxType,
  type ProductTaxComboCategory,
} from '../../products/services/product-tax-combination.util';
import {
  PRODUCT_TAX_CHANGE_ACTION,
  productTaxStateJson,
  sameProductTaxState,
  type ProductTaxState,
} from '../../products/services/product-tax-change.util';
import {
  localDateString,
  dateOnlyString,
  daysBetweenDateStrings,
  mixedDateFilter,
  resolveStoreTimezone,
  resolveStoreTimezoneOrDefault,
  DEFAULT_STORE_TIMEZONE,
} from '@common/utils/store-timezone.util';
import { AccountsPayableService } from '../../accounts-payable/accounts-payable.service';
import {
  findOrderPayable,
  fullyWrittenOffOrders,
  orderPaymentStatus,
  writtenOffForOrder,
} from '../../accounts-payable/utils/ap-order-payable.util';
// F-222 — comparación de dinero en centavos enteros (no `Math.abs` en floats).
import {
  differsByAtLeastCents,
  roundUomMoney,
  uomRatio,
  resolvePurchaseLineTaxes,
  resolvePurchaseLineDiscount,
  type PurchaseLineTaxInput,
  type PurchaseTaxType,
  type ResolvedPurchaseLine,
} from '@common/money-kernel';
import { toTitleCase } from '@common/utils/format.util';
import { generateSlug, slugLookupCandidates } from '@common/utils/slug.util';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import {
  CostingService,
  CostCalculationResult,
  scopedStockKey,
} from '../../inventory/shared/services/costing.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { toPublicCostingMethod } from '../../inventory/shared/helpers/costing-method.mapper';
import { InventorySerialNumbersService } from '../../inventory/serial-numbers/inventory-serial-numbers.service';
import { SerialNumberEnforcementService } from '../../inventory/serial-numbers/serial-number-enforcement.service';
import { AuditService } from '@common/audit/audit.service';
import {
  LateWithholdingService,
  LatePaymentDeduction,
} from '../../withholding-tax/late-withholding.service';
import { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import { S3Service } from '@common/services/s3.service';
import { SettingsService } from '../../settings/settings.service';
import { CostPreviewDto } from './dto/cost-preview.dto';
import { storeIndustriesSupportIngredients } from '@common/helpers/industry-capabilities.helper';
import { resolvePackSize } from '../../products/services/packaging.util';
import { canApproveTaxesInContext } from '../../products/tax-review/product-tax-approval';
import { syncProductSaleUoms } from '../../products/services/sale-uoms-sync.util';
import {
  assertSaleUomsValid,
  assertScaleCodeUnique,
  assertStockUomEligible,
  derivePurchaseToStockFactor,
  resolveStockUomChange,
} from '../../products/services/product-uom-config.util';
import {
  resolvePricedUnits,
  resolveTierPricingCostAnchor,
} from '../../products/services/tier-margin.util';
import { assertTiersAllowed } from '../../products/services/tiers-variants-exclusive.util';
import {
  VatResponsibilityService,
  VatResponsibilityResult,
  VatTreatmentExplanation,
  vatTreatmentFromResult,
} from '@common/helpers/vat-responsibility.helper';
import { PurchaseVatContributionService } from './purchase-vat-contribution.service';
import {
  PURCHASE_UOM_RELATIONS_SELECT,
  PurchaseUomLite,
  resolvePurchaseUomFactor,
} from './purchase-uom-factor.util';
import { redactAuditRows } from '@common/audit/audit-redaction.util';

/**
 * QUI-647 — marcador del pago real de un abono registrado al crear la OC.
 * `source: 'po_advance'` distingue la fila del abono de las de `po_modal`
 * (pagos post-creación) y `po_bridge` (espejo AP). `payment_method` es solo
 * etiqueta: la contabilidad deriva la cuenta de contrapartida por mapping key,
 * no por este texto.
 */
/** QUI-855 — tipos de impuesto admitidos en líneas de compra (kernel). */
const PURCHASE_TAX_TYPES: string[] = ['iva', 'inc', 'icui', 'ibua'];

const PO_ADVANCE_SOURCE = 'po_advance';
const PO_ADVANCE_PAYMENT_METHOD = 'advance';

/**
 * Normaliza el `tax_category_ids` que llega del carrito/plantilla: acepta
 * arreglo o cadena separada por coma/punto y coma y descarta lo que no sea un
 * entero positivo. Vive a nivel de módulo (antes era un closure dentro del
 * `$transaction`) porque `create()` ahora los valida ANTES de abrir la
 * transacción.
 */
function normalizeTaxCategoryIds(value: unknown): number[] | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const rawValues = Array.isArray(value)
    ? value
    : String(value)
        .split(/[;,]/)
        .map((item) => item.trim());
  const ids = rawValues
    .map((item) => Number(item))
    .filter((item) => Number.isInteger(item) && item > 0);
  return ids.length > 0 ? Array.from(new Set(ids)) : undefined;
}

/** Aviso de la compra que no cambió impuestos de productos existentes (T37.5). */
function keptTaxesWarning(names: string[]): string {
  const shown = names.slice(0, 3).map((name) => `«${name}»`).join(', ');
  const rest = names.length - 3;
  return `La compra no cambió los impuestos de ${shown}${rest > 0 ? ` y ${rest} más` : ''}: solo el dueño o el contador pueden aprobar ese cambio.`;
}

/** Opciones de las transacciones largas de la orden (A.11). */
const PO_TX_OPTIONS = { timeout: 120_000, maxWait: 10_000 };

const normalizeText = (value: unknown) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();

const normalizeBool = (val: any, fallback = false) => {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  const s = normalizeText(val);
  if (['si', 'yes', 'verdadero', 'true', '1', 'activo', 'x'].includes(s)) {
    return true;
  }
  if (['no', 'false', 'falso', '0', 'inactivo'].includes(s)) {
    return false;
  }
  return fallback;
};

const normalizeProductType = (value: unknown) =>
  ['servicio', 'service'].includes(normalizeText(value))
    ? 'service'
    : 'physical';

const normalizePricingType = (value: unknown) =>
  ['peso', 'weight', 'por peso'].includes(normalizeText(value))
    ? 'weight'
    : 'unit';

/**
 * Contexto de una resolución de líneas nuevas. Guarda lo que NO cambia entre
 * líneas (tienda, industrias, unidades de medida, marcas y categorías ya
 * resueltas) para que el costo en lecturas no crezca con el número de líneas.
 * Las lecturas reciben el `tx` de quien llama: `create()` pasa el de la orden
 * y `resolveLines()` el de cada línea, pero los valores se comparten.
 */
class LineResolveContext {
  private storeId: number | undefined;
  private readonly industries = new Map<number, any>();
  private readonly uoms = new Map<number, any>();
  /** slug de marca -> id (ya existente o creada en esta resolución). */
  readonly brands = new Map<string, number>();
  /** slug de categoría -> id (ya existente o creada en esta resolución). */
  readonly categories = new Map<string, number>();
  /** Los impuestos de productos que cambie esta orden se deshacen juntos. */
  readonly taxBatchId = randomUUID();
  /** T37.5: productos cuyo impuesto no cambió porque quien compra no lo aprueba. */
  readonly keptTaxProducts = new Set<string>();

  constructor(
    private readonly opts: {
      organizationId: number;
      locationId?: number | null;
      /**
       * Tienda FIJA del contexto de la petición. `resolveLines()` la pasa
       * siempre: con ella `getStoreId` no consulta la ubicación ni cae a la
       * «primera tienda de la organización», así que nunca escribe en otra tienda.
       */
      storeId?: number | null;
      orderType: string;
      header: { prices_include_tax?: boolean | null };
      /** Categorías de impuesto permitidas: id → tipo de impuesto efectivo. */
      allowedTaxCategories: Map<number, string>;
    },
  ) {}

  get orderType(): string {
    return this.opts.orderType;
  }

  get header(): { prices_include_tax?: boolean | null } {
    return this.opts.header;
  }

  get allowedTaxCategories(): Map<number, string> {
    return this.opts.allowedTaxCategories;
  }

  /** Tienda donde nace el producto: ubicación -> tienda, o la 1ra de la org. */
  async getStoreId(tx: any): Promise<number> {
    if (this.storeId !== undefined) return this.storeId;
    if (this.opts.storeId) {
      this.storeId = this.opts.storeId;
      return this.storeId;
    }
    let storeId: number | undefined;
    const location =
      this.opts.locationId != null
        ? await tx.inventory_locations.findUnique({
            where: { id: this.opts.locationId },
            select: { store_id: true },
          })
        : null;
    if (location?.store_id) {
      storeId = location.store_id;
    } else {
      const firstStore = await tx.stores.findFirst({
        where: { organization_id: this.opts.organizationId },
      });
      storeId = firstStore?.id;
    }
    if (!storeId) {
      throw new BadRequestException(
        'Cannot create new product: No store found for this organization.',
      );
    }
    this.storeId = storeId;
    return storeId;
  }

  async getIndustries(tx: any, storeId: number): Promise<any> {
    if (!this.industries.has(storeId)) {
      const store = await tx.stores.findUnique({
        where: { id: storeId },
        select: { industries: true },
      });
      this.industries.set(storeId, store?.industries);
    }
    return this.industries.get(storeId);
  }

  /** Un solo `findMany` por las unidades que todavía no se han leído. */
  async loadUoms(tx: any, ids: number[]): Promise<Map<number, any>> {
    const missing = Array.from(new Set(ids)).filter((id) => !this.uoms.has(id));
    if (missing.length > 0) {
      const rows = await tx.units_of_measure.findMany({
        where: { id: { in: missing } },
      });
      for (const row of rows) this.uoms.set(row.id, row);
    }
    return this.uoms;
  }
}

/**
 * Lecturas agrupadas para `persistIngredientConfigToProduct` /
 * `persistSaleUnitConfigToProduct`: en vez de leer producto, tienda, unidades,
 * presentación y variantes POR LÍNEA, `create()` las trae una vez para todo el
 * lote y se las pasa a esas funciones. Sin preload ellas leen por su cuenta.
 */
interface PersistPreload {
  products: Map<number, any>;
  industries: Map<number, any>;
  uoms: Map<number, any>;
  tiers: Map<string, any>;
  variantCounts: Map<number, number>;
}

/** Línea de OC con lo que necesita el guard de unidades (QUI-1017). */
interface ReceiptUomLine {
  purchase_uom_id?: number | null;
  stock_uom_id?: number | null;
  products?: {
    name?: string | null;
    purchase_to_stock_factor?: unknown;
    stock_uom?: PurchaseUomLite | null;
    purchase_uom?: PurchaseUomLite | null;
  } | null;
}

const PERSIST_PRODUCT_SELECT = {
  id: true,
  store_id: true,
  cost_price: true,
  price_unit_quantity: true,
  is_ingredient: true,
  is_sellable: true,
  available_for_ecommerce: true,
  is_featured: true,
  purchase_uom_id: true,
  stock_uom_id: true,
  purchase_to_stock_factor: true,
};

/** Texto legible de un error cualquiera para el detalle por fila. */
function errorToRowError(error: any): { code: string; message: string } {
  if (error instanceof VendixHttpException) {
    const response: any = error.getResponse();
    return {
      code: error.errorCode,
      message:
        (typeof response === 'object' && response?.message) || error.message,
    };
  }
  const response: any = error?.getResponse?.();
  const raw =
    (typeof response === 'object' && response?.message) ||
    error?.message ||
    'Error al resolver la línea.';
  return {
    code: ErrorCodes.SYS_VALIDATION_001.code,
    message: Array.isArray(raw) ? raw.join('; ') : String(raw),
  };
}

@Injectable()
export class PurchaseOrdersService {
  private readonly logger = new Logger(PurchaseOrdersService.name);

  /**
   * Fuente de la verdad del ciclo de vida de una orden de compra.
   *
   * Antes de esto `approve()` y `cancel()` eran `prisma.update()` ciegos que
   * jamás leían el estado actual, así que se podía aprobar una orden ya
   * recibida o cancelarla dejando la mercancía dentro y la recepción viva.
   * Ningún método puede escribir `status` sin pasar por `assertTransition()`.
   *
   * - `received` y `cancelled` son terminales.
   * - `partial` NO admite cancelación: ya hay unidades en bodega, y sacarlas es
   *   trabajo de una devolución a proveedor, no de una cancelación.
   *
   * Sigue la forma de `ReservationsService.VALID_TRANSITIONS`, que es el patrón
   * de máquina de estados ya establecido en el repo.
   */
  private readonly VALID_TRANSITIONS: Record<string, string[]> = {
    draft: ['approved', 'cancelled'],
    approved: ['partial', 'received', 'cancelled'],
    partial: ['partial', 'received'],
    received: [],
    cancelled: [],
  };

  /** Stateless: construye keys de S3 por tienda (no requiere DI). */
  private readonly s3Paths = new S3PathHelper();

  constructor(
    private prisma: StorePrismaService,
    private stockLevelManager: StockLevelManager,
    private costingService: CostingService,
    private costingMethodResolver: CostingMethodResolverService,
    private serialNumbersService: InventorySerialNumbersService,
    private serialEnforcement: SerialNumberEnforcementService,
    private auditService: AuditService,
    private s3Service: S3Service,
    private settingsService: SettingsService,
    private fiscalScopeService: FiscalScopeService,
    private eventEmitter: EventEmitter2,
    // FASE 3 — accountsPayableService provee el espejo PO→AP (mirrorPoPaymentToAp)
    // y el backfill de anticipos. Inyectado vía módulo AccountsPayableModule.
    private accountsPayableService: AccountsPayableService,
    // P0.1 — VatResponsibilityService consolida el predicado `isVatResponsible`
    // (antes replicado localmente aquí y en InvoiceScannerService). Cambia el
    // default pre-F4 es Paso 0.1 — fuera de P0.1.
    private vatService: VatResponsibilityService,
    private purchaseVatContributionService: PurchaseVatContributionService,
    // R9 · DT-76 — retención tardía que el pago descuenta sola.
    private lateWithholdingService: LateWithholdingService,
  ) {}

  /**
   * QUI-855 — ÚNICO adaptador entre una línea de compra (create / update /
   * cost-preview) y el kernel puro `resolvePurchaseLineTaxes`. Reemplaza a los
   * antiguos deriveLine*, cuya matemática por impuesto
   * (extraer cada incluido sobre el mismo bruto) era incorrecta con más de un
   * impuesto incluido.
   *
   * Contrato de descuento QUI-661 (idéntico al histórico): `discount_amount`
   * gana sobre `discount_percentage`; se le suma la porción PRORRATEADA del
   * descuento de cabecera; el total se piso a 0 y se topa en el bruto de la
   * línea (un descuento mayor que la línea es un error de datos y un costo
   * negativo envenenaría la capa FIFO). El kernel recibe el descuento TOTAL en
   * pesos, ya resuelto.
   *
   * Si `item.taxes` viene vacío/ausente se normaliza el par legacy
   * `tax_rate`/`tax_type` a UNA entrada (tasa 0/null ⇒ línea sin impuestos), de
   * modo que una línea legacy deriva cifras equivalentes a las históricas, no
   * idénticas: con cantidades enteras el neto y el impuesto de línea coinciden;
   * el `unit_cost` puede diferir en menos de 0,001 (el kernel redondea a
   * centavo el bruto de la línea; p. ej. 1000 × 3 al 19 % incluido:
   * 840,3361 → 840,3367); con cantidades fraccionarias, neto e impuesto
   * pueden variar ±0,01.
   *
   * `unit_price_net` (= net_unit, → `unit_cost`), `tax_amount` (= tax_total),
   * `taxes` (filas resueltas por el kernel, en orden de cálculo).
   */
  private resolveLineTaxes(
    item: {
      unit_price?: number | null;
      unit_cost?: number | null;
      quantity?: number | null;
      tax_rate?: number | null;
      tax_type?: string | null;
      prices_include_tax?: boolean | null;
      discount_percentage?: number | null;
      discount_amount?: number | null;
      taxes?: Array<{
        tax_rate?: number | null;
        tax_type?: string | null;
        is_inclusive?: boolean | null;
        add_to_cost?: boolean | null;
        tax_rate_id?: number | null;
        tax_name?: string | null;
        calc_mode?: string | null;
        fixed_amount_per_unit?: number | null;
        base_mode?: string | null;
        sequence?: number | null;
        amount_override?: number | null;
      }> | null;
    },
    header: { prices_include_tax?: boolean | null },
    proratedHeaderDiscount = 0,
  ) {
    const gross = Number(item.unit_price ?? item.unit_cost ?? 0);
    const quantity = Number(item.quantity ?? 0);
    const effective_include =
      item.prices_include_tax ?? header.prices_include_tax ?? false;

    if (
      !Number.isFinite(quantity) ||
      quantity < 0 ||
      !Number.isFinite(gross) ||
      gross < 0
    ) {
      throw new BadRequestException(
        'Línea de compra inválida: cantidad y precio deben ser válidos.',
      );
    }
    // Cantidad 0 (sólo alcanzable desde la vista previa, que simula la línea
    // vacía): los importes por unidad se resuelven con cantidad 1 y los totales
    // de línea quedan en 0, como hacía la derivación histórica.
    const zeroQty = quantity === 0;
    const calcQty = zeroQty ? 1 : quantity;

    // QUI-661/855 — descuento total de la línea (propio + porción de cabecera),
    // resuelto por el kernel compartido (paridad al centavo con el frontend).
    const { discount_total, kernel_discount: kernelDiscount } =
      resolvePurchaseLineDiscount({
        unit_price: gross,
        quantity,
        discount_amount: item.discount_amount,
        discount_percentage: item.discount_percentage,
        prorated_header_discount: proratedHeaderDiscount,
      });

    // Entradas de impuesto: `taxes[]` gana; si no, el par legacy.
    const kernelTaxes: PurchaseLineTaxInput[] = [];
    const rawTaxes = item.taxes && item.taxes.length > 0 ? item.taxes : null;
    if (rawTaxes) {
      const seen = new Set<string>();
      for (const t of rawTaxes) {
        const taxType = (t.tax_type ?? 'iva') as string;
        if (!PURCHASE_TAX_TYPES.includes(taxType)) {
          throw new BadRequestException(
            `Tipo de impuesto no soportado en compras: ${taxType}.`,
          );
        }
        if (seen.has(taxType)) {
          throw new BadRequestException(
            `Una línea de compra admite un solo impuesto de tipo ${taxType}.`,
          );
        }
        seen.add(taxType);
        const calcMode = (t.calc_mode ??
          (taxType === 'ibua' ? 'fixed_per_unit' : 'percent')) as
          | 'percent'
          | 'fixed_per_unit';
        if (calcMode === 'percent' && t.tax_rate == null) {
          throw new BadRequestException(
            `El impuesto ${taxType.toUpperCase()} requiere tax_rate cuando el cálculo es porcentual.`,
          );
        }
        if (
          calcMode === 'fixed_per_unit' &&
          t.fixed_amount_per_unit == null &&
          t.amount_override == null
        ) {
          throw new BadRequestException(
            `El impuesto ${taxType.toUpperCase()} de monto fijo requiere fixed_amount_per_unit.`,
          );
        }
        kernelTaxes.push({
          tax_type: taxType as PurchaseTaxType,
          tax_rate_id: t.tax_rate_id ?? null,
          tax_name: t.tax_name ?? null,
          calc_mode: calcMode,
          rate: t.tax_rate ?? null,
          fixed_amount_per_unit: t.fixed_amount_per_unit ?? null,
          base_mode: (t.base_mode ?? undefined) as
            | 'net'
            | 'net_plus_prior'
            | undefined,
          sequence: t.sequence ?? null,
          is_inclusive: t.is_inclusive ?? null,
          add_to_cost: t.add_to_cost ?? null,
          amount_override: t.amount_override ?? null,
        });
      }
    } else if (Number(item.tax_rate ?? 0) > 0) {
      // Rama legacy: un tipo fuera de iva/inc/icui/ibua (p. ej. ica,
      // withholding) se trata como IVA, como antes. En `taxes[]` explícito
      // sigue siendo 400.
      const rawLegacyType = (item.tax_type ?? 'iva') as string;
      const legacyType = PURCHASE_TAX_TYPES.includes(rawLegacyType)
        ? rawLegacyType
        : 'iva';
      kernelTaxes.push({
        tax_type: legacyType as PurchaseTaxType,
        calc_mode: 'percent',
        rate: Number(item.tax_rate),
      });
    }

    let resolved: ResolvedPurchaseLine;
    try {
      resolved = resolvePurchaseLineTaxes({
        unit_price: gross,
        quantity: calcQty,
        discount_amount: kernelDiscount,
        prices_include_tax: effective_include,
        taxes: kernelTaxes,
      });
    } catch (error) {
      throw new BadRequestException(
        'Línea de compra inválida: los impuestos incluidos superan el valor de la línea.',
      );
    }

    const overrideByType = new Map<string, number>();
    for (const t of kernelTaxes) {
      if (t.amount_override != null) {
        overrideByType.set(t.tax_type, t.amount_override);
      }
    }
    const taxes = resolved.taxes.map((t) => ({
      ...t,
      amount_override: overrideByType.get(t.tax_type) ?? null,
    }));

    // Columnas legacy de la línea: se derivan de la fila IVA; sin IVA pero con
    // otros impuestos, tipo del primero EN ORDEN DE CÁLCULO y tarifa 0 (no hay
    // tarifa IVA). Nunca `taxes[0]` del arreglo de entrada.
    let legacy_tax_type: tax_type_enum;
    let legacy_tax_rate: number | null;
    if (resolved.iva) {
      legacy_tax_type = tax_type_enum.iva;
      legacy_tax_rate = Number(resolved.iva.rate ?? 0);
    } else if (taxes.length > 0) {
      legacy_tax_type = taxes[0].tax_type as tax_type_enum;
      legacy_tax_rate = 0;
    } else {
      legacy_tax_type =
        (item.tax_type as tax_type_enum | undefined) ?? tax_type_enum.iva;
      legacy_tax_rate = item.tax_rate ?? null;
    }

    const totalsFactor = zeroQty ? 0 : 1;
    return {
      unit_price_net: resolved.net_unit,
      net_total: resolved.net_total * totalsFactor,
      tax_amount: resolved.tax_total * totalsFactor,
      tax_amount_per_unit: resolved.tax_total / calcQty,
      effective_include,
      discount_total,
      taxes,
      capitalized_total: resolved.capitalized_tax_total * totalsFactor,
      deductible_total: resolved.non_capitalized_tax_total * totalsFactor,
      capitalized_per_unit: resolved.capitalized_tax_total / calcQty,
      iva: resolved.iva,
      legacy_tax_type,
      legacy_tax_rate,
    };
  }

  /**
   * QUI-855 — filas hijas `purchase_order_item_taxes` (create anidado) a partir
   * de los impuestos resueltos por `resolveLineTaxes`. Undefined si la línea no
   * tiene impuestos.
   */
  private buildItemTaxRows(
    derived: ReturnType<PurchaseOrdersService['resolveLineTaxes']>,
  ) {
    if (derived.taxes.length === 0) return undefined;
    return {
      create: derived.taxes.map((t) => ({
        tax_rate_id: t.tax_rate_id,
        tax_name:
          t.tax_name ??
          (t.calc_mode === 'fixed_per_unit'
            ? `${t.tax_type.toUpperCase()} $${t.fixed_amount_per_unit ?? 0}/u`
            : `${t.tax_type.toUpperCase()} ${t.rate ?? 0}%`),
        tax_rate: t.rate,
        tax_type: t.tax_type as tax_type_enum,
        calc_mode: t.calc_mode,
        fixed_amount_per_unit: t.fixed_amount_per_unit,
        base_mode: t.base_mode,
        sequence: t.sequence,
        taxable_amount: t.taxable_amount,
        tax_amount: t.tax_amount,
        amount_override: t.amount_override,
        is_inclusive: t.is_inclusive,
        add_to_cost: t.add_to_cost,
      })),
    };
  }

  /**
   * QUI-661 — splits a HEADER discount across the lines, proportionally to each
   * line's weight in the gross subtotal.
   *
   * The header discount cannot stay in the header. FIFO cost layers are written
   * per line (`resolveUoMConversion` → `calculateCostOnReceipt`), so a figure
   * that only exists on `purchase_orders.discount_amount` has no physical way to
   * reach the product's cost — which is exactly why the pre-QUI-661 behaviour
   * left the CxP rebated while the inventory capitalized the full price.
   *
   * The rounding remainder lands on the LAST line so that
   * `Σ prorated === headerDiscount` exactly and the order total never drifts by
   * a cent against what the supplier invoiced.
   */
  private prorateHeaderDiscount(
    items: Array<{
      unit_price?: number | null;
      unit_cost?: number | null;
      quantity?: number | null;
    }>,
    headerDiscount: number,
  ): number[] {
    const shares = new Array(items.length).fill(0);
    const discount = Number(headerDiscount || 0);
    if (!(discount > 0) || items.length === 0) return shares;

    const grossPerLine = items.map(
      (i) => Number(i.unit_price ?? i.unit_cost ?? 0) * Number(i.quantity ?? 0),
    );
    const grossTotal = grossPerLine.reduce((s, v) => s + v, 0);
    // A discount over a zero-value order has nothing to attach to; dropping it
    // is safer than dividing by zero and emitting NaN into the cost engine.
    if (!(grossTotal > 0)) return shares;

    // Never discount more than the order is worth.
    const effective = Math.min(discount, grossTotal);
    const round2 = (n: number) => Math.round(n * 100) / 100;

    // QUI-855 (regalo): igual que `prorateShipping` — el residuo va a la
    // última línea con bruto > 0 para que una bonificación (precio 0) nunca
    // absorba descuento ni se lo reste a las líneas que sí pagan.
    let lastPaying = items.length - 1;
    while (lastPaying > 0 && !(grossPerLine[lastPaying] > 0)) lastPaying--;
    let assigned = 0;
    for (let i = 0; i < items.length; i++) {
      if (i === lastPaying) continue;
      shares[i] = round2((grossPerLine[i] / grossTotal) * effective);
      assigned += shares[i];
    }
    shares[lastPaying] = round2(effective - assigned);
    return shares;
  }

  /**
   * CP-PURCHASE-TRANSPARENCY C.2 — reparte el flete de la cabecera entre las
   * líneas, para que pueda CAPITALIZARSE al costo (modo `prorate`).
   *
   * Base del reparto: el NETO por línea DESPUÉS de descuentos
   * (`unit_price_net × quantity`). Repartir sobre el bruto haría que una línea
   * con 100 % de descuento absorbiera flete: el proveedor la regaló y el sistema
   * le cargaría transporte, inflando el costo de un producto que no costó nada.
   *
   * Degradaciones, en orden:
   *   - neto total 0 (toda la orden regalada) → se reparte por CANTIDAD; el
   *     transporte se pagó igual y las unidades lo consumieron igual.
   *   - también cantidad 0 → no hay a qué adherir el flete: `basis: 'none'` y el
   *     llamador degrada la orden a `expense` y lo registra. Es preferible a
   *     dividir por cero y sembrar `NaN` en una capa FIFO.
   *
   * El residuo del redondeo aterriza ÍNTEGRO en la última línea del lote —la
   * misma regla que `prorateHeaderDiscount` ya aplica en producción— para que
   * `Σ shares === shippingCost` EXACTAMENTE. `allocated_shipping_amount` es
   * `Decimal(12,2)`: si la suma de las líneas no diera el flete de la cabecera
   * al céntimo, el invariante que C.4 verifica en los tres momentos (crear,
   * editar, recibir) sería inverificable.
   *
   * @param netPerLine  neto de cada línea después de descuentos (misma longitud
   *                    y mismo orden que las líneas del lote).
   * @param quantities  cantidades de cada línea (fallback de reparto).
   */
  private prorateShipping(
    netPerLine: number[],
    quantities: number[],
    shippingCost: number,
  ): { shares: number[]; basis: 'net' | 'quantity' | 'none' } {
    const shares = new Array(netPerLine.length).fill(0);
    const freight = Number(shippingCost || 0);
    if (!(freight > 0) || netPerLine.length === 0) {
      return { shares, basis: 'none' };
    }

    const netTotal = netPerLine.reduce((s, v) => s + Number(v || 0), 0);
    const qtyTotal = quantities.reduce((s, v) => s + Number(v || 0), 0);

    let weights: number[];
    let basis: 'net' | 'quantity' | 'none';
    if (netTotal > 0) {
      weights = netPerLine.map((v) => Number(v || 0));
      basis = 'net';
    } else if (qtyTotal > 0) {
      weights = quantities.map((v) => Number(v || 0));
      basis = 'quantity';
    } else {
      return { shares, basis: 'none' };
    }

    const weightTotal = weights.reduce((s, v) => s + v, 0);
    const round2 = (n: number) => Math.round(n * 100) / 100;

    // QUI-855 (regalo): el residuo del redondeo va a la última línea con
    // peso > 0, nunca a una línea de peso 0 (precio 0/bonificación). Antes
    // caía en la última línea a ciegas: un regalo al final absorbía el
    // centavo y se lo quitaba a la última línea que sí paga.
    let lastPaying = weights.length - 1;
    while (lastPaying > 0 && !(weights[lastPaying] > 0)) lastPaying--;
    let assigned = 0;
    for (let i = 0; i < weights.length; i++) {
      if (i === lastPaying) continue;
      shares[i] = round2((weights[i] / weightTotal) * freight);
      assigned += shares[i];
    }
    shares[lastPaying] = round2(freight - assigned);
    return { shares, basis };
  }

  /**
   * CP-PURCHASE-TRANSPARENCY C.2/C.4 — resuelve el modo de flete APLICADO y el
   * reparto por línea a partir de lo que el operador SOLICITÓ.
   *
   * Solicitado y aplicado pueden diferir: cuando `prorate` no tiene sobre qué
   * repartir (neto y cantidad en cero) la orden degrada a `expense`. Los dos
   * valores quedan sellados en la auditoría (C.11) porque re-derivarlos mañana
   * leería los datos de mañana, y entonces nada distinguiría un cambio de
   * configuración de un defecto.
   */
  private resolveFreightAllocation(params: {
    shippingCost: number;
    requested?: ShippingCostAllocation | string | null;
    netPerLine: number[];
    quantities: number[];
    /** Solo para el log cuando hay degradación. */
    context: string;
  }): {
    requested: ShippingCostAllocation | null;
    applied: ShippingCostAllocation | null;
    shares: number[];
    total: number;
  } {
    const requested =
      params.requested === 'prorate' || params.requested === 'expense'
        ? (params.requested as ShippingCostAllocation)
        : null;
    const freight = Math.round(Number(params.shippingCost || 0) * 100) / 100;
    const zeroShares = new Array(params.netPerLine.length).fill(0);

    if (!(freight > 0) || requested !== 'prorate') {
      return {
        requested,
        applied: requested,
        shares: zeroShares,
        total: freight,
      };
    }

    const { shares, basis } = this.prorateShipping(
      params.netPerLine,
      params.quantities,
      freight,
    );
    if (basis === 'none') {
      this.logger.warn(
        `[Freight] ${params.context}: se pidió prorratear ${freight} de flete pero ` +
          `la orden no tiene ni neto ni cantidad sobre la que repartirlo; ` +
          `se degrada a 'expense' y el flete NO entra al costo del inventario.`,
      );
      return {
        requested,
        applied: 'expense',
        shares: zeroShares,
        total: freight,
      };
    }
    return { requested, applied: 'prorate', shares, total: freight };
  }

  /**
   * F1 IVA lifecycle — read-only check of the commerce's VAT responsibility,
   * driving the inventory cost treatment at receipt:
   *   - O-48 (responsible)     → IVA is descontable, EXCLUDED from cost.
   *   - O-49 (non-responsible) → IVA is CAPITALIZED into inventory cost.
   *
   * Canonical source: `VatResponsibilityService.resolveDetailed(fiscalData)`
   * (RUT casilla 53 + fallback por régimen tributario).
   *
   * CP-PURCHASE-TRANSPARENCY B.1 — este método devolvía `boolean` y su `catch`
   * devolvía `true`. Dos defectos encadenados:
   *
   *   1. **Fallaba ABIERTO contra un helper que falla CERRADO.** Desde el
   *      2026-08-21 el helper canónico devuelve `false` ante indeterminación;
   *      este `catch` afirmaba «eres responsable de IVA» a partir de un timeout
   *      de settings. Un fallo técnico no es una afirmación fiscal, y la
   *      consecuencia era material: el IVA se declaraba descontable en una
   *      compra de un comercio que quizá no puede descontarlo.
   *   2. **Dos estados no alcanzan.** Un `boolean` no distingue «el comercio
   *      declaró O-49» de «no pudimos leer su configuración», y esa diferencia
   *      es exactamente la que la vista previa tiene que explicarle al operador
   *      antes de capitalizarle el 19 % al costo (ver B.4 y
   *      `buildFiscalExplanation`). Por eso devuelve el resultado de TRES
   *      estados y no su proyección booleana.
   *
   * El docblock anterior afirmaba «NO declared responsibilities / indeterminate
   * ⇒ treat as RESPONSIBLE (O-48)» y remitía a un «Paso 0.1» ya ejecutado: era
   * falso desde el 2026-08-21 y era la premisa sobre la que el próximo lector
   * habría diseñado mal.
   *
   * Nunca lanza. `organizationId`/`storeId` son los identificadores de tenant ya
   * resueltos (solo para el log); los datos fiscales se leen del contexto de
   * petición dentro de `getFiscalData()`.
   */
  private async resolveVatResponsibility(
    organizationId?: number,
    storeId?: number,
  ): Promise<VatResponsibilityResult> {
    try {
      const fiscalData = await this.settingsService.getFiscalData();
      return this.vatService.resolveDetailed(
        fiscalData as Parameters<
          VatResponsibilityService['resolveDetailed']
        >[0],
      );
    } catch (error: any) {
      // El `request_id` empareja esta línea con la del escáner de facturas
      // (`InvoiceScannerService.resolveVatResponsibility`): las dos réplicas
      // hablan de la MISMA factura y sin el identificador de petición no hay
      // forma de cruzarlas en el log cuando las dos fallan a la vez.
      const requestId = RequestContextService.getRequestId();
      this.logger.warn(
        `[PO] resolveVatResponsibility: could not resolve fiscal data ` +
          `for org ${organizationId ?? 'unknown'} / store ${storeId ?? 'unknown'} ` +
          `(request ${requestId ?? 'unknown'}): ${error?.message}. ` +
          `Falling back to NOT VAT responsible (fail-closed); the tax is capitalized into cost.`,
      );
      return this.vatService.readFailure();
    }
  }

  /**
   * CP-PURCHASE-TRANSPARENCY B.4 — traduce la decisión fiscal a algo que un
   * operador pueda leer, y que el frontend NO tenga que volver a derivar.
   *
   * Hay cuatro réplicas del predicado de responsabilidad de IVA en el
   * repositorio, con valores por omisión que llegaron a ser opuestos. Mientras
   * el paso de recepción se explique con el dato del backend y el de
   * confirmación con el selector del frontend, dos pantallas del MISMO asistente
   * pueden contradecirse sobre la misma factura. Por eso la explicación viaja
   * como dato estructurado y no como un booleano que cada pantalla interpreta.
   *
   * `treatment` es lo que de verdad se hizo con el impuesto:
   *   - `deductible`  → el IVA queda fuera del costo (240804, descontable).
   *   - `capitalized` → el IVA entra al costo del inventario.
   *
   * Las citas legales son un contrato cerrado: el operador las repite ante su
   * contador, así que una cita equivocada en pantalla es peor que ninguna. Por
   * eso el texto y la base legal NO se arman acá: salen de
   * `vatTreatmentFromResult` (B.3), que a su vez los toma del catálogo oficial
   * de responsabilidades. Este método es un alias con nombre local — escribir
   * una segunda copia de las citas es exactamente cómo dos pantallas del mismo
   * asistente terminan citando artículos distintos para la misma factura.
   */
  private buildFiscalExplanation(
    outcome: VatResponsibilityResult,
  ): VatTreatmentExplanation {
    return vatTreatmentFromResult(outcome);
  }

  /**
   * Resolves the UoM conversion for a product at receipt time.
   *
   * The frontend sends `quantity_received` and `unit_cost` in the PURCHASE
   * unit (the unit the operator sees on the PO line, e.g. "10 bottles").
   * The stock_levels / inventory_cost_layers / inventory_movements tables
   * all store quantities in the MINIMUM stock unit (e.g. ml, g, unit).
   *
   * This helper is the ONLY place in the PO receive flow that converts
   * purchase → stock. It guarantees `calculateCostOnReceipt` and
   * `updateStock` see the same `stockQuantity` and `stockUnitCost`, so
   * stock-on-hand and FIFO cost layers stay in lockstep (the most
   * dangerous class of bugs in the receive flow is "stock and FIFO drift
   * by exactly the conversion factor").
   *
   * Returns:
   *   stockQuantity    — quantity in minimum stock unit (integer, Int)
   *   stockUnitCost    — unit cost in minimum stock unit (decimal)
   *   purchaseFactor   — the factor applied (1 for retail/legacy)
   *
   * Retail products (is_ingredient=false or no factor configured) return
   * the inputs unchanged — preserves the existing behaviour exactly.
   */
  private async resolveUoMConversion(
    productId: number,
    purchaseQuantity: number,
    purchaseUnitCost: number,
    tx: any,
  ): Promise<{
    stockQuantity: number;
    stockUnitCost: number;
    purchaseFactor: number;
  }> {
    // Read the product's UoM configuration. We use `findFirst` with the
    // store guard through StorePrismaService so a multi-tenant call does
    // not leak across stores.
    const product = await tx.products.findFirst({
      where: { id: productId },
      select: {
        id: true,
        name: true,
        is_ingredient: true,
        purchase_to_stock_factor: true,
        stock_uom_id: true,
        purchase_uom_id: true,
        ...PURCHASE_UOM_RELATIONS_SELECT,
      },
    });

    // QUI-1017 — red de seguridad: `receive()` ya valida todas las líneas antes
    // de crear la recepción, pero ninguna conversión de masa/volumen puede
    // caer al 1:1 en silencio por otro camino.
    const resolution = resolvePurchaseUomFactor(product);
    if (resolution.kind === 'blocked') {
      throw new BadRequestException(resolution.message);
    }

    return PurchaseOrdersService.applyUoMConversion(
      product,
      purchaseQuantity,
      purchaseUnitCost,
    );
  }

  /**
   * QUI-978 — El producto con las unidades capturadas en la línea encima de las
   * guardadas, igual que `receiptUomBlockMessages` y que la recepción (que las
   * sella antes de convertir). Sin unidades en la línea devuelve el mismo
   * producto: el resto del catálogo no cambia.
   */
  private static withLineUoms<T extends object>(
    product: T | null | undefined,
    line: { purchase_uom_id?: number | null; stock_uom_id?: number | null },
    uoms: ReadonlyMap<number, PurchaseUomLite>,
  ): T | null | undefined {
    if (!product) return product;
    const purchase =
      line.purchase_uom_id != null
        ? uoms.get(Number(line.purchase_uom_id))
        : undefined;
    const stock =
      line.stock_uom_id != null ? uoms.get(Number(line.stock_uom_id)) : undefined;
    if (!purchase && !stock) return product;
    return {
      ...product,
      ...(purchase
        ? { purchase_uom_id: Number(line.purchase_uom_id), purchase_uom: purchase }
        : {}),
      ...(stock
        ? { stock_uom_id: Number(line.stock_uom_id), stock_uom: stock }
        : {}),
    };
  }

  /**
   * A.12 — la ARITMÉTICA de `resolveUoMConversion`, sin su lectura.
   *
   * `getCostPreview` resolvía la conversión línea por línea, y cada resolución
   * abría su propia `products.findFirst`: el costo del preview crecía con el
   * número de líneas cuando la configuración de unidad de medida se puede leer
   * de una sola vez para todo el lote. Separar la lectura del cálculo permite
   * que la vista previa lea el conjunto una vez y aplique la MISMA aritmética
   * que la recepción, en lugar de una copia.
   *
   * Estática y pura a propósito: si tuviera acceso a `this` alguien acabaría
   * volviendo a meterle una consulta dentro.
   */
  private static applyUoMConversion(
    product:
      | {
          is_ingredient?: boolean | null;
          purchase_to_stock_factor?: unknown;
          stock_uom_id?: number | null;
          purchase_uom_id?: number | null;
          name?: string | null;
          stock_uom?: PurchaseUomLite | null;
          purchase_uom?: PurchaseUomLite | null;
        }
      | null
      | undefined,
    purchaseQuantity: number,
    purchaseUnitCost: number,
  ): {
    stockQuantity: number;
    stockUnitCost: number;
    purchaseFactor: number;
  } {
    // QUI-1017 — stock en masa/volumen con las dos unidades resueltas: el
    // factor sale del catálogo (o del contenido por envase), sea o no insumo.
    // Un `purchase_to_stock_factor` vacío ya no cae a 1 (kg recibido como g).
    // Solo aplica cuando la fila trae las relaciones de unidad; el resto del
    // catálogo sigue exactamente igual que antes.
    if (product && ('stock_uom' in product || 'purchase_uom' in product)) {
      const resolution = resolvePurchaseUomFactor(product);
      if (resolution.kind === 'ok') {
        return PurchaseOrdersService.convertByFactor(
          resolution.factor,
          purchaseQuantity,
          purchaseUnitCost,
        );
      }
    }

    const factor = Number(product?.purchase_to_stock_factor ?? 1);
    // QUI-648 — la conversión al recibir deja de ser exclusiva del insumo:
    // comprar 5 rollos y almacenar 100.000 mm es el mismo mecanismo que
    // comprar un saco y almacenar gramos. Lo que decide es tener las dos
    // unidades declaradas y un factor real; un producto sin factor sigue
    // recibiendo uno a uno, exactamente como hoy.
    const declaresBothUoms =
      product?.stock_uom_id != null && product?.purchase_uom_id != null;
    const hasUoM =
      (!!product?.is_ingredient || declaresBothUoms) &&
      factor > 0 &&
      Number.isFinite(factor);

    if (!hasUoM) {
      return {
        stockQuantity: purchaseQuantity,
        stockUnitCost: purchaseUnitCost,
        purchaseFactor: 1,
      };
    }

    return PurchaseOrdersService.convertByFactor(
      factor,
      purchaseQuantity,
      purchaseUnitCost,
    );
  }

  /** Aritmética de la conversión compra → stock con un factor ya resuelto. */
  private static convertByFactor(
    factor: number,
    purchaseQuantity: number,
    purchaseUnitCost: number,
  ): {
    stockQuantity: number;
    stockUnitCost: number;
    purchaseFactor: number;
  } {
    // 10 L × 1000 ml/L = 10000 ml in stock.
    // unit_cost was 5000 COP per L → 5 COP per ml.
    const stockQuantity = Math.round(purchaseQuantity * factor);
    const stockUnitCost = Number((purchaseUnitCost / factor).toFixed(6));

    return {
      stockQuantity,
      stockUnitCost,
      purchaseFactor: factor,
    };
  }

  /**
   * QUI-486 — Un producto con variantes SOLO se compra por variante.
   *
   * El daño no es un error visible sino stock que se evapora:
   *
   * 1. `enforceStockLevelsMode` borra las filas base de `stock_levels`
   *    (`product_variant_id IS NULL`) en cuanto el producto tiene variantes,
   *    para sostener el invariante "base XOR variante".
   * 2. Al recibir, `getOrCreateStockLevel` vuelve a crear esa fila base — la
   *    recepción NO falla, persiste el movimiento y descuenta el dinero.
   * 3. Pero `syncProductStock` filtra `product_variant_id: { not: null }`
   *    cuando el producto tiene variantes, así que esas unidades quedan en una
   *    fila que ningún agregado lee: no suben `products.stock_quantity`, no
   *    aparecen en el catálogo y no se pueden vender.
   *
   * Resultado: se paga mercancía que el sistema nunca mostrará, y la fila
   * huérfana queda esperando a que el próximo `enforceStockLevelsMode` la
   * borre junto con el stock que representa. Por eso se rechaza aquí.
   *
   * Es la misma regla que `vendix-product-variants` ya impone en ecommerce,
   * POS, carrito y checkout, extendida al flujo de compra.
   *
   * Una sola consulta agrupada por `product_id` — nada de N+1 dentro de la
   * transacción. Las líneas sin `product_id` (producto nuevo creado por el
   * propio POP) se ignoran: un producto que aún no existe no tiene variantes.
   */
  /**
   * Lee la orden dentro de la transacción o falla con 404.
   *
   * Debe invocarse ANTES de cualquier validación de líneas: `receive()` validaba
   * primero las líneas, así que recibir contra una orden inexistente respondía
   * "La línea N no pertenece a esta orden de compra" en vez de decir que la
   * orden no existe.
   */
  private async loadOrderOrFail(
    tx: any,
    id: number,
  ): Promise<{ id: number; status: string; order_number: string }> {
    const order = await tx.purchase_orders.findUnique({
      where: { id },
      select: { id: true, status: true, order_number: true },
    });
    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.PO_FIND_001,
        `La orden de compra ${id} no existe.`,
        { purchase_order_id: id },
      );
    }
    return order;
  }

  /**
   * Única puerta de escritura del campo `status`.
   *
   * `cancelled` sobre una orden con mercancía ingresada (`partial` / `received`)
   * recibe su propio código: no es un "no se puede", es un "se hace por otro
   * camino", y el mensaje tiene que nombrarlo o el operador queda sin salida.
   */
  private assertTransition(
    order: { status: string; order_number: string },
    target: string,
  ): void {
    const allowed = this.VALID_TRANSITIONS[order.status] ?? [];
    if (allowed.includes(target)) return;

    if (
      target === 'cancelled' &&
      (order.status === 'received' || order.status === 'partial')
    ) {
      throw new VendixHttpException(
        ErrorCodes.PO_CANCEL_RECEIVED_001,
        `La orden ${order.order_number} ya tiene mercancía recibida y no puede cancelarse. ` +
          `Para revertirla registra una devolución a proveedor, que descuenta el stock y reversa la contabilidad.`,
        { current_status: order.status, target_status: target },
      );
    }

    throw new VendixHttpException(
      ErrorCodes.PO_STATUS_001,
      `La orden ${order.order_number} está en estado «${order.status}» y no puede pasar a «${target}».`,
      { current_status: order.status, target_status: target, allowed },
    );
  }

  /**
   * Puerta de las operaciones que no cambian de estado pero sí alteran el
   * contenido de la orden (`update`, `remove`). Solo un borrador es maleable:
   * una orden aprobada ya es un compromiso con el proveedor, y una recibida
   * respalda movimientos de inventario y asientos contables.
   */
  private assertMutable(
    order: { status: string; order_number: string },
    operation: 'editar' | 'eliminar',
  ): void {
    if (order.status === 'draft') return;
    throw new VendixHttpException(
      ErrorCodes.PO_STATUS_002,
      `No se puede ${operation} la orden ${order.order_number}: está en estado «${order.status}» y solo un borrador es modificable.`,
      { current_status: order.status, operation },
    );
  }

  private async assertNoBaseLineOnVariantProduct(
    tx: any,
    lines: Array<{
      product_id?: number | null;
      product_variant_id?: number | null;
    }>,
    context: { stage: 'create' | 'receive'; orderId?: number },
  ): Promise<void> {
    const baseLineProductIds = Array.from(
      new Set(
        lines
          .filter(
            (line) => !line.product_variant_id && Number(line.product_id) > 0,
          )
          .map((line) => Number(line.product_id)),
      ),
    );

    if (baseLineProductIds.length === 0) return;

    const withVariants = await tx.product_variants.findMany({
      where: { product_id: { in: baseLineProductIds } },
      select: { product_id: true },
      distinct: ['product_id'],
    });

    if (withVariants.length === 0) return;

    const offendingIds = withVariants.map((v: any) => v.product_id);
    const offendingProducts = await tx.products.findMany({
      where: { id: { in: offendingIds } },
      select: { id: true, name: true },
    });
    const names = offendingProducts.map((p: any) => `«${p.name}»`).join(', ');

    let detail: string;
    if (context.stage === 'create') {
      detail = `No se puede comprar ${names} sin variante: el producto tiene variantes y debes seleccionar cuál estás comprando.`;
    } else {
      // Solo en el camino de error pagamos la consulta del número de orden:
      // recibir es la ruta caliente y no vale un query extra por recepción.
      const order = context.orderId
        ? await tx.purchase_orders.findUnique({
            where: { id: context.orderId },
            select: { order_number: true },
          })
        : null;
      const label = order?.order_number
        ? `la orden ${order.order_number}`
        : 'esta orden';
      detail = `No se puede recibir ${label} porque ${names} se compró sin variante. Anula la orden y vuelve a crearla seleccionando la variante.`;
    }

    throw new VendixHttpException(ErrorCodes.PO_VARIANT_001, detail, {
      stage: context.stage,
      product_ids: offendingIds,
    });
  }

  /**
   * Busca una variante de la tienda por SKU y, si no, por código de barras
   * (productos NO archivados). Devuelve `null` si ninguna coincide.
   */
  private async findVariantByCode(
    tx: any,
    storeId: number,
    sku: string,
    barcode: string,
  ): Promise<{ id: number; product_id: number } | null> {
    const productScope = { store_id: storeId, state: { not: 'archived' } };
    const select = { id: true, product_id: true };
    // Crudo y recortado: una variante guardada con espacios sigue siendo suya.
    const trimmedSku = typeof sku === 'string' ? sku.trim() : '';
    const skuCandidates = trimmedSku
      ? Array.from(new Set([sku, trimmedSku]))
      : [];
    const bySku = trimmedSku
      ? await tx.product_variants.findFirst({
          where: { sku: { in: skuCandidates }, products: productScope },
          select,
        })
      : null;
    if (bySku) return bySku;
    return barcode
      ? ((await tx.product_variants.findFirst({
          where: { barcode, products: productScope },
          select,
        })) ?? null)
      : null;
  }

  /**
   * Valida, FUERA de cualquier transacción, las categorías de impuesto que
   * piden las líneas (existencia/alcance + regla de combinación P1-4) y devuelve
   * las permitidas. Compartida por `create()` y `resolveLines()`: las dos
   * puertas aceptan y rechazan lo mismo.
   */
  private async validateLineTaxCategories(
    items: Array<unknown> | undefined,
    locationId: number | null | undefined,
    ctxStoreId: number | null | undefined,
  ): Promise<Map<number, string>> {
    // ===== HOTFIX impuestos — el escáner sugiere, esto valida =====
    //
    // La validación vivía DENTRO del `$transaction` y usaba `tx.tax_categories`
    // (cliente CON alcance de tienda). `tax_categories` está en
    // `store_scoped_models`, así que `mergeScopedWhere` sumaba
    // `store_id = <contexto>` al where y anulaba con un AND el
    // `OR ... store_id: null` que el código creía tener: ninguna categoría de
    // nivel ORGANIZACIÓN pasaba nunca, y la orden moría con «Una o más
    // categorías de impuesto no existen para esta tienda».
    //
    // Se resuelve ACÁ, antes de abrir la transacción, por dos razones: la
    // lectura necesita `withoutScope()` (única forma de ver la rama global) y
    // hacerla dentro del tx abriría una segunda conexión — el patrón que ya
    // sigue `storeTz` unas líneas más arriba.
    const requestedTaxCategoryIds = new Set<number>();
    for (const item of items ?? []) {
      for (const id of normalizeTaxCategoryIds(
        (item as any)?.tax_category_ids,
      ) ?? []) {
        requestedTaxCategoryIds.add(id);
      }
    }
    const allowedTaxCategories = new Map<number, string>();
    if (requestedTaxCategoryIds.size > 0) {
      const taxScopeStoreId =
        ctxStoreId ??
        (await this.resolveTaxScopeStoreId({
          location_id: locationId,
        } as CreatePurchaseOrderDto));
      if (!taxScopeStoreId) {
        throw new BadRequestException(
          'No se pudo resolver la tienda de la orden para validar las categorías de impuesto.',
        );
      }
      const taxCategories = await this.prisma
        .withoutScope()
        .tax_categories.findMany({
          where: {
            id: { in: Array.from(requestedTaxCategoryIds) },
            ...buildTaxCategoryScopeWhere(
              taxScopeStoreId,
              RequestContextService.getOrganizationId(),
            ),
          },
          // `name` / `tax_type` / `tax_rates.store_id` alimentan la regla de
          // combinación (P1-4) validada abajo por línea.
          select: {
            id: true,
            name: true,
            tax_type: true,
            tax_rates: { select: { store_id: true } },
          },
        });
      for (const taxCategory of taxCategories) {
        allowedTaxCategories.set(
          taxCategory.id,
          effectiveTaxType(taxCategory.tax_type),
        );
      }
      const missing = Array.from(requestedTaxCategoryIds).filter(
        (id) => !allowedTaxCategories.has(id),
      );
      if (missing.length > 0) {
        // El mensaje NOMBRA los ids: sin eso el operador veía un 400 opaco y no
        // tenía cómo saber qué renglón corregir.
        throw new BadRequestException(
          `Una o más categorías de impuesto no existen para esta tienda (ids: ${missing.join(', ')}).`,
        );
      }

      // P1-4 (auditoría impuestos por producto) — la OC crea o REEMPLAZA las
      // `product_tax_assignments` del producto de cada línea (`deleteMany` +
      // `create` más abajo). Se aplica la MISMA regla que products create /
      // update / bulk: una categoría por tax_type, IVA⊕INC, sin retenciones,
      // una tarifa aplicable por categoría. 400 PROD_TAX_COMBO_001 antes de
      // abrir la transacción: ningún producto ni orden queda a medias.
      const taxCategoryById = new Map<number, ProductTaxComboCategory>(
        (taxCategories as ProductTaxComboCategory[]).map((c) => [c.id, c]),
      );
      for (const item of items ?? []) {
        const ids = normalizeTaxCategoryIds((item as any)?.tax_category_ids);
        if (!ids) continue;
        const lineCategories = ids
          .map((id) => taxCategoryById.get(id))
          .filter((c): c is ProductTaxComboCategory => c != null);
        // C3 (D6): una ICA que el producto YA tenía se conserva; solo se
        // rechaza la ICA nueva (misma regla que products update / bulk-edit).
        // Las asignaciones actuales solo se leen si la línea trae una ICA.
        const existingTaxCategoryIds = lineCategories.some(
          (c) => effectiveTaxType(c.tax_type) === 'ica',
        )
          ? await this.findLineProductTaxCategoryIds(item, taxScopeStoreId)
          : undefined;
        assertProductTaxComboValid(lineCategories, {
          storeId: taxScopeStoreId,
          existingTaxCategoryIds,
        });
      }
    }

    return allowedTaxCategories;
  }

  /**
   * C3 (D6) — IDs de las categorías que el producto de la línea YA tiene
   * asignadas, para que `assertProductTaxComboValid` acepte una ICA legada.
   * El producto se identifica igual que en la OC: `product_id` si viene; si
   * no, el producto no archivado de la tienda por SKU (crudo o recortado) y,
   * en su defecto, por código de barras (mismo orden que `resolveNewLine`).
   * Sin producto existente devuelve `[]`: toda ICA es una asignación nueva.
   */
  private async findLineProductTaxCategoryIds(
    item: unknown,
    storeId: number,
  ): Promise<number[]> {
    const line = (item ?? {}) as {
      product_id?: unknown;
      sku?: unknown;
      barcode?: unknown;
    };
    const db = this.prisma.withoutScope();
    const productId = Number(line.product_id);
    let product: { id: number } | null = null;
    if (Number.isInteger(productId) && productId > 0) {
      product = await db.products.findFirst({
        where: { id: productId, store_id: storeId },
        select: { id: true },
      });
    } else {
      const rawSku = typeof line.sku === 'string' ? line.sku : '';
      const sku = rawSku.trim();
      const barcode =
        typeof line.barcode === 'string' ? line.barcode.trim() : '';
      if (sku) {
        product = await db.products.findFirst({
          where: {
            sku: { in: Array.from(new Set([rawSku, sku])) },
            store_id: storeId,
            state: { not: 'archived' },
          },
          select: { id: true },
        });
      }
      if (!product && barcode) {
        product = await db.products.findFirst({
          where: {
            barcode,
            store_id: storeId,
            state: { not: 'archived' },
          },
          select: { id: true },
        });
      }
    }
    if (!product) return [];
    const assignments = await db.product_tax_assignments.findMany({
      where: { product_id: product.id },
      select: { tax_category_id: true },
    });
    return assignments.map((a: { tax_category_id: number }) => a.tax_category_id);
  }

  /**
   * Resuelve UNA línea nueva (`product_id` vacío + `product_name`): encuentra o
   * crea producto, variante, marca y categorías. Compartida por `create()`
   * (dentro de la transacción de la orden) y por `resolveLines()` (una
   * transacción corta por línea, FUERA de la orden).
   *
   * Idempotente: el SKU y el código de barras se buscan primero entre los
   * productos no archivados y luego entre las variantes, así que repetir la
   * misma línea devuelve el mismo producto/variante y `created = false`.
   *
   * Lecturas por línea (acotadas a `PURCHASE_ORDER_UNRESOLVED_ITEMS_MAX`):
   * producto por SKU, por código de barras y variante por código; marca y
   * categorías solo la primera vez que aparece cada slug (caché del contexto).
   * La tienda, las industrias y las unidades de medida se leen UNA vez por
   * contexto.
   */
  private async resolveNewLine(
    tx: any,
    item: any,
    ctx: LineResolveContext,
    mode: 'create' | 'resolve' = 'create',
    lineIndex?: number,
  ): Promise<{
    product_id: number;
    product_variant_id: number | null;
    created: boolean;
  }> {
    const orderType = ctx.orderType;
    const allowedTaxCategories = ctx.allowedTaxCategories;
    const header = ctx.header;
    let finalProductId: number = item.product_id;
    let finalVariantId: number | null | undefined = item.product_variant_id;
    let created = false;

    const storeId = await ctx.getStoreId(tx);

    // Fase 2: ingredient inheritance for NEW products. The line is an
    // ingredient if the parent order is `ingredient` OR the item opts in
    // explicitly. We then gate that against the store's industries: a
    // store whose `industries` do not support the ingredient capacity
    // (helper: storeIndustriesSupportIngredients) NEVER persists an
    // ingredient product — the flag is silently forced off.
    const itemIsIngredient =
      orderType === 'ingredient' || item.is_ingredient === true;
    let effectiveIsIngredient = false;
    if (itemIsIngredient) {
      effectiveIsIngredient = storeIndustriesSupportIngredients(
        await ctx.getIndustries(tx, storeId),
      );
    }

    // Fase 2: derive purchase_to_stock_factor from the global
    // units_of_measure catalog when BOTH UoM FKs are present. This
    // mirrors ProductsService.derivePurchaseToStockFactor (private in
    // that service) inline so the whole creation stays inside this
    // transaction. The factor is a CRITICAL costing value (purchase →
    // stock at receipt), so the catalog is the source of truth.
    let purchaseToStockFactor: number | undefined;
    if (
      effectiveIsIngredient &&
      item.purchase_uom_id != null &&
      item.stock_uom_id != null
    ) {
      const uomMap = await ctx.loadUoms(tx, [
        item.stock_uom_id,
        item.purchase_uom_id,
      ]);
      const stockUom = uomMap.get(item.stock_uom_id);
      const purchaseUom = uomMap.get(item.purchase_uom_id);
      if (!stockUom || !purchaseUom) {
        throw new BadRequestException(
          'Unidad de medida no encontrada en el catálogo para el insumo.',
        );
      }

      // "Contenido por envase" (cross-dimension): when the purchase unit
      // is a discrete package (`count`, e.g. una bolsita) and the stock
      // unit is a continuous magnitude (`mass`/`volume`, e.g. g/ml), the
      // factor CANNOT be derived from factor_to_base. The operator sends
      // it manually as `purchase_to_stock_factor` (= cuánto contenido
      // trae cada envase, p.ej. 250 g). We trust that value and SKIP the
      // same-dimension validation. The DTO guarantees Int >= 1.
      const manualFactor = item.purchase_to_stock_factor;
      const isCrossDimensionPackaging =
        purchaseUom.dimension === 'count' &&
        (stockUom.dimension === 'mass' || stockUom.dimension === 'volume');

      if (
        manualFactor != null &&
        Number.isInteger(manualFactor) &&
        manualFactor >= 1 &&
        isCrossDimensionPackaging
      ) {
        purchaseToStockFactor = manualFactor;
      } else {
        // Same-dimension (or no manual factor): derive from the catalog
        // and enforce shared dimension so factor_to_base is meaningful.
        // (Validación defensiva intacta para todo caso no cross-dimension.)
        if (stockUom.dimension !== purchaseUom.dimension) {
          throw new BadRequestException(
            `Las unidades de stock (${stockUom.code}) y compra (${purchaseUom.code}) deben pertenecer a la misma dimensión para poder convertirse.`,
          );
        }
        const derived = Math.round(
          Number(purchaseUom.factor_to_base) / Number(stockUom.factor_to_base),
        );
        if (!Number.isFinite(derived) || derived < 1) {
          throw new BadRequestException(
            `Factor de conversión inválido entre ${purchaseUom.code} y ${stockUom.code}: debe ser >= 1.`,
          );
        }
        purchaseToStockFactor = derived;
      }
    }

    // QUI-1017 — un producto que NO es insumo, con stock en masa/volumen y
    // unidad de compra distinta (kg → g), también necesita su factor: antes
    // solo se derivaba para insumos y la recepción lo trataba 1:1. Las líneas
    // con `sale_uoms` ya lo resuelven en `persistSaleUomConfigToProduct`; aquí
    // se cubre el resto. Sin `throw`: si la combinación no es convertible, la
    // recepción la bloquea con un mensaje que nombra el producto.
    let retailUomConfig:
      | { stock_uom_id: number; purchase_uom_id: number; factor?: number }
      | undefined;
    if (
      !effectiveIsIngredient &&
      item.purchase_uom_id != null &&
      item.stock_uom_id != null &&
      (item as { sale_uoms?: unknown }).sale_uoms === undefined
    ) {
      const uomMap = await ctx.loadUoms(tx, [
        item.stock_uom_id,
        item.purchase_uom_id,
      ]);
      const resolution = resolvePurchaseUomFactor({
        stock_uom: uomMap.get(item.stock_uom_id) ?? null,
        purchase_uom: uomMap.get(item.purchase_uom_id) ?? null,
        purchase_to_stock_factor: item.purchase_to_stock_factor,
      });
      if (resolution.kind !== 'not_applicable') {
        retailUomConfig = {
          stock_uom_id: item.stock_uom_id,
          purchase_uom_id: item.purchase_uom_id,
          factor: resolution.kind === 'ok' ? resolution.factor : undefined,
        };
      }
    }

    // Producto existente: primero por SKU y, si no, por código de barras.
    // Sin el respaldo por código, una línea "nueva" cuyo código ya tiene
    // un producto no archivado (otra factura, o la misma línea repetida
    // en esta OC) intentaba crear un duplicado y moría en P2002.
    const normalizedBarcode =
      typeof item.barcode === 'string' ? item.barcode.trim() : '';
    // Sin SKU no se busca por SKU: `sku: undefined` hace que Prisma ignore
    // el filtro y la línea se uniría a cualquier producto de la tienda.
    const normalizedSku = typeof item.sku === 'string' ? item.sku.trim() : '';
    // Se busca por el SKU crudo Y por el recortado: un producto que quedó
    // guardado con espacios («ABC ») sigue siendo el dueño del SKU. Al crear se
    // usa el recortado (`desiredSku`), así que no nacen más con espacios.
    const skuCandidates = normalizedSku
      ? Array.from(new Set([item.sku as string, normalizedSku]))
      : [];
    const existingProduct =
      (normalizedSku
        ? await tx.products.findFirst({
            where: {
              sku: { in: skuCandidates },
              store_id: storeId,
              state: { not: 'archived' },
            },
          })
        : null) ??
      (normalizedBarcode
        ? await tx.products.findFirst({
            where: {
              barcode: normalizedBarcode,
              store_id: storeId,
              state: { not: 'archived' },
            },
          })
        : null);

    // QUI-486 (bulk): un SKU / código de barras puede pertenecer a una
    // VARIANTE y no a un producto. Solo se consulta si ningún producto
    // lo reclamó (el producto gana, como siempre). Sin esto la línea caía
    // al alta de producto y creaba un duplicado con el SKU de la variante.
    const matchedVariant = existingProduct
      ? null
      : await this.findVariantByCode(
          tx,
          storeId,
          typeof item.sku === 'string' ? item.sku : '',
          normalizedBarcode,
        );
    if (matchedVariant) {
      finalVariantId = matchedVariant.id;
    }

    const availableForEcommerce = normalizeBool(
      item.available_for_ecommerce ?? true,
      true,
    );
    const isOnSale = normalizeBool((item as any).is_on_sale, false);
    const productType = normalizeProductType((item as any).product_type);
    const trackInventory =
      productType === 'service'
        ? false
        : normalizeBool((item as any).track_inventory, true);
    const pricingType = normalizePricingType((item as any).pricing_type);
    const isFeatured = normalizeBool((item as any).is_featured, false);
    const allowPosPriceOverride = normalizeBool(
      (item as any).allow_pos_price_override,
      false,
    );
    const hasMultiplePriceTiers = normalizeBool(
      (item as any).has_multiple_price_tiers,
      false,
    );
    const itemTaxCategoryIds = normalizeTaxCategoryIds(
      (item as any).tax_category_ids,
    );

    // Normalize State
    let productState: any = 'active';
    if (item.state && typeof item.state === 'string') {
      const s = normalizeText(item.state);
      if (s === 'activo' || s === 'active' || s === 'habilitado')
        productState = 'active';
      else if (s === 'inactivo' || s === 'inactive' || s === 'deshabilitado')
        productState = 'inactive';
      else if (s === 'archivado' || s === 'archived') productState = 'archived';
    }

    // Price calculation
    //
    // QUI-661 + QUI-645: the cost a NEW product is born with must be the
    // same NET, discounted figure the line persists in `unit_cost` — not
    // the gross `unit_price`. Using the gross price anchored the product's
    // margin to a cost it never had: with IVA included or a supplier
    // discount, `cost_price` came out above what the FIFO layer would
    // capitalize, so the product was born with an understated margin.
    // The header discount is prorated in the totals pass below; here we
    // honour the line's own discount and the include/added VAT mode,
    // which is what `resolveLineTaxes` owns.
    let basePrice = item.base_price || 0;
    const cost = this.resolveLineTaxes(item, header).unit_price_net;
    let margin = item.profit_margin || 0;
    if (margin > 0 && margin < 1) margin = margin * 100;

    // QUI-645: a NEW product with margin 0 is a deliberate decision, not
    // a missing value — it is born priced at cost and the operator can
    // raise it later. So the price is derived whenever a base price was
    // not pinned, including `margin === 0`, instead of leaving
    // `base_price = 0` (which read as "free" in the catalog).
    //
    // QUI-648 — el costo se lleva a la ESCALA en la que el producto
    // publica su precio antes de derivar `base_price`, porque el destino
    // de este número es `products.base_price` (líneas de abajo) y esa
    // columna vale por `price_unit_quantity` unidades de stock. Sobre un
    // producto existente vendido por metro, derivar desde el costo crudo
    // le reescribía el precio del metro con el del milímetro. Un producto
    // NUEVO nace siempre en escala 1 —el DTO de la orden de compra no
    // tiene `price_unit_quantity`—, así que ahí `resolvePricedUnits`
    // devuelve 1 y el resultado es el histórico.
    const basePriceScale = resolvePricedUnits(
      null,
      (existingProduct as { price_unit_quantity?: number | null } | null)
        ?.price_unit_quantity,
    );
    // `cost` vale por unidad de COMPRA (lo que dice la línea), pero
    // `products.cost_price` vale por unidad de STOCK: costo de ventas,
    // valorización y stock inicial lo multiplican por cantidades de stock.
    // Un existente comprado en kg con stock en g recibía el costo del kilo
    // como costo del gramo (×1000) y, por la escala de arriba, un precio
    // ×1000. Se usa la MISMA aritmética de la recepción.
    //
    // QUI-1017 — para el existente se resuelve con sus unidades del catálogo
    // (factor real aunque no sea insumo). Si su configuración no es
    // convertible (masa/volumen sin unidad de compra), NO se reescribe el
    // costo: un costo de unidad desconocida terminaba en `cost_price` y de ahí
    // en el costo de cada venta. Un producto NUEVO no insumo con unidades
    // convertibles nace con el costo por unidad de stock.
    let productCost: number;
    if (existingProduct) {
      const existingUoms = await this.loadProductUomRelations(
        tx,
        ctx,
        existingProduct,
      );
      const existingResolution = resolvePurchaseUomFactor({
        ...existingUoms,
        purchase_to_stock_factor: existingProduct.purchase_to_stock_factor,
      });
      productCost =
        existingResolution.kind === 'blocked'
          ? 0
          : PurchaseOrdersService.applyUoMConversion(
              { ...existingProduct, ...existingUoms },
              1,
              cost,
            ).stockUnitCost;
    } else {
      productCost = retailUomConfig?.factor
        ? roundUomMoney(cost / retailUomConfig.factor)
        : cost;
    }
    if (productCost > 0 && (!item.base_price || item.base_price === 0)) {
      basePrice = productCost * basePriceScale * (1 + margin / 100);
    }

    // Resolve Brand: derive a deterministic slug (mirrors the categories
    // block below) and search/create scoped by store_id. `brands` requires
    // a non-null `slug` and enforces @@unique([store_id, slug]) +
    // @@unique([store_id, name]); searching and creating by slug+store_id
    // keeps a PO-created brand indistinguishable from a UI-created one.
    let brandId: number | undefined;
    // Modo `resolve` sobre un producto EXISTENTE: es de solo lectura, no se
    // crean marcas ni categorías que el producto nunca recibirá.
    const readOnlyExisting = mode === 'resolve' && !!existingProduct;
    // Línea a variante: no se toca catálogo (ni marca ni categorías).
    if (!matchedVariant && !readOnlyExisting && item.brand_name?.trim()) {
      const brandName = item.brand_name.trim();
      const brandSlug = generateSlug(brandName);
      if (brandSlug) {
        const cachedBrandId = ctx.brands.get(brandSlug);
        if (cachedBrandId !== undefined) {
          brandId = cachedBrandId;
        } else {
          // Also the slug older imports saved for accented names ("nestl")
          // and the name itself, like the bulk product import (S23).
          const brand = await tx.brands.findFirst({
            where: {
              store_id: storeId,
              OR: [
                { slug: { in: slugLookupCandidates(brandName) } },
                { name: { equals: brandName, mode: 'insensitive' } },
              ],
            },
          });
          if (brand) {
            brandId = brand.id;
          } else {
            const newBrand = await tx.brands.create({
              data: {
                name: toTitleCase(brandName),
                slug: brandSlug,
                store_id: storeId,
                description: 'Creada automáticamente por carga masiva PO',
                state: 'active',
              },
            });
            brandId = newBrand.id;
          }
          ctx.brands.set(brandSlug, brandId as number);
        }
      }
    }

    // Resolve Categories: split by ",", trim + lowercase for search, Title Case for creation
    const categoryIds: number[] = [];
    const categoryNames =
      typeof item.category_names === 'string' ? item.category_names : '';
    const hasCategoryNames =
      !matchedVariant && !readOnlyExisting && categoryNames.trim().length > 0;
    if (hasCategoryNames) {
      const names = categoryNames
        .split(',')
        .map((n) => n.trim())
        .filter((n) => n);
      for (const name of names) {
        const normalizedCatName = name.toLowerCase();
        const slug = normalizedCatName
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/(^-|-$)+/g, '');

        // Search by slug (already lowercase/normalized)
        let catId = ctx.categories.get(slug);
        if (catId === undefined) {
          const cat = await tx.categories.findFirst({
            where: { slug: slug, store_id: storeId },
          });
          if (cat) {
            catId = cat.id;
          } else {
            const newCat = await tx.categories.create({
              data: {
                name: toTitleCase(name),
                slug: slug,
                store_id: storeId,
                state: 'active',
              },
            });
            catId = newCat.id;
          }
          ctx.categories.set(slug, catId as number);
        }
        categoryIds.push(catId as number);
      }
    }

    // Las categorías ya se validaron ANTES de abrir la transacción
    // (`allowedTaxCategories`): acá solo se toman las que sobrevivieron.
    // Leerlas de nuevo con `tx` volvería a aplicar el alcance de tienda
    // que dejaba fuera a las de nivel ORGANIZACIÓN.
    const taxCategoryIds = itemTaxCategoryIds?.filter((id) =>
      allowedTaxCategories.has(id),
    );

    if (matchedVariant) {
      // La línea compra la variante: se enlaza al producto padre y no se
      // toca ni se crea ningún producto.
      finalProductId = matchedVariant.product_id;
    } else if (existingProduct && mode === 'resolve') {
      // `resolve-lines` corre FUERA de la orden y confirma por fila: si la OC
      // nunca se crea, el catálogo no puede haber cambiado. Un producto
      // existente solo devuelve sus ids; create() es quien lo actualiza.
      finalProductId = existingProduct.id;
      // Mismo guard que create(): el padre con variantes exige elegir variante.
      await this.assertNoBaseLineOnVariantProduct(
        tx,
        [
          {
            product_id: existingProduct.id,
            product_variant_id: finalVariantId,
          },
        ],
        { stage: 'create' },
      );
    } else if (existingProduct) {
      finalProductId = existingProduct.id;
      // Update existing product with new metadata if provided
      const productUpdateData: any = {
        state: productState,
        weight: item.weight || existingProduct.weight,
        brand_id: brandId !== undefined ? brandId : existingProduct.brand_id,
        base_price: basePrice > 0 ? basePrice : existingProduct.base_price,
        profit_margin: margin > 0 ? margin : existingProduct.profit_margin,
        cost_price: productCost > 0 ? productCost : existingProduct.cost_price,
        description: item.product_description || existingProduct.description,
      };

      if ((item as any).available_for_ecommerce !== undefined) {
        productUpdateData.available_for_ecommerce = availableForEcommerce;
      }
      if ((item as any).is_on_sale !== undefined) {
        productUpdateData.is_on_sale = isOnSale;
      }
      if (item.sale_price !== undefined) {
        productUpdateData.sale_price = item.sale_price;
      }

      if ((item as any).product_type !== undefined) {
        productUpdateData.product_type = productType;
      }
      if (
        (item as any).track_inventory !== undefined ||
        (item as any).product_type !== undefined
      ) {
        productUpdateData.track_inventory = trackInventory;
      }
      if ((item as any).pricing_type !== undefined) {
        productUpdateData.pricing_type = pricingType;
      }
      if ((item as any).is_featured !== undefined) {
        productUpdateData.is_featured = isFeatured;
      }
      if ((item as any).allow_pos_price_override !== undefined) {
        productUpdateData.allow_pos_price_override = allowPosPriceOverride;
      }
      if ((item as any).has_multiple_price_tiers !== undefined) {
        productUpdateData.has_multiple_price_tiers = hasMultiplePriceTiers;
      }

      if (hasCategoryNames) {
        productUpdateData.product_categories = {
          deleteMany: {},
          create: categoryIds.map((id) => ({ category_id: id })),
        };
      }

      const readTaxes = async (): Promise<ProductTaxState['assignments']> =>
        (
          await tx.product_tax_assignments.findMany({
            where: { product_id: existingProduct.id },
            select: {
              tax_category_id: true,
              is_inclusive: true,
              tax_categories: { select: { name: true } },
            },
            orderBy: { tax_category_id: 'asc' },
          })
        ).map((row: any) => ({
          tax_category_id: row.tax_category_id,
          name: row.tax_categories?.name ?? null,
          is_inclusive: row.is_inclusive === true,
        }));
      const taxesBefore = taxCategoryIds !== undefined ? await readTaxes() : null;

      if (taxCategoryIds !== undefined && taxesBefore) {
        // QUI-1208 — un producto con IVA deja de ser «Excluido de IVA», igual
        // que al editarlo o importarlo (`ProductsService.resolveIvaExcluded`).
        const endsIvaExclusion =
          existingProduct.iva_excluded === true &&
          taxCategoryIds.some((id) => allowedTaxCategories.get(id) === 'iva');
        if (canApproveTaxesInContext()) {
          productUpdateData.product_tax_assignments = {
            deleteMany: {},
            create: taxCategoryIds.map((id) => ({ tax_category_id: id })),
          };
          if (endsIvaExclusion) productUpdateData.iva_excluded = false;
        } else if (
          // T37.5: la compra se crea; el impuesto del producto se queda igual.
          endsIvaExclusion ||
          taxesBefore.length !== taxCategoryIds.length ||
          taxesBefore.some((row) => !taxCategoryIds.includes(row.tax_category_id))
        ) {
          ctx.keptTaxProducts.add(existingProduct.name);
        }
      }

      // Insumo (configure de producto existente): persistir la config UoM
      // + factor en el producto YA en el create. `purchase_order_items` no
      // almacena `purchase_to_stock_factor`, y el caso cross-dimension
      // (count→mass/volume) NO es re-derivable del catálogo en receive, por
      // lo que el producto es el único portador del factor hasta la
      // recepción. resolveUoMConversion exige `is_ingredient=true` + factor
      // para multiplicar, así que ambos deben quedar en el producto aquí.
      // (syncIngredientConfigOnReceipt sigue como backfill de labels /
      // same-dimension al recibir.) No se neutraliza pricing/ecommerce del
      // producto existente para no clobberear su config de venta.
      // QUI-1017 — no insumo: se completa la unidad de compra y su factor
      // SOLO si la línea declara la misma unidad de stock que ya tiene el
      // producto. Cambiar la unidad de stock de un producto con existencias
      // exige convertirlas (`persistSaleUomConfigToProduct`), no se hace aquí.
      if (
        retailUomConfig &&
        existingProduct.stock_uom_id != null &&
        Number(existingProduct.stock_uom_id) ===
          Number(retailUomConfig.stock_uom_id)
      ) {
        productUpdateData.purchase_uom_id = retailUomConfig.purchase_uom_id;
        if (retailUomConfig.factor != null) {
          productUpdateData.purchase_to_stock_factor = retailUomConfig.factor;
        }
      }

      if (effectiveIsIngredient) {
        productUpdateData.is_ingredient = true;
        if (item.purchase_uom_id != null) {
          productUpdateData.purchase_uom_id = item.purchase_uom_id;
        }
        if (item.stock_uom_id != null) {
          productUpdateData.stock_uom_id = item.stock_uom_id;
        }
        if (purchaseToStockFactor != null) {
          productUpdateData.purchase_to_stock_factor = purchaseToStockFactor;
        }
      }

      // Regla del dueño: un insumo (vendible o no) nunca se publica ni se
      // destaca en la tienda en línea.
      if (effectiveIsIngredient || existingProduct.is_ingredient === true) {
        productUpdateData.available_for_ecommerce = false;
        productUpdateData.is_featured = false;
      }

      await tx.products.update({
        where: { id: existingProduct.id },
        data: productUpdateData,
      });

      // QUI-1209 — el mismo registro que deja el formulario, el Excel y Vex.
      if (taxesBefore) {
        const before: ProductTaxState = {
          assignments: taxesBefore,
          iva_excluded: existingProduct.iva_excluded === true,
          fiscal_category_code: existingProduct.fiscal_category_code ?? null,
        };
        const after: ProductTaxState = {
          ...before,
          assignments: await readTaxes(),
          iva_excluded: productUpdateData.iva_excluded ?? before.iva_excluded,
        };
        if (!sameProductTaxState(before, after)) {
          const context = RequestContextService.getContext();
          await tx.audit_logs.create({
            data: {
              user_id: context?.user_id ?? null,
              store_id: storeId,
              organization_id: context?.organization_id ?? null,
              action: PRODUCT_TAX_CHANGE_ACTION,
              resource: 'products',
              resource_id: existingProduct.id,
              request_id: RequestContextService.getRequestId() ?? null,
              old_values: productTaxStateJson(before),
              new_values: productTaxStateJson(after),
              metadata: {
                via: 'compra',
                batch_id: ctx.taxBatchId,
                reason: null,
                product_name: existingProduct.name,
              },
            },
          });
        }
      }
    } else {
      // Fase 2: a pure ingredient neutralizes every retail-sale
      // construct (mirrors ProductsService.sanitizeIngredientPayload)
      // and carries the UoM FKs + derived factor. Retail lines
      // (effectiveIsIngredient === false) keep the exact legacy values.
      const ingredientOverrides = effectiveIsIngredient
        ? {
            is_ingredient: true,
            is_sellable: false,
            // Un insumo creado desde la compra nace con naturaleza Insumo:
            // nunca aparece en canales de venta.
            usage_nature: 'supply' as const,
            purchase_uom_id: item.purchase_uom_id ?? null,
            stock_uom_id: item.stock_uom_id ?? null,
            purchase_to_stock_factor: purchaseToStockFactor ?? null,
            base_price: 0,
            sale_price: 0,
            is_on_sale: false,
            available_for_ecommerce: false,
            is_featured: false,
            allow_pos_price_override: false,
            has_multiple_price_tiers: false,
          }
        : {
            base_price: basePrice,
            sale_price: item.sale_price || 0,
            is_on_sale: isOnSale,
            available_for_ecommerce: availableForEcommerce,
            is_featured: isFeatured,
            allow_pos_price_override: allowPosPriceOverride,
            has_multiple_price_tiers: hasMultiplePriceTiers,
          };

      // ===== A.7 — la colisión de SKU no puede terminar en un 500 =====
      //
      // La unicidad de `products` (store_id, sku) es un índice único
      // PARCIAL `WHERE state <> 'archived'`: un producto ARCHIVADO ya no
      // ocupa su SKU, así que la OC no lo «actualiza» ni choca con él: crea
      // uno nuevo. Un dueño NO archivado del SKU o del código es colisión.
      //
      // El chequeo previo por línea (`skuOwner` / `variantSkuOwner`) se
      // ELIMINÓ por redundante: `existingProduct` ya buscó EXACTAMENTE ese
      // SKU entre los no archivados (si lo tuviera, la línea se unió a él) y
      // `findVariantByCode` ya buscó una variante con ese SKU (si la tuviera,
      // la línea se enlazó a ella). Llegar acá significa que nadie lo ocupa;
      // si otra petición lo toma entre la lectura y el INSERT, el mapeo del
      // P2002 de abajo lo devuelve como PROD_SKU_COLLISION_001.
      // SKU recortado (la búsqueda ya lo trata así) y, si no hay, uno generado
      // único por línea: `Date.now()` solo se repetía entre dos líneas del mismo
      // milisegundo.
      const desiredSku =
        normalizedSku ||
        `GEN-${Date.now()}-${lineIndex ?? 0}-${Math.random()
          .toString(36)
          .slice(2, 6)}`;

      let newProduct: { id: number };
      try {
        newProduct = await tx.products.create({
          data: {
            name: item.product_name,
            slug:
              item.product_name
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/(^-|-$)+/g, '') + `-${Date.now()}`,
            description: item.product_description || '',
            sku: desiredSku,
            barcode: item.barcode || undefined,
            // QUI-1017 — por unidad de STOCK cuando la línea trae unidades
            // convertibles (no insumo); si no, el histórico (`cost`).
            cost_price: retailUomConfig?.factor ? productCost : cost,
            ...(retailUomConfig
              ? {
                  stock_uom_id: retailUomConfig.stock_uom_id,
                  purchase_uom_id: retailUomConfig.purchase_uom_id,
                  purchase_to_stock_factor: retailUomConfig.factor ?? null,
                }
              : {}),
            profit_margin: margin,
            stock_quantity: 0,
            state: productState,
            store_id: storeId,
            weight: item.weight || 0,
            product_type: productType,
            track_inventory: trackInventory,
            min_stock_level:
              item.min_stock_level !== undefined &&
              item.min_stock_level !== null
                ? Number(item.min_stock_level)
                : 0,
            pricing_type: pricingType,
            brand_id: brandId,
            ...ingredientOverrides,
            product_categories: {
              create: categoryIds.map((id) => ({ category_id: id })),
            },
            product_tax_assignments:
              taxCategoryIds !== undefined
                ? {
                    create: taxCategoryIds.map((id) => ({
                      tax_category_id: id,
                    })),
                  }
                : undefined,
          },
        });
      } catch (error: any) {
        // Carrera: entre la comprobación de arriba y este INSERT otra
        // petición pudo tomar el SKU. Se mapea igual, pero SIN volver a
        // consultar: el P2002 ya abortó la transacción de Postgres y
        // cualquier lectura posterior fallaría con "current transaction is
        // aborted". El código y el SKU bastan para que el frontend
        // reintente o mande al catálogo.
        //
        // El filtro por `target` es deliberadamente estrecho: mapear todo
        // P2002 escondería colisiones de `slug` o `barcode`, que exigen
        // otra explicación y otro remedio.
        const rawTarget = error?.meta?.target;
        const constraint = error?.meta?.driverAdapterError?.cause?.constraint;
        const targetText = [
          Array.isArray(rawTarget) ? rawTarget.join(', ') : rawTarget,
          // Driver adapter: { fields: [...] } o { index: '<nombre>' }.
          constraint ? JSON.stringify(constraint) : undefined,
        ]
          .filter((v) => typeof v === 'string' && v)
          .join(' ');
        const hitsSku = targetText.includes('sku');
        const hitsBarcode = targetText.includes('barcode');
        if (error?.code === 'P2002' && hitsBarcode) {
          throw new VendixHttpException(
            ErrorCodes.PROD_BARCODE_DUP_001,
            'El código de barras ya está en uso por otro producto de la tienda.',
            { concurrent: true },
          );
        }
        if (error?.code === 'P2002' && hitsSku) {
          throw new VendixHttpException(
            ErrorCodes.PROD_SKU_COLLISION_001,
            `El SKU «${desiredSku}» quedó ocupado por otra operación mientras se creaba el producto.`,
            { sku: desiredSku, concurrent: true },
          );
        }
        throw error;
      }
      finalProductId = newProduct.id;
      created = true;
    }

    return {
      product_id: finalProductId,
      product_variant_id: finalVariantId ?? null,
      created,
    };
  }

  /**
   * QUI-1004 — carga masiva de compras: a qué producto EXISTENTE de la tienda
   * del contexto corresponde cada fila, o si se creará (`will_create`) al
   * crear la OC. Solo lectura; la tienda sale del
   * contexto, nunca del cuerpo. Detalle por fila con HTTP 200.
   */
  async checkBulkLines(
    dto: CheckBulkPurchaseLinesDto,
  ): Promise<{ items: CheckBulkLineResult[] }> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      throw new BadRequestException(
        'No se pudo resolver la tienda de la petición para validar las líneas.',
      );
    }
    const items = await matchBulkPurchaseLines(
      this.prisma,
      storeId,
      dto.items ?? [],
    );
    return { items };
  }

  /**
   * `POST store/orders/purchase-orders/resolve-lines`. Resuelve (encuentra o
   * crea) producto, variante, marca y categorías de un lote de líneas NUEVAS
   * fuera de la transacción de la orden, para que una compra de miles de líneas
   * no tenga que crear todo el catálogo dentro de UNA transacción.
   *
   * Cada línea corre en su propia transacción corta: un error en una fila no
   * revierte las demás y se devuelve por fila (HTTP 200). Idempotente: una
   * segunda llamada con el mismo SKU no crea nada y devuelve los mismos ids.
   */
  async resolveLines(
    dto: ResolvePurchaseOrderLinesDto,
  ): Promise<{ items: ResolveLineResult[] }> {
    const organizationId = RequestContextService.getOrganizationId();
    if (!organizationId) {
      throw new BadRequestException('Organization ID not found in context');
    }
    const items = dto.items ?? [];

    // La tienda es SIEMPRE la del contexto de la petición: `$transaction` de
    // StorePrismaService no lleva alcance, así que nada de lo que llegue en el
    // cuerpo (ubicación, organización) puede decidir en qué tienda se escribe.
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      throw new BadRequestException(
        'No se pudo resolver la tienda de la petición para resolver las líneas.',
      );
    }
    if (dto.location_id) {
      // ANTES de abrir cualquier transacción: la bodega debe ser de la
      // organización del contexto y de esta tienda (o de toda la organización,
      // `store_id` nulo), la misma frontera que aplica create().
      const location = await this.prisma
        .withoutScope()
        .inventory_locations.findFirst({
          where: {
            id: dto.location_id,
            organization_id: organizationId,
            OR: [{ store_id: storeId }, { store_id: null }],
          },
          select: { id: true },
        });
      if (!location) {
        throw new BadRequestException(
          `La bodega con ID ${dto.location_id} no existe o no pertenece a esta tienda.`,
        );
      }
    }

    // Las categorías de impuesto se validan en un solo viaje; si el lote falla
    // por una línea, se revalida línea a línea para que el error sea POR FILA y
    // las demás sigan (mismo contrato de detalle por fila que el resto).
    const rowErrors = new Map<number, { code: string; message: string }>();
    const needsResolve = (item: any) =>
      !(Number(item?.product_id) > 0) && !!item?.product_name;
    const toValidate = items.filter(needsResolve);
    let allowedTaxCategories: Map<number, string>;
    try {
      allowedTaxCategories = await this.validateLineTaxCategories(
        toValidate,
        dto.location_id,
        storeId,
      );
    } catch (error: any) {
      if (typeof error?.getStatus !== 'function') throw error;
      allowedTaxCategories = new Map<number, string>();
      for (let index = 0; index < items.length; index++) {
        if (!needsResolve(items[index])) continue;
        try {
          const ok = await this.validateLineTaxCategories(
            [items[index]],
            dto.location_id,
            storeId,
          );
          for (const [id, type] of ok) allowedTaxCategories.set(id, type);
        } catch (rowError: any) {
          if (typeof rowError?.getStatus !== 'function') throw rowError;
          rowErrors.set(index, errorToRowError(rowError));
        }
      }
    }
    const header = { prices_include_tax: dto.prices_include_tax };
    const ctx = new LineResolveContext({
      organizationId,
      locationId: dto.location_id,
      storeId,
      orderType: dto.order_type ?? 'retail',
      header,
      allowedTaxCategories,
    });

    const results: ResolveLineResult[] = [];
    for (let index = 0; index < items.length; index++) {
      const item: any = items[index];
      if (Number(item.product_id) > 0) {
        // Ya resuelta: se devuelve tal cual, sin tocar la base.
        results.push({
          index,
          product_id: Number(item.product_id),
          product_variant_id: item.product_variant_id ?? null,
          created: false,
        });
        continue;
      }
      if (!item.product_name) {
        results.push({
          index,
          product_id: null,
          product_variant_id: null,
          created: false,
          error: {
            code: ErrorCodes.SYS_VALIDATION_001.code,
            message:
              'La línea no trae product_id ni product_name: no hay nada que resolver.',
          },
        });
        continue;
      }
      const rowError = rowErrors.get(index);
      if (rowError) {
        results.push({
          index,
          product_id: null,
          product_variant_id: null,
          created: false,
          error: rowError,
        });
        continue;
      }
      try {
        const resolved = await this.prisma.$transaction(
          (tx) => this.resolveNewLine(tx, item, ctx, 'resolve', index),
          { timeout: 60_000, maxWait: 10_000 },
        );
        results.push({ index, ...resolved });
      } catch (error: any) {
        // La transacción de la fila se revirtió: una marca o categoría creada
        // en ella ya no existe, así que su id cacheado dejó de ser válido.
        ctx.brands.clear();
        ctx.categories.clear();
        results.push({
          index,
          product_id: null,
          product_variant_id: null,
          created: false,
          error: errorToRowError(error),
        });
      }
    }
    return { items: results };
  }

  /**
   * Tienda contra la que se valida el alcance de las categorías de impuesto
   * cuando el contexto no la trae (la puerta de ORGANIZACIÓN llama a `create()`
   * directamente). Replica la cascada que el bloque de alta de productos usa
   * dentro de la transacción: ubicación → tienda, y si no, la primera tienda
   * de la organización. Lee sin alcance porque con contexto de organización el
   * cliente de tienda rechazaría `inventory_locations`.
   */
  private async resolveTaxScopeStoreId(
    dto: CreatePurchaseOrderDto,
  ): Promise<number | null> {
    const organizationId = RequestContextService.getOrganizationId();
    if (dto.location_id) {
      const location = await this.prisma
        .withoutScope()
        .inventory_locations.findUnique({
          where: { id: dto.location_id },
          select: {
            store_id: true,
            stores: { select: { organization_id: true } },
          },
        });
      // La ubicación tiene que ser del inquilino: si no, no sirve como ancla.
      if (
        location?.store_id &&
        (!organizationId || location.stores?.organization_id === organizationId)
      ) {
        return location.store_id;
      }
    }
    if (!organizationId) return null;
    const firstStore = await this.prisma.withoutScope().stores.findFirst({
      where: { organization_id: organizationId },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return firstStore?.id ?? null;
  }

  /**
   * Contexto de `create_purchase_orders` (solo lecturas, todo de esta tienda).
   * `purchase_factor` es el mismo que aplicará la recepción; `uom_block` dice
   * por qué el producto no se podría recibir todavía.
   */
  async loadBulkPurchaseContextForAgent(
    params: Omit<Parameters<typeof loadBulkPurchaseContext>[1], 'store_id'>,
  ) {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const context = await loadBulkPurchaseContext(this.prisma, {
      ...params,
      store_id,
    });
    return {
      ...context,
      products: context.products.map((product) => {
        const uom = resolvePurchaseUomFactor(product);
        return {
          ...product,
          uom_block: uom.kind === 'blocked' ? uom.reason : null,
          purchase_factor:
            uom.kind === 'blocked'
              ? 1
              : PurchaseOrdersService.applyUoMConversion(product, 1, 1)
                  .purchaseFactor,
        };
      }),
    };
  }

  /**
   * Con `options.tx` (importador universal, u4-07) la orden se escribe entera
   * en la transacción del llamador: este método no abre otra. Ese cliente no
   * trae alcance de tienda, así que la tienda se comprueba aquí
   * ({@link assertCallerTxScope}). Lo que hoy ocurre tras el commit cambia así:
   * la auditoría y la solicitud de aprobación van en la misma transacción, y el
   * aviso al personal no se emite (la orden aún puede deshacerse). Nunca acepta
   * anticipo ni plan de pago. Sin `tx`, todo sigue igual.
   */
  async create(
    createPurchaseOrderDto: CreatePurchaseOrderDto,
    options: { tx?: Prisma.TransactionClient } = {},
  ) {
    const callerTx = options.tx;
    // ===== C.7 — la regla de flete e impuesto se valida en el SERVICIO =====
    //
    // `IsValidFreightAndTax` protege la puerta HTTP de tienda, pero hay una
    // segunda puerta al mismo flujo: `OrgPurchaseOrdersService.create()` arma el
    // DTO campo por campo y llama a este método directamente, sin volver a pasar
    // por el `ValidationPipe`. Ningún decorador nuevo se aplica por esa puerta.
    // Validar acá es lo único que hace que las dos acepten y rechacen igual.
    const freightContractError = validateFreightAndTaxHeader(
      createPurchaseOrderDto as {
        shipping_cost?: number;
        shipping_cost_allocation?: string;
        prices_include_tax?: boolean;
        items?: Array<{ tax_rate?: number } | null | undefined>;
      },
    );
    if (freightContractError) {
      throw new BadRequestException(freightContractError);
    }

    // Tope de líneas SIN resolver (product_id vacío): cada una crea producto,
    // marca y categorías dentro de la transacción de la orden. Más de eso va
    // primero a `POST .../resolve-lines` en lotes y recién después a `create`.
    const unresolvedCount = (createPurchaseOrderDto.items ?? []).filter(
      (item) => !item?.product_id,
    ).length;
    if (unresolvedCount > PURCHASE_ORDER_UNRESOLVED_ITEMS_MAX) {
      throw new BadRequestException(
        `La orden trae ${unresolvedCount} líneas sin resolver (product_id vacío) y el máximo es ${PURCHASE_ORDER_UNRESOLVED_ITEMS_MAX} por solicitud. Resuelve primero los productos nuevos con POST /store/orders/purchase-orders/resolve-lines (lotes de hasta ${PURCHASE_ORDER_UNRESOLVED_ITEMS_MAX}) y envía la orden con los product_id ya asignados.`,
      );
    }

    // QUI-647 — timezone de la tienda para comparar las fechas del plan de
    // pago contra "hoy" en el CALENDARIO local (fecha-sólo, sin convertir a
    // instante: pasar a UTC correría la fecha un día en tiendas con offset
    // negativo). Se resuelve ANTES del $transaction para no abrir una segunda
    // lectura dentro de la transacción, y SOLO cuando el plan trae fechas que
    // validar (deferred/installments) — un plan immediate/partial o una orden
    // sin plan no paga la consulta de settings.
    const ctxStoreId = RequestContextService.getStoreId();
    if (callerTx) {
      await this.assertCallerTxScope(callerTx, createPurchaseOrderDto);
    }
    const planNeedsDateValidation =
      createPurchaseOrderDto.payment_plan === 'deferred' ||
      createPurchaseOrderDto.payment_plan === 'installments' ||
      // QUI-647 — abono parcial con fecha del saldo: `payment_due_date` es
      // opcional, pero si viene hay que compararla contra "hoy" en la timezone
      // de la tienda (misma regla que deferred).
      (createPurchaseOrderDto.payment_plan === 'partial' &&
        !!createPurchaseOrderDto.payment_due_date);
    const storeTz =
      planNeedsDateValidation && ctxStoreId
        ? await resolveStoreTimezone(this.prisma, ctxStoreId)
        : DEFAULT_STORE_TIMEZONE;

    const allowedTaxCategories = await this.validateLineTaxCategories(
      createPurchaseOrderDto.items,
      createPurchaseOrderDto.location_id,
      ctxStoreId,
    );

    // La transacción devuelve la orden + (si hubo abono) el pago de anticipo
    // registrado: el evento contable se emite por FUERA, después del commit.
    const txResult = await this.runInTransaction(
      callerTx,
      async (
        tx,
      ): Promise<{
        order: any;
        advance: { paymentId: number; amount: number } | null;
        // C.11 — el modo de flete SOLICITADO y el APLICADO salen de la
        // transacción para sellarse en la auditoría: la degradación
        // `prorate → expense` ocurre acá dentro y después no es observable.
        freight: {
          requested: ShippingCostAllocation | null;
          applied: ShippingCostAllocation | null;
          shares: number[];
          total: number;
        };
        keptTaxProducts: string[];
      }> => {
        let advanceToRegister: {
          paymentId: number;
          amount: number;
        } | null = null;
        // 1. Process items to handle new product creation
        const processedItems: any[] = [];
        const organization_id = RequestContextService.getOrganizationId();

        if (!organization_id) {
          throw new BadRequestException('Organization ID not found in context');
        }

        // QUI-486: rechazo temprano — la OC inválida no llega a nacer, así el
        // operador no queda con una orden `approved` que nunca podrá recibir.
        await this.assertNoBaseLineOnVariantProduct(
          tx,
          createPurchaseOrderDto.items,
          { stage: 'create' },
        );

        // Fase 2: read order_type up-front so the new-product creation block
        // (below) can inherit ingredient flags. Defaults to `retail` for
        // backward compat; new orders from the POP modal always carry a value.
        const orderType =
          (createPurchaseOrderDto as any).order_type ?? 'retail';

        // FASE A — resolver las líneas nuevas (producto / variante / marca /
        // categorías). Tienda, industrias, unidades, marcas y categorías se leen
        // UNA vez por contexto; el resto (SKU, código, variante) es por línea y
        // está acotado a PURCHASE_ORDER_UNRESOLVED_ITEMS_MAX líneas sin resolver.
        const lineCtx = new LineResolveContext({
          organizationId: organization_id,
          locationId: createPurchaseOrderDto.location_id,
          orderType,
          header: createPurchaseOrderDto,
          allowedTaxCategories,
        });
        const resolvedLines: Array<{
          item: any;
          productId: number;
          variantId: number | null | undefined;
        }> = [];
        let lineIndexInOrder = -1;
        for (const item of createPurchaseOrderDto.items) {
          lineIndexInOrder++;
          let finalProductId = item.product_id;
          let finalVariantId: number | null | undefined = (item as any)
            .product_variant_id;

          // If product_id is 0 or missing, and we have name/sku, create the product
          if ((!finalProductId || finalProductId === 0) && item.product_name) {
            const resolved = await this.resolveNewLine(
              tx,
              item,
              lineCtx,
              'create',
              lineIndexInOrder,
            );
            finalProductId = resolved.product_id;
            finalVariantId = resolved.product_variant_id;
          }
          resolvedLines.push({
            item,
            productId: finalProductId,
            variantId: finalVariantId,
          });
        }

        // FASE B — configuración de insumo / unidad de venta por línea, con las
        // lecturas (producto, tienda, unidades, presentación, variantes)
        // agrupadas en una sola pasada para todo el lote.
        const preload = await this.buildPersistPreload(
          tx,
          resolvedLines,
          orderType,
          lineCtx,
        );
        for (const { item, productId, variantId } of resolvedLines) {
          const finalProductId = productId;
          const finalVariantId = variantId;

          // Insumo por product_id (flujo POP: configure de producto EXISTENTE). El
          // bloque de creación anterior solo corre para líneas SIN product_id; el
          // POP siempre envía product_id, por lo que la config UoM + factor de un
          // insumo existente se persiste aquí. purchase_order_items NO almacena el
          // factor y el caso cross-dimension (count→mass/volume) no es re-derivable
          // en receive, así que el producto es el único portador del factor hasta
          // la recepción (resolveUoMConversion exige is_ingredient=true + factor).
          if (orderType === 'ingredient' && item.product_id && finalProductId) {
            await this.persistIngredientConfigToProduct(
              finalProductId,
              item,
              tx,
              preload,
            );
          }

          // QUI-978 — producto de venta existente: la unidad de compra elegida
          // en el POP («Compra = kg») se guarda en el producto. La línea de una
          // orden `retail` no conserva sus unidades, así que sin esto la
          // elección se perdía y la recepción quedaba bloqueada (QUI-1017).
          if (
            orderType !== 'ingredient' &&
            item.product_id &&
            finalProductId &&
            (item as { sale_uoms?: unknown }).sale_uoms === undefined
          ) {
            const updated = await this.persistRetailPurchaseUomToProduct(
              finalProductId,
              item,
              tx,
              lineCtx,
            );
            // Solo si escribió: la precarga del lote sigue valiendo si no.
            if (updated) preload.products.delete(finalProductId);
          }

          // S13d — configuración de unidades del producto (principal +
          // adicionales, inventario, compra, escala y código de balanza) con las
          // MISMAS reglas del editor. Solo corre si la línea trae `sale_uoms`
          // (aunque sea `[]`); sin él la línea queda como siempre. Va ANTES de la
          // presentación QUI-648 porque su costo-ancla lee `price_unit_quantity`.
          if (
            finalProductId &&
            (item as any).sale_uoms !== undefined &&
            orderType !== 'ingredient'
          ) {
            await this.persistSaleUomConfigToProduct(
              finalProductId,
              item,
              tx,
              finalVariantId
                ? undefined
                : this.resolveLineTaxes(item, createPurchaseOrderDto)
                    .unit_price_net,
            );
            preload.products.delete(finalProductId);
          }

          // Unidad de venta (QUI-648): configurar en qué presentación se venderá
          // el producto sin salir del flujo de compra. Corre para productos
          // nuevos y existentes por igual, y NUNCA para un insumo puro (un insumo
          // no se vende, de ahí que su rama fuerce has_multiple_price_tiers=false).
          if (
            finalProductId &&
            item.sale_unit_name &&
            orderType !== 'ingredient'
          ) {
            await this.persistSaleUnitConfigToProduct(
              finalProductId,
              item,
              tx,
              preload,
            );
          }

          processedItems.push({
            ...item,
            product_id: finalProductId,
            ...(finalVariantId ? { product_variant_id: finalVariantId } : {}),
            product_name: undefined,
            sku: undefined,
            product_description: undefined,
          });
        }

        // QUI-486 (bulk): la validación temprana solo ve `product_id > 0` del DTO.
        // Las líneas nuevas (product_id 0) se resuelven por SKU/código en el
        // bucle de arriba y pueden caer en un producto CON variantes sin variante.
        // Se re-valida sobre las líneas YA resueltas antes de persistir la OC; el
        // helper es el mismo, así el mensaje y el código (PO_VARIANT_001) son uno.
        await this.assertNoBaseLineOnVariantProduct(tx, processedItems, {
          stage: 'create',
        });

        // FASE 4 — total_amount BRUTO consistente. Antes se sumaba
        // Σ(qty×unit_price) (bruto en modo include-tax, neto en exclude-tax) + un
        // `tax_amount` de header, dando un total inconsistente entre modos (y a
        // veces doble-contando el IVA). Ahora derivamos neto + IVA por línea vía
        // `resolveLineTaxes` (la MISMA derivación que persiste cada línea en :848),
        // de modo que:
        //   subtotal_amount = Σ neto           (base independiente del modo)
        //   total_amount    = neto + IVA − descuento + flete   (BRUTO)
        // La contabilidad NO lee estos campos (deriva neto de unit_cost, ver
        // :1921); recalculatePaymentStatus SÍ lee total_amount → ahora bruto
        // consistente frente a los pagos (que pagan el bruto de factura).
        //
        // QUI-661: el descuento comercial YA NO se resta al final. Antes era
        //   total = subtotal − descuento + IVA + flete
        // con `lineTax` derivado del subtotal SIN descontar, lo que inflaba el
        // IVA descontable que llega a la declaración. Ahora el descuento de
        // cabecera se prorratea por línea y entra DENTRO de `resolveLineTaxes`, que
        // baja `unit_price_net` antes de derivar el IVA. Como consecuencia
        // `subtotal_amount` ya viene neto de descuento y restarlo otra vez sería
        // contarlo dos veces.
        const round2 = (n: number) => Math.round(n * 100) / 100;
        const headerShares = this.prorateHeaderDiscount(
          processedItems,
          Number(createPurchaseOrderDto.discount_amount || 0),
        );
        let netSubtotal = 0;
        let lineTax = 0;
        // C.2 — el prorrateo del flete necesita el NETO por línea DESPUÉS de
        // descuentos, que es justo lo que este bucle ya deriva. Se guarda en vez
        // de recalcularse: una segunda aritmética sería una segunda verdad.
        const netPerLine: number[] = [];
        const quantitiesPerLine: number[] = [];
        for (let i = 0; i < processedItems.length; i++) {
          const d = this.resolveLineTaxes(
            processedItems[i],
            createPurchaseOrderDto,
            headerShares[i],
          );
          const qty = Number(processedItems[i].quantity ?? 0);
          netPerLine.push(d.net_total);
          quantitiesPerLine.push(qty);
          netSubtotal += d.net_total;
          lineTax += d.tax_amount;
        }
        const subtotal = round2(netSubtotal);
        const totalAmount = round2(
          subtotal +
            round2(lineTax) +
            (createPurchaseOrderDto.shipping_cost || 0),
        );

        // C.2/C.4 — reparto del flete resuelto sobre el lote COMPLETO, antes de
        // escribir nada. La orden sella el modo APLICADO (que puede diferir del
        // solicitado si hubo degradación) y cada línea su porción; recibir no
        // vuelve a repartir.
        const freight = this.resolveFreightAllocation({
          shippingCost: Number(createPurchaseOrderDto.shipping_cost || 0),
          requested: createPurchaseOrderDto.shipping_cost_allocation,
          netPerLine,
          quantities: quantitiesPerLine,
          context: `create() para la ubicación ${createPurchaseOrderDto.location_id}`,
        });

        // ===== QUI-647: validación del plan de pago =====
        //
        // Se valida ANTES de escribir nada: un calendario cuyas cuotas no suman
        // el saldo no puede cerrar la deuda nunca, y descubrirlo después de crear
        // la orden deja al usuario con una OC a medio configurar que tiene que
        // ir a arreglar a mano en Cuentas por Pagar — exactamente el trabajo que
        // este ticket viene a eliminar.
        //
        // `paymentPlan`/`downPayment` son `let` porque la matriz anti-doble-
        // registro reconduce un caso límite: partial con abono == total significa
        // "pago todo ahora", que se trata como immediate SIN abono (el pago
        // completo viaja por el flujo post-creación, jamás como anticipo 133005).
        let paymentPlan = createPurchaseOrderDto.payment_plan;
        let downPayment = Number(
          createPurchaseOrderDto.down_payment_amount ?? 0,
        );
        const installments = createPurchaseOrderDto.payment_installments ?? [];
        const dueDate = createPurchaseOrderDto.payment_due_date;

        // "Hoy" en el calendario de la tienda. Las fechas del plan son strings
        // date-only (YYYY-MM-DD) y se comparan LEXICOGRÁFICAMENTE contra esta
        // referencia: convertir a instante UTC correría la fecha un día en
        // tiendas con offset negativo (contrato vendix-date-timezone).
        const todayLocal = localDateString(new Date(), storeTz);
        const dateOnly = (s: string) => s.slice(0, 10);
        const isPast = (s: string) => dateOnly(s) < todayLocal;

        if (paymentPlan === 'partial') {
          if (!(downPayment > 0)) {
            throw new VendixHttpException(
              ErrorCodes.PO_PAYMENT_001,
              'Un abono parcial requiere un monto abonado mayor que cero.',
            );
          }
          if (downPayment > totalAmount) {
            throw new VendixHttpException(
              ErrorCodes.PO_PAYMENT_002,
              `El abono ($${downPayment}) no puede superar el total de la orden ($${totalAmount}).`,
            );
          }
          // Matriz anti-doble-registro: abono == total se reconduce a immediate
          // SIN abono registrado (ver comentario de los `let` de arriba).
          if (downPayment === totalAmount) {
            paymentPlan = 'immediate';
            downPayment = 0;
          } else if (dueDate && isPast(dueDate)) {
            // QUI-647 — la fecha del saldo (opcional) materializa la cuota
            // planeada del saldo; si viene debe ser hoy o futura (misma regla que
            // deferred). Solo aplica cuando QUEDA saldo: abono == total se
            // recondujo a immediate arriba y no hay cuota que fechar.
            throw new VendixHttpException(
              ErrorCodes.PO_PAYMENT_004,
              `La fecha de pago del saldo ${dateOnly(dueDate)} no puede ser anterior a hoy (${todayLocal}).`,
            );
          }
        }

        if (paymentPlan === 'deferred') {
          if (!dueDate) {
            throw new VendixHttpException(
              ErrorCodes.PO_PAYMENT_003,
              'Un pago diferido requiere una fecha de pago.',
            );
          }
          if (isPast(dueDate)) {
            throw new VendixHttpException(
              ErrorCodes.PO_PAYMENT_004,
              `La fecha de pago ${dateOnly(dueDate)} no puede ser anterior a hoy (${todayLocal}).`,
            );
          }
        }

        if (paymentPlan === 'installments') {
          if (installments.length === 0) {
            throw new VendixHttpException(
              ErrorCodes.PO_PAYMENT_006,
              'Un pago en cuotas requiere al menos una cuota programada.',
            );
          }
          // El abono de un plan de cuotas es opcional y DEBE dejar saldo para
          // las cuotas: 0 <= down < total (down >= total haría imposible que
          // las cuotas, con piso 0.01 cada una, sumen el saldo).
          if (downPayment < 0 || downPayment >= totalAmount) {
            throw new VendixHttpException(
              ErrorCodes.PO_PAYMENT_002,
              `El abono ($${downPayment}) debe ser menor que el total de la orden ($${totalAmount}) para un pago en cuotas.`,
            );
          }
          for (const inst of installments) {
            if (!(Number(inst.amount) >= 0.01)) {
              throw new VendixHttpException(
                ErrorCodes.PO_PAYMENT_006,
                'Cada cuota debe tener un monto mayor que cero.',
              );
            }
            if (isPast(inst.scheduled_date)) {
              throw new VendixHttpException(
                ErrorCodes.PO_PAYMENT_004,
                `La cuota del ${dateOnly(inst.scheduled_date)} no puede programarse en una fecha anterior a hoy (${todayLocal}).`,
              );
            }
          }
          // Suma EXACTA con Prisma.Decimal contra totalAmount − downPayment
          // (tolerancia 0.01). Reemplaza el round2 anterior: la aritmética de
          // punto flotante puede desviar la suma de cuotas en centavos.
          const scheduledSum = installments.reduce(
            (sum, i) => sum.plus(new Prisma.Decimal(i.amount ?? 0)),
            new Prisma.Decimal(0),
          );
          const balance = new Prisma.Decimal(totalAmount).minus(downPayment);
          if (
            !scheduledSum.minus(balance).abs().lte(new Prisma.Decimal('0.01'))
          ) {
            throw new VendixHttpException(
              ErrorCodes.PO_PAYMENT_005,
              `Las cuotas suman $${scheduledSum.toFixed(2)} y el saldo de la orden es $${balance.toFixed(2)}. Deben coincidir.`,
            );
          }
        }

        // Generate order number
        const date = new Date();
        let order_number = `PO-${date.getFullYear()}${(date.getMonth() + 1)
          .toString()
          .padStart(
            2,
            '0',
          )}${date.getDate().toString().padStart(2, '0')}-${Math.floor(
          Math.random() * 1000,
        )
          .toString()
          .padStart(3, '0')}`;
        if (callerTx) {
          order_number = await this.freeOrderNumber(
            callerTx,
            organization_id,
            order_number,
          );
        }

        const {
          items,
          created_by_user_id,
          scan_attachment: scanAttachment,
          ...orderData
        } = createPurchaseOrderDto;
        const user_id = RequestContextService.getUserId();

        // Validate Location and Supplier existence to prevent FK errors
        if (orderData.location_id) {
          const locationExists = await tx.inventory_locations.findFirst({
            where: { id: orderData.location_id, organization_id },
          });
          if (!locationExists) {
            throw new BadRequestException(
              `La bodega con ID ${orderData.location_id} no existe o no está activa.`,
            );
          }
        }

        if (orderData.supplier_id) {
          // Solo proveedores activos pueden recibir una OC nueva: `inactive` y
          // `archived` existen para el histórico, no para abrir trabajo.
          const supplierExists = await tx.suppliers.findFirst({
            where: {
              id: orderData.supplier_id,
              organization_id,
              state: 'active',
            },
          });
          if (!supplierExists) {
            throw new BadRequestException(
              `El proveedor con ID ${orderData.supplier_id} no existe o no está activo.`,
            );
          }
        }

        // Coerce ISO-string dates to Date before Prisma. `@IsDateString` only
        // validates the wire format; Prisma DateTime columns require Date or a
        // full ISO-8601 DateTime, so `YYYY-MM-DD` from <input type="date">
        // would otherwise blow up here.
        const toDate = PurchaseOrdersService.toDateOrUndefined;
        // QUI-647: `payment_installments` es un campo del DTO, no una columna.
        // Se saca del spread o Prisma lo rechaza como argumento desconocido; las
        // cuotas se escriben más abajo por la relación `payment_schedules`.
        // `down_payment_amount` también se saca: la reconducción de la matriz
        // anti-doble-registro (partial con abono==total → immediate SIN abono)
        // convierte `downPayment` en 0, y si el valor crudo del DTO quedara en
        // el spread, el conditional `...(downPayment > 0 ? ...)` vacío no lo
        // sobreescribiría y la orden immediate quedaría con un abono fantasma.
        //
        // A.10 — `status` sale del spread. El DTO lo sigue aceptando (el POP web
        // lo envía en cada creación y quitarlo devolvería 400 a la pantalla
        // principal de compras) pero el servicio lo IGNORA: una orden nace en
        // borrador y la aprobación es un acto con permiso propio. Antes el spread
        // lo derramaba a Prisma tal cual, así que un `POST` con
        // `"status":"approved"` hacía nacer la orden aprobada saltándose ese
        // permiso — y `approved_by_user_id`, que también estaba en el DTO,
        // permitía además nombrar al aprobador de una orden que nadie aprobó.
        const {
          expected_date: rawExpectedDate,
          payment_due_date: rawPaymentDueDate,
          payment_installments: _installmentsInput,
          down_payment_amount: _downPaymentInput,
          status: _clientStatusIgnored,
          shipping_cost_allocation: _requestedAllocationIgnored,
          ...orderDataRest
        } = orderData;

        // Fase 2: `orderType` was resolved at the top of the transaction so the
        // new-product creation block could inherit ingredient flags.
        // Fase 2: when the order is `ingredient`, every line MUST carry the
        // UoM FKs. We do a soft guard here (log + default) instead of a hard
        // 400 to keep legacy clients working. The receive() flow is the
        // authoritative validator when the order is actually received.
        const isIngredient = orderType === 'ingredient';
        const purchaseOrder = await tx.purchase_orders.create({
          data: {
            ...orderDataRest,
            // A.10 — de oficio, no del cliente. Ver el comentario del destructuring.
            status: purchase_order_status_enum.draft,
            approved_by_user_id: null,
            // C.4 — el modo APLICADO (el solicitado pudo degradar). Se sella acá
            // y `receive()` lo obedece sin volver a decidir.
            shipping_cost_allocation: freight.applied,
            order_type: orderType,
            expected_date: toDate(rawExpectedDate),
            // Bug 1: `payment_due_date` viene como `YYYY-MM-DD` (string) del
            // input HTML; Prisma exige `Date`. Conversión defensiva antes de
            // persistir para no reventar contra la columna DateTime.
            payment_due_date: toDate(rawPaymentDueDate),
            created_by_user_id: user_id,
            organization_id,
            order_number,
            subtotal_amount: subtotal,
            // QUI-661: `create()` nunca escribía el `tax_amount` de cabecera y lo
            // dejaba en 0 mientras `total_amount` sí incluía el IVA — cabecera
            // internamente incoherente. `update()` sí lo escribía. La métrica de
            // compras lee la LÍNEA (ver QUI-624), pero dejar el header mintiendo
            // es la trampa que hace caer al próximo lector.
            tax_amount: round2(lineTax),
            total_amount: totalAmount,
            order_date: new Date(),
            // QUI-647: el plan acordado queda en la orden. `payment_terms` ya
            // existía como texto libre; `payment_plan` es el modo tipado que el
            // motor lee, para no tener que interpretar una cadena.
            ...(paymentPlan ? { payment_plan: paymentPlan } : {}),
            ...(downPayment > 0 ? { down_payment_amount: downPayment } : {}),
            // Las cuotas se guardan contra la ORDEN porque la CxP todavía no
            // existe: nace con la recepción. Se materializan en
            // `ap_payment_schedules` cuando esa CxP aparece.
            ...(installments.length > 0
              ? {
                  payment_schedules: {
                    create: installments.map((i) => ({
                      // Bug 1: convertir scheduled_date string → Date aquí también
                      scheduled_date:
                        toDate(i.scheduled_date) ?? new Date(i.scheduled_date),
                      amount: i.amount,
                      status: 'planned',
                    })),
                  },
                }
              : {}),
            purchase_order_items: {
              create: processedItems.map((item, index) => {
                // F1 IVA lifecycle: derive net/tax from the entered unit_price
                // and the effective include-tax mode (line override ?? header).
                // `unit_cost` persists the NET price (single source of truth for
                // costing); the VAT treatment for inventory cost is decided later
                // in receive() by fiscal responsibility.
                //
                // QUI-661: the SAME prorated header share used for the order
                // totals is passed here, so the persisted `unit_cost` — the value
                // the FIFO engine capitalizes at reception — already carries the
                // commercial discount. This is what closes the old gap where the
                // CxP was rebated but the inventory was not.
                const derived = this.resolveLineTaxes(
                  item,
                  createPurchaseOrderDto,
                  headerShares[index],
                );
                return {
                  product_id: item.product_id,
                  product_variant_id: item.product_variant_id,
                  quantity_ordered: item.quantity,
                  unit_cost: derived.unit_price_net,
                  unit_price_net: derived.unit_price_net,
                  // QUI-855 — columnas legacy derivadas de la fila IVA (ver
                  // `resolveLineTaxes`); la verdad por impuesto vive en las filas
                  // hijas, que existen para TODA línea con impuestos.
                  tax_rate: derived.legacy_tax_rate,
                  tax_type: derived.legacy_tax_type,
                  prices_include_tax: item.prices_include_tax ?? null,
                  tax_amount: derived.tax_amount,
                  purchase_order_item_taxes: this.buildItemTaxRows(derived),
                  // Total discount actually applied (own + prorated header), and
                  // the percentage the user typed to get there. The amount is the
                  // source of truth; the percentage is provenance only.
                  discount_amount: derived.discount_total,
                  discount_percentage: item.discount_percentage ?? 0,
                  // C.2 — porción del flete que aterriza en esta línea. Cero en
                  // modo `expense`. La suma de las líneas es EXACTAMENTE
                  // `purchase_orders.shipping_cost` (el residuo va a la última),
                  // y `receive()` lo lee de acá en vez de repartir otra vez.
                  allocated_shipping_amount: freight.shares[index] ?? 0,
                  notes: item.notes,
                  batch_number: item.batch_number,
                  manufacturing_date: toDate(item.manufacturing_date),
                  expiration_date: toDate(item.expiration_date),
                  // Fase 2: UoM FKs. Required when the parent is `ingredient`;
                  // we pass `null` otherwise to keep the column clean.
                  purchase_uom_id: isIngredient
                    ? (item.purchase_uom_id ?? null)
                    : null,
                  stock_uom_id: isIngredient
                    ? (item.stock_uom_id ?? null)
                    : null,
                };
              }),
            },
          },
          include: {
            suppliers: true,
            location: true,
            purchase_order_items: {
              include: {
                products: true,
                product_variants: true,
              },
            },
          },
        });

        // QUI-647 Paso 2 — un abono declarado al crear es un PAGO REAL de
        // anticipo. Se registra DENTRO de esta transacción (Prisma no permite
        // anidar $transaction, así que el core de registerPayment se ejecuta
        // contra el `tx` abierto via registerAdvancePaymentInTx); el evento
        // contable se emite solo después del commit (ver
        // emitPurchaseOrderPaymentEvent). `downPayment` ya vino reconducido
        // por la matriz anti-doble-registro: partial con abono==total es
        // immediate SIN abono, así que aquí solo entran abonos reales < total.
        if (downPayment > 0) {
          await this.assertCreateAdvanceNotGoverned(downPayment);
          const advance = await this.registerAdvancePaymentInTx(
            tx,
            purchaseOrder.id,
            downPayment,
            user_id,
          );
          (purchaseOrder as any).payment_status = advance.paymentStatus;
          advanceToRegister = { paymentId: advance.id, amount: downPayment };
        }

        // QUI-647 — abono parcial CON fecha de pago del saldo: el saldo queda con
        // fecha materializado como cuota planeada contra la ORDEN (mismo contrato
        // que installments: `purchase_order_payment_schedules` con status
        // 'planned', a la espera de CxP que nace con la recepción). Sin
        // `payment_due_date` el saldo queda sin fecha y se gestiona desde Cuentas
        // por Pagar — comportamiento previo. `paymentPlan === 'partial'` ya
        // excluye la reconducción a immediate (abono == total → no hay saldo).
        if (paymentPlan === 'partial' && dueDate && downPayment < totalAmount) {
          await tx.purchase_order_payment_schedules.create({
            data: {
              purchase_order_id: purchaseOrder.id,
              scheduled_date: new Date(dueDate),
              amount: new Prisma.Decimal(totalAmount).minus(downPayment),
              status: 'planned',
            },
          });
        }

        // QUI-855 — el documento escaneado queda ligado a la orden en la MISMA tx.
        await this.linkScanAttachment(tx, purchaseOrder.id, scanAttachment);

        // Flujos P1.1: purchase_order.created in the same transaction
        await recordTriggerEvent(tx, 'purchase_order.created', {
          store_id: ctxStoreId,
          purchase_order_id: purchaseOrder.id,
          order_number: purchaseOrder.order_number,
          supplier_id: purchaseOrder.supplier_id,
          total_amount: purchaseOrder.total_amount,
        });

        return {
          order: purchaseOrder,
          advance: advanceToRegister,
          freight,
          keptTaxProducts: Array.from(lineCtx.keptTaxProducts),
        };
      },
      // A.11 — techo EXPLÍCITO de transacción. Prisma impone 5.000 ms por
      // omisión y nadie lo había declarado: una orden de 80 líneas emite del
      // orden de miles de consultas (creación de productos, config de UoM,
      // líneas, calendario de pagos) y aborta con P2028 en RDS mientras pasa en
      // local, donde la latencia por consulta es un orden de magnitud menor. El
      // resto del repositorio ya sube el techo a 20-30 s; aquí hace falta más
      // porque este camino puede crear catálogo.
      { timeout: 120_000, maxWait: 10_000 },
    );

    const result = txResult.order;
    const advanceRegistered = txResult.advance;

    if (callerTx) {
      await this.auditInTx(callerTx, 'PO_CREATED', result.id, {
        order_number: result.order_number,
        items_count: createPurchaseOrderDto.items?.length ?? 0,
        ...(await this.callerTxFiscalContext(result.id)),
        shipping_cost: txResult.freight.total,
        shipping_cost_allocation_requested: txResult.freight.requested,
        shipping_cost_allocation_applied: txResult.freight.applied,
      });
      const heldInput = await this.approvalGateInput(result.id, callerTx);
      if (heldInput) {
        await requestApproval(transactionGateRoot(callerTx), heldInput);
      }
      return result;
    }

    // QUI-647 Paso 2 — el evento contable del anticipo se emite DESPUÉS del
    // commit: el handler de `purchase_order.payment` corre async y debe ver la
    // fila de pago ya persistida (misma convención que registerPayment).
    if (advanceRegistered) {
      await this.emitPurchaseOrderPaymentEvent({
        purchaseOrder: result,
        paymentId: advanceRegistered.paymentId,
        amount: advanceRegistered.amount,
        paymentMethod: PO_ADVANCE_PAYMENT_METHOD,
        userId: RequestContextService.getUserId(),
      });
    }

    // ===== C.11 — sellar la decisión fiscal y el modo de flete al CREAR =====
    //
    // La decisión que mueve el 19 % del costo queda escrita junto a la orden que
    // la sufrió. Re-derivarla mañana leería los datos fiscales de mañana: tras
    // B.2, configurar el RUT la semana que viene haría que la re-derivación
    // contradijera la orden y nada distinguiría un cambio de configuración de un
    // defecto.
    //
    // Se resuelve DESPUÉS del commit a propósito: son dos lecturas de solo
    // lectura y meterlas dentro alargaría la transacción sin ninguna ganancia.
    try {
      const user_id = RequestContextService.getUserId();
      const auditStoreId =
        result.location?.store_id ??
        RequestContextService.getStoreId() ??
        undefined;
      const vatOutcome = await this.resolveVatResponsibility(
        result.organization_id ?? undefined,
        auditStoreId,
      );
      const costingMethodLabel = await this.auditCostingMethod(
        result.organization_id,
        auditStoreId,
      );

      await this.auditService.log({
        userId: user_id ?? 0,
        // `logCustom` no acepta `store_id` y lo dejaba nulo en las 256 filas de
        // compras, así que la auditoría de compras no se podía filtrar por
        // tienda. `log()` sí lo acepta y vive en el mismo servicio.
        storeId: auditStoreId,
        organizationId: result.organization_id ?? undefined,
        action: 'PO_CREATED',
        resource: 'purchase_orders',
        resourceId: result.id,
        metadata: {
          purchase_order_id: result.id,
          order_number: result.order_number,
          items_count: createPurchaseOrderDto.items?.length ?? 0,
          costing_method: costingMethodLabel,
          fiscal_explanation: this.buildFiscalExplanation(vatOutcome),
          shipping_cost: txResult.freight.total,
          // Los DOS modos: `prorate` degrada a `expense` cuando no hay neto ni
          // cantidad sobre la que repartir, y sin las dos cifras esa degradación
          // es indistinguible de una elección del operador.
          shipping_cost_allocation_requested: txResult.freight.requested,
          shipping_cost_allocation_applied: txResult.freight.applied,
          request_id: RequestContextService.getRequestId(),
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to log audit for PO create #${result.id}: ${error.message}`,
      );
    }

    // Flujos P1.3: a purchase order a flow governs is born held ("Pendiente de
    // aprobación"). The gate commits on its own; `approve` enforces it.
    // Sin IVA confirmado el total aún puede subir: la solicitud sale al aprobar,
    // con el valor final, y no se aprueba dos veces. El aviso de creación lo dice.
    const gateInput = await this.approvalGateInput(result.id);
    const taxUnconfirmed =
      gateInput !== null &&
      (await this.findUnconfirmedTax(this.prisma, result.id)) !== null;
    const decision =
      gateInput && !taxUnconfirmed
        ? await requestApproval(this.prisma, gateInput)
        : null;

    // Staff notice: the order is committed; it says whether it waits for approval.
    try {
      this.eventEmitter.emit('purchase_order.created', {
        store_id: result.location?.store_id ?? ctxStoreId ?? null,
        purchase_order_id: result.id,
        order_number: result.order_number,
        supplier_id: result.supplier_id,
        supplier_name: result.suppliers?.name ?? null,
        total_amount: Number(result.total_amount),
        pending_approval: decision?.status === 'pending',
        tax_unconfirmed: taxUnconfirmed,
      });
    } catch (error) {
      this.logger.warn(
        `purchase_order.created not emitted for PO #${result.id}: ${(error as Error).message}`,
      );
    }

    if (txResult.keptTaxProducts.length > 0) {
      return {
        ...result,
        tax_warning: keptTaxesWarning(txResult.keptTaxProducts),
      };
    }

    return result;
  }

  /**
   * El método de costeo es contexto de la auditoría, no su razón de ser: no
   * poder resolverlo no puede impedir que la fila se escriba.
   */
  private async auditCostingMethod(organization_id: number, store_id?: number) {
    try {
      return toPublicCostingMethod(
        await this.costingMethodResolver.resolveCostingMethod(
          organization_id,
          store_id,
        ),
      );
    } catch {
      return undefined;
    }
  }

  /**
   * C.11 con `{ tx }`: la misma decisión fiscal que sella el camino normal. Son
   * lecturas de configuración por la conexión del servicio; si fallan, la orden
   * y su auditoría se escriben igual.
   */
  private async callerTxFiscalContext(
    purchase_order_id: number,
  ): Promise<Record<string, unknown>> {
    const { store_id, organization_id } = this.callerTxTenant();
    try {
      const vatOutcome = await this.resolveVatResponsibility(
        organization_id,
        store_id,
      );
      return {
        costing_method: await this.auditCostingMethod(organization_id, store_id),
        fiscal_explanation: this.buildFiscalExplanation(vatOutcome),
      };
    } catch (error) {
      this.logger.error(
        `Failed to read the fiscal context of PO #${purchase_order_id}: ${(error as Error).message}`,
      );
      return {};
    }
  }

  /** `work` en la transacción del llamador, o en una propia si no la hay. */
  private runInTransaction<T>(
    callerTx: Prisma.TransactionClient | undefined,
    work: (tx: any) => Promise<T>,
    options: { timeout?: number; maxWait?: number },
  ): Promise<T> {
    return callerTx ? work(callerTx) : this.prisma.$transaction(work, options);
  }

  /** Tienda y organización del contexto; obligatorias con `{ tx }`. */
  private callerTxTenant(): { store_id: number; organization_id: number } {
    const store_id = RequestContextService.getStoreId();
    const organization_id = RequestContextService.getOrganizationId();
    if (!store_id || !organization_id) {
      throw new BadRequestException(
        'La orden de compra necesita la tienda y la organización en el contexto.',
      );
    }
    return { store_id, organization_id };
  }

  /**
   * Lo que el cliente con alcance de tienda garantiza en el camino normal: la
   * bodega, el proveedor y los productos son de esta tienda. Con `{ tx }` toda
   * línea trae su producto (aquí no se crea catálogo) y no se admite anticipo
   * ni plan de pago (el evento contable del anticipo sale tras el commit).
   */
  private async assertCallerTxScope(
    tx: Prisma.TransactionClient,
    dto: CreatePurchaseOrderDto,
  ): Promise<void> {
    const { store_id, organization_id } = this.callerTxTenant();
    if (
      dto.payment_plan ||
      dto.payment_due_date ||
      Number(dto.down_payment_amount ?? 0) > 0 ||
      (dto.payment_installments?.length ?? 0) > 0
    ) {
      throw new BadRequestException(
        'Una orden creada dentro de otra transacción no admite anticipo ni plan de pago.',
      );
    }
    const location = await tx.inventory_locations.findFirst({
      where: { id: dto.location_id, store_id, organization_id, is_active: true },
      select: { id: true },
    });
    if (!location) {
      throw new BadRequestException(
        `La bodega con ID ${dto.location_id} no existe o no está activa.`,
      );
    }
    const supplier = await tx.suppliers.findFirst({
      where: {
        id: dto.supplier_id,
        organization_id,
        state: 'active',
        OR: [{ store_id: null }, { store_id }],
      },
      select: { id: true },
    });
    if (!supplier) {
      throw new BadRequestException(
        `El proveedor con ID ${dto.supplier_id} no existe o no está activo.`,
      );
    }
    const items = dto.items ?? [];
    const productIds = [...new Set(items.map((item) => Number(item.product_id)))];
    const products = productIds.every((id) => id > 0)
      ? await tx.products.count({ where: { id: { in: productIds }, store_id } })
      : -1;
    const pairs = new Map<number, number>();
    for (const item of items) {
      if (item.product_variant_id) {
        pairs.set(Number(item.product_variant_id), Number(item.product_id));
      }
    }
    const variants = pairs.size
      ? await tx.product_variants.findMany({
          where: { id: { in: [...pairs.keys()] }, products: { store_id } },
          select: { id: true, product_id: true },
        })
      : [];
    if (
      products !== productIds.length ||
      variants.filter((v) => pairs.get(v.id) === v.product_id).length !== pairs.size
    ) {
      throw new BadRequestException(
        'Un producto de la orden no existe en esta tienda.',
      );
    }
  }

  /**
   * Número libre del día. El consecutivo es aleatorio (0-999) y único por
   * organización: una importación de muchas facturas chocaría, y un choque
   * tumba la transacción del llamador.
   */
  private async freeOrderNumber(
    tx: Prisma.TransactionClient,
    organization_id: number,
    candidate: string,
  ): Promise<string> {
    const prefix = candidate.slice(0, candidate.lastIndexOf('-') + 1);
    const taken = new Set(
      (
        await tx.purchase_orders.findMany({
          where: { organization_id, order_number: { startsWith: prefix } },
          select: { order_number: true },
        })
      ).map((order) => order.order_number),
    );
    if (!taken.has(candidate)) return candidate;
    const start = Number(candidate.slice(prefix.length));
    for (let step = 1; step < 1000; step++) {
      const next = `${prefix}${String((start + step) % 1000).padStart(3, '0')}`;
      if (!taken.has(next)) return next;
    }
    let extra = 1000;
    while (taken.has(`${prefix}${extra}`)) extra++;
    return `${prefix}${extra}`;
  }

  /** Auditoría en la transacción del llamador: si esta se deshace, no queda huella. */
  private async auditInTx(
    tx: Prisma.TransactionClient,
    action: 'PO_CREATED' | 'PO_CANCELLED',
    id: number,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const { store_id, organization_id } = this.callerTxTenant();
    await tx.audit_logs.create({
      data: {
        user_id: RequestContextService.getUserId() ?? null,
        store_id,
        organization_id,
        action,
        resource: 'purchase_orders',
        resource_id: id,
        request_id: RequestContextService.getRequestId()?.slice(0, 100) ?? null, // VarChar(100)
        // Sin valores `undefined`, como los deja `AuditService.log`.
        metadata: JSON.parse(
          JSON.stringify({ purchase_order_id: id, ...metadata }),
        ) as Prisma.InputJsonValue,
      },
    });
  }

  /**
   * Flujos P1.3: the approval gate input of a purchase order (operation
   * `purchase_order.approve`, amount = total). Null when it does not exist in
   * this store. With `tx` it reads in the caller's transaction.
   */
  private async approvalGateInput(
    id: number,
    tx?: Prisma.TransactionClient,
  ): Promise<ApprovalGateInput | null> {
    const governed = await operationIsGoverned(
      tx ? { withoutScope: () => tx } : this.prisma,
      'purchase_order.approve',
    );
    if (!governed) return null;
    const db = (tx ?? this.prisma) as StorePrismaService;
    const po = await db.purchase_orders.findFirst({
      where: {
        id,
        ...(tx ? { location: { store_id: this.callerTxTenant().store_id } } : {}),
      },
      select: {
        id: true,
        order_number: true,
        supplier_id: true,
        total_amount: true,
        suppliers: { select: { name: true } },
        purchase_order_items: {
          select: { quantity_ordered: true, products: { select: { name: true } } },
          take: 20,
        },
      },
    });
    if (!po) return null;
    const userId = RequestContextService.getUserId();
    const requester = userId
      ? await db.users.findFirst({
          where: { id: userId },
          select: { first_name: true, last_name: true },
        })
      : null;
    return {
      operation: 'purchase_order.approve',
      entity_id: po.id,
      amount: Number(po.total_amount),
      context: {
        purchase_order_id: po.id,
        order_number: po.order_number,
        supplier_id: po.supplier_id,
        supplier_name: po.suppliers?.name ?? null,
        total_amount: po.total_amount,
        products: po.purchase_order_items
          .map((i) => `${i.products?.name ?? 'Producto'} x ${Number(i.quantity_ordered)}`)
          .join(', '),
        requested_by: requester
          ? `${requester.first_name ?? ''} ${requester.last_name ?? ''}`.trim()
          : null,
      },
    };
  }

  async findAll(query: PurchaseOrderQueryDto) {
    const {
      page = 1,
      limit = 10,
      sort_by = 'next_payment_date',
      sort_order = 'asc',
    } = query;
    const skip = (page - 1) * limit;

    const where: any = {
      supplier_id: query.supplier_id,
      location_id: query.location_id,
      status: query.status,
    };

    // Add date range filter
    if (query.start_date || query.end_date) {
      const tz = await resolveStoreTimezoneOrDefault(
        this.prisma,
        RequestContextService.getContext()?.store_id,
      );
      // En AND: la búsqueda ya ocupa el `OR`. Hay órdenes guardadas sólo con el día.
      where.AND = [
        mixedDateFilter('order_date', query.start_date, query.end_date, tz),
      ];
    }

    // Add total amount range filter
    if (query.min_total || query.max_total) {
      where.total_amount = {};
      if (query.min_total) {
        where.total_amount.gte = query.min_total;
      }
      if (query.max_total) {
        where.total_amount.lte = query.max_total;
      }
    }

    // Add search filter
    if (query.search) {
      where.OR = [
        // `internal_reference`/`supplier_reference` never existed on the model:
        // every search threw PrismaClientValidationError.
        { order_number: { contains: query.search, mode: 'insensitive' } },
        {
          supplier_invoice_number: {
            contains: query.search,
            mode: 'insensitive',
          },
        },
        { notes: { contains: query.search, mode: 'insensitive' } },
        {
          suppliers: {
            name: { contains: query.search, mode: 'insensitive' },
          },
        },
      ];
    }

    const include = {
      suppliers: true,
      location: true,
      purchase_order_items: {
        include: {
          products: true,
          product_variants: true,
        },
      },
    };

    // CP-ID-VNDX-2026-08-18-PO-PROD — ADR-001 / F1.S5 / F1.S6.
    // Antes el DTO aceptaba cualquier string y el cliente inyectaba columnas
    // Prisma inexistentes. Hoy sort_by es un enum cerrado de 5 valores.
    // Para `next_payment_date` (campo calculado por el decorador) no hay
    // columna SQL nativa: ordenamos en memoria tras decorar. Trade-off ADR-002
    // (≤500 POs por tienda, latencia subsegundo).
    const orderBy = this.resolveOrderBy(sort_by, sort_order);

    // CP-ID-VNDX-2026-08-18-PO-PROD — F1.S6: cuando el orden es por
    // `next_payment_date`, no podemos paginar en SQL (el campo no existe).
    // Traemos TODAS las filas match, decoramos, ordenamos en memoria, paginamos.
    const needsInMemorySort = sort_by === 'next_payment_date';

    let data: any[];
    let total: number;

    if (needsInMemorySort) {
      const allMatched = await this.prisma.purchase_orders.findMany({
        where,
        include,
      });
      const enriched = await this.decorateWithNextPaymentDate(allMatched);
      // nulls al final (sin plan de pago), resto asc.
      enriched.sort((a, b) => {
        const av = a.next_payment_date;
        const bv = b.next_payment_date;
        if (av === bv) return 0;
        if (av === null) return 1;
        if (bv === null) return -1;
        return sort_order === 'asc'
          ? av.localeCompare(bv)
          : bv.localeCompare(av);
      });
      total = enriched.length;
      data = enriched.slice(skip, skip + limit);
    } else {
      [data, total] = await Promise.all([
        this.prisma.purchase_orders.findMany({
          where,
          include,
          skip,
          take: limit,
          orderBy,
        }),
        this.prisma.purchase_orders.count({ where }),
      ]);
      data = await this.decorateWithNextPaymentDate(data);
    }

    return {
      data,
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * CP-ID-VNDX-2026-08-18-PO-PROD — F1.S5 / ADR-001.
   * Mapea el sort_by cerrado al orderBy soportado por Prisma. Rechaza valores
   * no listados (el DTO ya bloquea por `@IsEnum`, esto es la red final).
   */
  private resolveOrderBy(
    sort_by:
      | 'order_date'
      | 'next_payment_date'
      | 'supplier_name'
      | 'total'
      | 'status',
    sort_order: 'asc' | 'desc',
  ): any {
    switch (sort_by) {
      case 'order_date':
        return { order_date: sort_order };
      case 'total':
        return { total_amount: sort_order };
      case 'status':
        return { status: sort_order };
      case 'supplier_name':
        return { suppliers: { name: sort_order } };
      case 'next_payment_date':
        // Manejado en findAll() con orden en memoria.
        return { order_date: 'desc' };
      default:
        throw new VendixHttpException(
          ErrorCodes.PO_INVALID_SORT_BY,
          'sort_by no soportado.',
        );
    }
  }

  /**
   * Bug 4 — Decorador batched para `findAll` (sin tocar `findOne` ni el resto del contrato).
   *
   * Devuelve una copia del array original enriquecida con `next_payment_date` y
   * `next_payment_due_in_days` por OC. El cálculo se hace con una sola query
   * batched sobre `purchase_order_payment_schedules` (status='planned'), con
   * fallback al `payment_due_date` de la OC si no hay cuotas planeadas.
   *
   * No muta los objetos originales; spread shallow para preservar la shape que
   * el resto del repo espera de `findAll`.
   */
  private async decorateWithNextPaymentDate<T extends { id: number }>(
    rows: T[],
  ): Promise<
    Array<
      T & {
        next_payment_date: string | null;
        next_payment_due_in_days: number | null;
      }
    >
  > {
    if (!rows.length) return [];
    const poIds = rows.map((r) => r.id);
    const map = await this.deriveNextPaymentDates(poIds);
    const writtenOff = await fullyWrittenOffOrders(this.prisma, rows);
    const todayLocal = localDateString(new Date(), DEFAULT_STORE_TIMEZONE);
    return rows.map((row) => {
      // QUI-711: una OC 100% pagada no tiene "próximo pago" aunque conserve
      // cuotas o payment_due_date históricos. QUI-1087 (D13): una OC
      // cancelada tampoco (ya no se le debe nada al proveedor).
      const r = row as { payment_status?: string; status?: string };
      // QUI-1421: ni una castigada completa.
      if (
        r.payment_status === 'paid' ||
        r.status === 'cancelled' ||
        writtenOff.has(row.id)
      ) {
        return {
          ...row,
          next_payment_date: null,
          next_payment_due_in_days: null,
        };
      }
      const next = map.get(row.id);
      if (!next || !next.date) {
        return {
          ...row,
          next_payment_date: null,
          next_payment_due_in_days: null,
        };
      }
      const days = daysBetweenDateStrings(todayLocal, next.date);
      return {
        ...row,
        next_payment_date: next.date,
        next_payment_due_in_days: days,
      };
    });
  }

  /**
   * Bug 4 — Helper público de derivación. Recibe un set de PO ids y devuelve un
   * `Map<poId, { date: string | null }>` con la próxima fecha de pago planeada
   * pendiente (`status IN ('planned','materialized','partial')`, fecha ASC) o
   * `null` si no hay. QUI-713: tras la recepción de la OC las cuotas pendientes
   * quedan en 'materialized' (copiadas a CxP) y siguen siendo pendientes.
   * QUI-714: una cuota con abono ('partial') también se debe; solo las 'paid'
   * se excluyen. Exposed para tests y para que
   * `findOne` pueda enriquecer en el futuro sin duplicar lógica.
   *
   * Implementación: usa `$queryRaw` directo contra `baseClient` porque
   * `StorePrismaService` no expone `purchase_order_payment_schedules` como
   * delegado (es un modelo de control interno de las OCs, sin scope por store).
   * El fallback usa `this.prisma.purchase_orders` (sí delegado) para el
   * `payment_due_date`.
   */
  async deriveNextPaymentDates(
    poIds: number[],
  ): Promise<Map<number, { date: string | null }>> {
    const out = new Map<number, { date: string | null }>();
    if (!poIds.length) return out;
    // Schedules planeadas: query raw batched sobre la tabla puente.
    // El model existe en el schema pero no se delega en StorePrismaService.
    // ANY/ALL de los ids se sanitiza con BIGINT parameter binding.
    const idsList = poIds.join(',');
    const rows: Array<{ purchase_order_id: number; scheduled_date: Date }> =
      await this.prisma.$queryRawUnsafe(
        `SELECT purchase_order_id, scheduled_date
         FROM purchase_order_payment_schedules
         WHERE purchase_order_id IN (${idsList})
           AND status IN ('planned', 'materialized', 'partial') -- QUI-713, QUI-714
         ORDER BY purchase_order_id ASC, scheduled_date ASC`,
      );
    for (const r of rows) {
      if (!out.has(r.purchase_order_id)) {
        out.set(r.purchase_order_id, {
          date: dateOnlyString(r.scheduled_date),
        });
      }
    }
    // Fallback: si no hay schedules planeados, usar payment_due_date de la OC.
    const fallbackIds = poIds.filter((id) => !out.has(id));
    if (fallbackIds.length) {
      const orders = await this.prisma.purchase_orders.findMany({
        where: { id: { in: fallbackIds } },
        select: { id: true, payment_due_date: true },
      });
      for (const o of orders) {
        out.set(o.id, {
          date: o.payment_due_date
            ? dateOnlyString(o.payment_due_date)
            : null,
        });
      }
    }
    return out;
  }

  findByStatus(
    status: purchase_order_status_enum,
    query: PurchaseOrderQueryDto,
  ) {
    return this.findAll({
      ...query,
      status,
    });
  }

  findPending(query: PurchaseOrderQueryDto) {
    return this.findAll({
      ...query,
      status: purchase_order_status_enum.approved,
    });
  }

  findBySupplier(supplierId: number, query: PurchaseOrderQueryDto) {
    return this.findAll({
      ...query,
      supplier_id: supplierId,
    });
  }

  /**
   * CP-PURCHASE-TRANSPARENCY R2 — una orden inexistente ya no se disfraza de
   * éxito.
   *
   * `findUnique` devuelve `null` cuando no hay fila, y el handler envolvía ese
   * `null` en el sobre de éxito del `ResponseService`. `GET /:id` con un id
   * inventado respondía:
   *
   *     HTTP/1.1 200 OK
   *     {"success":true,"message":"Orden de compra obtenida exitosamente","data":null}
   *
   * Con eso el detalle del frontend pinta una página entera: título
   * «OC #undefined», todos los campos en «—», «Productos (0)» y el botón
   * Imprimir operativo. El cliente pidió un recurso y recibió otra cosa sin que
   * nada se lo dijera: es el mismo defecto que persigue este plan un nivel más
   * abajo que el `responseService.error` que arregló `fe9736bd7`.
   *
   * Se lanza `PO_FIND_001` (404), el código YA REGISTRADO en
   * `error-codes.ts` para «Orden de compra no encontrada» — el mismo que ya
   * usan `loadOrderOrFail()` y `configurePaymentPlan()`. No se introduce
   * ningún código nuevo.
   *
   * **Alcance multi-tenant — 404, nunca 403.** `this.prisma` es el
   * `StorePrismaService`: la extensión de alcance inyecta
   * `{ location: { store_id } }` en el `where` (registro relacional
   * `purchase_orders` en `store-prisma.service.ts`), así que una orden de OTRA
   * tienda tampoco casa y sale por esta misma rama. El resultado es
   * deliberado: un 403 confirmaría la existencia del recurso a quien no debe
   * saber ni que existe. `purchase_orders.location_id` es `Int` NOT NULL, de
   * modo que el filtro relacional nunca deja fuera una orden propia.
   *
   * Consumidores auditados antes de lanzar (el riesgo real es quien ramificaba
   * sobre el `null`):
   *   · `purchase-orders.controller.ts` `findOne()` — el destinatario del
   *     arreglo: la excepción sube al `AllExceptionsFilter` y sale 404 con
   *     `error_code`.
   *   · `configurePaymentPlan()` (final del método, más abajo en este mismo
   *     fichero) — reusa `findOne()` para devolver la orden ya modificada, y
   *     ese camino solo se alcanza tras haber lanzado `PO_FIND_001` él mismo
   *     si la orden no existía. Inalcanzable con `null`; sin cambio.
   *   · `OrgPurchaseOrdersService.findOne()` es un método DISTINTO (alcance
   *     organización) y ya lanzaba `NotFoundException`: este cambio alinea el
   *     alcance tienda con el hermano que siempre estuvo bien.
   */
  async findOne(id: number) {
    const order = await this.prisma.purchase_orders.findUnique({
      where: { id },
      include: {
        suppliers: true,
        location: true,
        purchase_order_items: {
          include: {
            // QUI-1017 — unidades de stock/compra para `receipt_uom_block`.
            products: { include: PURCHASE_UOM_RELATIONS_SELECT },
            product_variants: true,
            purchase_order_item_taxes: { orderBy: { sequence: 'asc' } },
          },
        },
        // QUI-647 — el detalle de la OC expone el calendario de pagos completo
        // (fechas, montos, estados) ordenado cronológicamente; es la superficie
        // donde el operador audita la deuda con el proveedor.
        payment_schedules: {
          orderBy: { scheduled_date: 'asc' },
        },
      },
    });

    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.PO_FIND_001,
        `La orden de compra ${id} no existe.`,
        { purchase_order_id: id },
      );
    }

    const written_off_amount = await writtenOffForOrder(this.prisma, id);
    // QUI-1422 — la retención de una compra se practica al aceptarse su
    // documento soporte: desde ahí «Pagar» ya no avisa que falta.
    const support_document = await this.prisma.invoices.findFirst({
      where: {
        purchase_order_id: id,
        invoice_type: 'support_document',
        status: 'accepted',
      },
      select: { id: true },
    });
    return {
      ...order,
      support_document_accepted: support_document != null,
      purchase_order_items: await this.withReceiptUomBlocks(
        order.purchase_order_items,
      ),
      // QUI-1421 — la ventana de pago no propone lo que ya se castigó.
      written_off_amount,
      // Solo existe la cuenta castigada: no se puede pagar hasta recibir más.
      payable_written_off:
        written_off_amount > 0 &&
        (await findOrderPayable(this.prisma, id))?.status === 'written_off',
    };
  }

  /**
   * Campos escalares que un borrador acepta. Es una allowlist y no un spread del
   * DTO porque `UpdatePurchaseOrderDto` es `PartialType(CreatePurchaseOrderDto)`
   * y arrastra claves que NO son columnas de `purchase_orders` — entre ellas
   * `items`. Pasarlo crudo a `data` hacía que Prisma abortara con
   * "Unknown argument `items`" en TODA llamada a update(); el catch del
   * controller devolvía ese fallo como HTTP 200, así que editar una orden nunca
   * funcionó y además lo aparentaba. `status` queda deliberadamente fuera: solo
   * se escribe vía assertTransition().
   */
  /**
   * Normaliza una fecha entrante a `Date` o `undefined`. Era una closure dentro
   * de `create()`; se eleva a la clase porque `update()` persiste los mismos
   * campos de lote y debe interpretarlos igual.
   */
  private static toDateOrUndefined(v: unknown): Date | undefined {
    if (v == null || v === '') return undefined;
    if (v instanceof Date) return v;
    const d = new Date(String(v));
    return Number.isNaN(d.getTime()) ? undefined : d;
  }

  private static readonly UPDATABLE_ORDER_FIELDS = [
    'supplier_id',
    'location_id',
    'expected_date',
    'notes',
    'internal_notes',
    'discount_amount',
    'shipping_cost',
    // C.4 — sin esta clave la edición de un borrador PERDÍA el modo de flete en
    // silencio: el operador elegía prorratear, la allowlist descartaba el campo
    // y la recepción usaba el valor viejo. El modo es editable mientras la orden
    // sea borrador y queda sellado al recibir; cambiarlo después exigiría
    // reprocesar capas de costo, y eso no se hace.
    'shipping_cost_allocation',
    'shipping_method',
    'payment_terms',
    'payment_due_date',
    'order_type',
    'prices_include_tax',
    'supplier_invoice_number',
    'supplier_invoice_date',
  ] as const;

  async update(id: number, updatePurchaseOrderDto: UpdatePurchaseOrderDto) {
    return this.prisma.$transaction(async (tx) => {
      // El mismo candado que toma `approve()`: no se edita lo que se está aprobando.
      await lockPurchaseOrderRow(tx as unknown as Prisma.TransactionClient, id);
      const order = await this.loadOrderOrFail(tx, id);
      // Solo un borrador es editable: una orden aprobada ya comprometió al
      // proveedor y una recibida respalda inventario y asientos contables.
      this.assertMutable(order, 'editar');

      const {
        items,
        scan_attachment: scanAttachment,
        ...rest
      } = updatePurchaseOrderDto as UpdatePurchaseOrderDto & {
        items?: any[];
      };

      // C.7 — misma regla de flete e impuesto que en la creación. `PartialType`
      // vuelve opcional a `location_id`, y `@IsOptional()` desactiva TODOS los
      // validadores colgados de esa propiedad cuando llega ausente: el
      // validador cruzado NO corre en una edición parcial. Acá sí.
      const freightContractError = validateFreightAndTaxHeader({
        shipping_cost: updatePurchaseOrderDto.shipping_cost,
        shipping_cost_allocation:
          updatePurchaseOrderDto.shipping_cost_allocation,
        prices_include_tax: updatePurchaseOrderDto.prices_include_tax,
        items,
      });
      if (freightContractError) {
        throw new BadRequestException(freightContractError);
      }

      const data: Record<string, unknown> = {};
      for (const field of PurchaseOrdersService.UPDATABLE_ORDER_FIELDS) {
        if (rest[field as keyof typeof rest] !== undefined) {
          data[field] = rest[field as keyof typeof rest];
        }
      }

      // C.4 — la cabecera vigente. El flete y su modo pueden venir a medias en
      // un PATCH (sólo el monto, sólo el modo, ninguno), así que el reparto se
      // resuelve sobre la combinación de lo enviado y lo ya persistido, nunca
      // sobre el DTO a secas.
      const currentHeader = (await tx.purchase_orders.findUnique({
        where: { id },
        select: {
          shipping_cost: true,
          shipping_cost_allocation: true,
          subtotal_amount: true,
          tax_amount: true,
        },
      })) as {
        shipping_cost: unknown;
        shipping_cost_allocation: string | null;
        subtotal_amount: unknown;
        tax_amount: unknown;
      } | null;

      let freightForItems: {
        requested: ShippingCostAllocation | null;
        applied: ShippingCostAllocation | null;
        shares: number[];
        total: number;
      } | null = null;

      // If items are being updated, recalculate totals.
      // FASE 4 — misma derivación bruta consistente que create(): neto por línea
      // vía resolveLineTaxes → subtotal_amount = Σ neto, total_amount = neto + IVA −
      // descuento + flete (BRUTO). Corrige además la columna: antes escribía
      // `.subtotal` (inexistente; la columna real es `subtotal_amount`, ver :838).
      if (items) {
        // QUI-486 — `update()` era un bypass del guard de variantes: se podía
        // crear la orden por variante y luego reescribir la línea a la base.
        await this.assertNoBaseLineOnVariantProduct(tx, items, {
          stage: 'create',
        });

        // QUI-661 — mismo cambio de orden que create(): el descuento entra
        // DENTRO de la derivación (baja la base gravable) en vez de restarse
        // al final sobre un IVA ya calculado sin descontar.
        const round2 = (n: number) => Math.round(n * 100) / 100;
        const headerShares = this.prorateHeaderDiscount(
          items,
          Number(updatePurchaseOrderDto.discount_amount || 0),
        );
        let netSubtotal = 0;
        let lineTax = 0;
        const netPerLine: number[] = [];
        const quantitiesPerLine: number[] = [];
        for (let i = 0; i < items.length; i++) {
          const d = this.resolveLineTaxes(
            items[i],
            updatePurchaseOrderDto,
            headerShares[i],
          );
          const qty = Number(items[i].quantity ?? 0);
          netPerLine.push(d.net_total);
          quantitiesPerLine.push(qty);
          netSubtotal += d.net_total;
          lineTax += d.tax_amount;
        }
        const subtotal = round2(netSubtotal);
        const shippingCost = Number(
          updatePurchaseOrderDto.shipping_cost ??
            currentHeader?.shipping_cost ??
            0,
        );
        const totalAmount = round2(subtotal + round2(lineTax) + shippingCost);

        data.subtotal_amount = subtotal;
        data.tax_amount = round2(lineTax);
        data.total_amount = totalAmount;

        // C.4 — al reescribir las líneas hay que REPARTIR otra vez: las
        // porciones viejas pertenecían a un lote que ya no existe. Si el reparto
        // se recalculara al editar pero no al recibir (o al contrario), la suma
        // de porciones dejaría de cuadrar con la cabecera y el invariante de C.2
        // se rompería sin que nada lo advirtiera.
        freightForItems = this.resolveFreightAllocation({
          shippingCost,
          requested:
            (updatePurchaseOrderDto.shipping_cost_allocation as
              | ShippingCostAllocation
              | undefined) ??
            (currentHeader?.shipping_cost_allocation as
              | ShippingCostAllocation
              | null
              | undefined),
          netPerLine,
          quantities: quantitiesPerLine,
          context: `update() orden ${id}`,
        });
        data.shipping_cost_allocation = freightForItems.applied;

        // Reemplazo completo de las líneas. Es seguro porque assertMutable ya
        // garantizó `draft`: sin recepciones, `quantity_received` es 0 en todas
        // y ninguna capa de costeo las referencia.
        // QUI-855 — las filas hijas de impuestos referencian la línea con
        // ON DELETE RESTRICT: se borran ANTES que las líneas.
        await tx.purchase_order_item_taxes.deleteMany({
          where: { purchase_order_items: { purchase_order_id: id } },
        });
        await tx.purchase_order_items.deleteMany({
          where: { purchase_order_id: id },
        });
        // Escritura por lotes (antes: 1 INSERT por línea + 1 por impuesto).
        // `createManyAndReturn` devuelve los ids; se ordenan ascendente para
        // casarlos con el orden de inserción y colgar de ellos los impuestos.
        const BATCH = 1000;
        for (let start = 0; start < items.length; start += BATCH) {
          const end = Math.min(start + BATCH, items.length);
          const rows: Prisma.purchase_order_itemsCreateManyInput[] = [];
          const taxRowsPerLine: Array<
            NonNullable<
              ReturnType<PurchaseOrdersService['buildItemTaxRows']>
            >['create']
          > = [];
          for (let i = start; i < end; i++) {
            const item = items[i];
            const derived = this.resolveLineTaxes(
              item,
              updatePurchaseOrderDto,
              headerShares[i],
            );
            rows.push({
              purchase_order_id: id,
              product_id: item.product_id,
              product_variant_id: item.product_variant_id ?? null,
              quantity_ordered: item.quantity,
              unit_cost: derived.unit_price_net,
              unit_price_net: derived.unit_price_net,
              discount_amount: derived.discount_total,
              discount_percentage: item.discount_percentage ?? 0,
              allocated_shipping_amount: freightForItems?.shares[i] ?? 0,
              // QUI-855 — columnas legacy derivadas de la fila IVA (ver create()).
              tax_rate: derived.legacy_tax_rate,
              tax_type: derived.legacy_tax_type,
              prices_include_tax: item.prices_include_tax ?? null,
              tax_amount: derived.tax_amount,
              notes: item.notes,
              batch_number: item.batch_number,
              manufacturing_date: PurchaseOrdersService.toDateOrUndefined(
                item.manufacturing_date,
              ),
              expiration_date: PurchaseOrdersService.toDateOrUndefined(
                item.expiration_date,
              ),
            });
            // QUI-855 — filas por impuesto: las previas se borraron arriba,
            // así que esto es un reemplazo limpio.
            taxRowsPerLine.push(this.buildItemTaxRows(derived)?.create ?? []);
          }
          const created = await tx.purchase_order_items.createManyAndReturn({
            data: rows,
            select: { id: true },
          });
          const ids = (created as Array<{ id: number }>)
            .map((r) => r.id)
            .sort((x, y) => x - y);
          const taxData = taxRowsPerLine.flatMap((taxes, offset) =>
            taxes.map((t) => ({ ...t, purchase_order_item_id: ids[offset] })),
          );
          if (taxData.length > 0) {
            await tx.purchase_order_item_taxes.createMany({ data: taxData });
          }
        }
      } else if (
        updatePurchaseOrderDto.shipping_cost !== undefined ||
        updatePurchaseOrderDto.shipping_cost_allocation !== undefined ||
        updatePurchaseOrderDto.discount_amount !== undefined
      ) {
        // ===== C.4 — editar SOLO la cabecera =====
        //
        // El PATCH del flete sin líneas era un agujero doble: ni se repartía de
        // nuevo entre las líneas (la suma dejaba de cuadrar con la cabecera) ni
        // se recalculaba `total_amount` (la rama de totales colgaba de `items`).
        // El operador subía el flete de 0 a 100.000 y la orden seguía valiendo
        // lo mismo, con la cartera y el pago cuadrando contra una cifra vieja.
        const round2 = (n: number) => Math.round(n * 100) / 100;
        const existingLines = await tx.purchase_order_items.findMany({
          where: { purchase_order_id: id },
          select: {
            id: true,
            quantity_ordered: true,
            unit_price_net: true,
            unit_cost: true,
            tax_amount: true,
          },
          orderBy: { id: 'asc' },
        });

        const netPerLine = existingLines.map(
          (l) =>
            Number(l.unit_price_net ?? l.unit_cost ?? 0) *
            Number(l.quantity_ordered ?? 0),
        );
        const quantitiesPerLine = existingLines.map((l) =>
          Number(l.quantity_ordered ?? 0),
        );
        const shippingCost = Number(
          updatePurchaseOrderDto.shipping_cost ??
            currentHeader?.shipping_cost ??
            0,
        );
        const freight = this.resolveFreightAllocation({
          shippingCost,
          requested:
            (updatePurchaseOrderDto.shipping_cost_allocation as
              | ShippingCostAllocation
              | undefined) ??
            (currentHeader?.shipping_cost_allocation as
              | ShippingCostAllocation
              | null
              | undefined),
          netPerLine,
          quantities: quantitiesPerLine,
          context: `update() cabecera de la orden ${id}`,
        });
        data.shipping_cost_allocation = freight.applied;

        // Una sentencia por hasta 1000 líneas (antes: un UPDATE por línea).
        // El único campo por línea es `allocated_shipping_amount`.
        for (let start = 0; start < existingLines.length; start += 1000) {
          const slice = existingLines.slice(start, start + 1000);
          const values = slice.map(
            (line, offset) =>
              Prisma.sql`(${line.id}::int, ${freight.shares[start + offset] ?? 0}::numeric)`,
          );
          await tx.$executeRaw(
            Prisma.sql`UPDATE purchase_order_items AS p SET allocated_shipping_amount = v.amount FROM (VALUES ${Prisma.join(values)}) AS v(id, amount) WHERE p.id = v.id`,
          );
        }

        // El total se recompone desde lo persistido: el neto y el IVA de las
        // líneas no cambian al mover el flete, pero el bruto sí.
        //
        // LÍMITE CONOCIDO: editar `discount_amount` sin reenviar las líneas NO
        // vuelve a prorratear el descuento (eso reescribiría `unit_cost` y con
        // él la base gravable de cada línea). El frontend siempre manda las
        // líneas cuando toca el descuento; acá sólo se recompone el total para
        // que la cabecera no quede mintiendo.
        const netSubtotal = netPerLine.reduce((s, v) => s + v, 0);
        const lineTax = existingLines.reduce(
          (s, l) => s + Number(l.tax_amount ?? 0),
          0,
        );
        data.subtotal_amount = round2(netSubtotal);
        data.tax_amount = round2(lineTax);
        data.total_amount = round2(
          round2(netSubtotal) + round2(lineTax) + shippingCost,
        );
      }

      // QUI-855 — idempotente: reenviar el borrador no duplica el adjunto.
      await this.linkScanAttachment(tx, id, scanAttachment);

      return tx.purchase_orders.update({
        where: { id },
        data,
        include: {
          suppliers: true,
          location: true,
          purchase_order_items: {
            include: {
              products: true,
              product_variants: true,
            },
          },
        },
      });
    }, PO_TX_OPTIONS);
  }

  /**
   * Lo que haría {@link applyDraftEdit}, sin escribir nada: antes y después de
   * cada línea, total, lo que se aparta y por qué.
   */
  async planDraftEdit(id: number, input: DraftEditInput): Promise<DraftEditPlan> {
    return (await this.resolveDraftEdit(id, input)).plan;
  }

  /**
   * Edita un borrador tocando SOLO lo nombrado. A diferencia de `update()`, que
   * reemplaza todas las líneas, las que no se nombran conservan su costo,
   * impuestos, lote y unidades. Vuelve a resolver todo bajo el candado de la
   * orden: la vista previa es una proyección, no una reserva.
   */
  async applyDraftEdit(id: number, input: DraftEditInput): Promise<DraftEditPlan> {
    return this.prisma.$transaction(async (tx) => {
      await lockPurchaseOrderRow(tx as unknown as Prisma.TransactionClient, id);
      // Se lee con el cliente de la tienda, no con `tx`: el de la transacción no
      // filtra por tenant y dejaría colar una orden o un producto ajenos. El
      // candado ya tomado impide que la orden cambie entre leer y escribir.
      const { plan, data, writes, freightShares, lines } = await this.resolveDraftEdit(
        id,
        input,
      );
      if (plan.problem) {
        throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, plan.problem);
      }

      const removedIds = writes.flatMap((w) => (w.kind === 'remove' ? [w.line_id] : []));
      const retaxedIds = writes.flatMap((w) => (w.kind === 'update' ? [w.line_id] : []));
      if (removedIds.length + retaxedIds.length > 0) {
        // Las filas de impuestos referencian la línea con ON DELETE RESTRICT.
        await tx.purchase_order_item_taxes.deleteMany({
          where: { purchase_order_item_id: { in: [...removedIds, ...retaxedIds] } },
        });
      }
      if (removedIds.length > 0) {
        await tx.purchase_order_items.deleteMany({
          where: { id: { in: removedIds }, purchase_order_id: id },
        });
      }
      const savedFreight = new Map(
        lines.map((l) => [l.id, Number(l.allocated_shipping_amount ?? 0)]),
      );
      for (const [lineId, amount] of freightShares) {
        if (savedFreight.get(lineId) === amount) continue;
        await tx.purchase_order_items.update({
          where: { id: lineId },
          data: { allocated_shipping_amount: amount },
        });
      }
      for (const write of writes) {
        if (write.kind === 'remove') continue;
        if (write.kind === 'notes') {
          await tx.purchase_order_items.update({
            where: { id: write.line_id },
            data: { notes: write.notes },
          });
          continue;
        }
        const taxes = write.taxes.length ? { create: write.taxes } : undefined;
        if (write.kind === 'update') {
          await tx.purchase_order_items.update({
            where: { id: write.line_id },
            data: {
              ...write.data,
              ...(taxes ? { purchase_order_item_taxes: taxes } : {}),
            },
          });
        } else {
          await tx.purchase_order_items.create({
            data: {
              ...write.data,
              purchase_order_id: id,
              ...(taxes ? { purchase_order_item_taxes: taxes } : {}),
            } as Prisma.purchase_order_itemsUncheckedCreateInput,
          });
        }
      }
      await tx.purchase_orders.update({ where: { id }, data });
      if (data.total_amount !== undefined) {
        // Un borrador puede tener pagos: con otro total, «pagada» puede dejar de serlo.
        await tx.purchase_orders.update({
          where: { id },
          data: { payment_status: await this.recalculatePaymentStatus(id, tx) },
        });
      }
      return plan;
    }, PO_TX_OPTIONS);
  }

  /** Resuelve la edición. Solo lee, siempre dentro de la tienda actual. */
  private async resolveDraftEdit(id: number, input: DraftEditInput) {
    const db = this.prisma as any;
    type DraftWrite =
      | { kind: 'remove'; line_id: number }
      | { kind: 'notes'; line_id: number; notes: string }
      | { kind: 'update'; line_id: number; data: Record<string, unknown>; taxes: any[] }
      | { kind: 'add'; data: Record<string, unknown>; taxes: any[] };

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const order = await db.purchase_orders.findUnique({
      where: { id },
      include: {
        suppliers: { select: { id: true, name: true } },
        location: { select: { id: true, name: true } },
        purchase_order_items: {
          orderBy: { id: 'asc' },
          include: {
            products: { select: { name: true } },
            product_variants: { select: { name: true } },
            purchase_order_item_taxes: { orderBy: { sequence: 'asc' } },
          },
        },
        payment_schedules: { select: { id: true } },
      },
    });
    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.PO_FIND_001,
        `La orden de compra ${id} no existe.`,
        { purchase_order_id: id },
      );
    }
    this.assertMutable(order, 'editar');

    const existing: any[] = order.purchase_order_items ?? [];
    const plan: DraftEditPlan = {
      order_number: order.order_number,
      status: order.status,
      supplier: order.suppliers?.name ?? null,
      header: [],
      lines: [],
      skipped: [],
      total_before: Number(order.total_amount ?? 0),
      total_after: Number(order.total_amount ?? 0),
      warnings: [],
      problem: null,
    };
    const data: Record<string, unknown> = {};
    const writes: DraftWrite[] = [];
    const freightShares = new Map<number, number>();
    const stop = (problem: string) => {
      plan.problem = problem;
      return { plan, data, writes, freightShares, lines: existing };
    };

    // ── Cabecera ────────────────────────────────────────────────────────
    const setHeader = (change: DraftHeaderChange, value: unknown) => {
      if ((change.from ?? '') === change.to) return;
      plan.header.push(change);
      data[change.field] = value;
    };
    if (input.supplier_id !== undefined && input.supplier_id !== order.supplier_id) {
      const supplier = await db.suppliers.findFirst({
        where: { id: input.supplier_id, state: 'active' },
        select: { id: true, name: true },
      });
      if (!supplier) return stop(`El proveedor #${input.supplier_id} no existe o no está activo.`);
      setHeader(
        { field: 'supplier_id', label: 'Proveedor', from: plan.supplier, to: supplier.name },
        supplier.id,
      );
    }
    if (input.location_id !== undefined && input.location_id !== order.location_id) {
      const location = await db.inventory_locations.findFirst({
        where: { id: input.location_id },
        select: { id: true, name: true },
      });
      if (!location) return stop(`La bodega #${input.location_id} no existe en esta tienda.`);
      setHeader(
        {
          field: 'location_id',
          label: 'Bodega',
          from: order.location?.name ?? null,
          to: location.name,
        },
        location.id,
      );
    }
    if (input.expected_date !== undefined) {
      const date = PurchaseOrdersService.toDateOrUndefined(input.expected_date);
      if (!date) return stop(`La fecha de entrega «${input.expected_date}» no es válida (AAAA-MM-DD).`);
      setHeader(
        {
          field: 'expected_date',
          label: 'Entrega esperada',
          from: order.expected_date
            ? new Date(order.expected_date).toISOString().slice(0, 10)
            : null,
          to: date.toISOString().slice(0, 10),
        },
        date,
      );
    }
    for (const [field, label] of [
      ['payment_terms', 'Condiciones de pago'],
      ['notes', 'Notas'],
    ] as const) {
      const value = input[field];
      if (value !== undefined) {
        setHeader({ field, label, from: order[field] ?? null, to: value }, value);
      }
    }

    // ── Líneas ──────────────────────────────────────────────────────────
    const items = input.items ?? [];
    if (items.length > DRAFT_EDIT_MAX_LINES) {
      return stop(
        `Son ${items.length} productos y el máximo por aprobación es ${DRAFT_EDIT_MAX_LINES}: pásalos por partes.`,
      );
    }
    const { matched, skipped } = matchDraftLines(items, existing);
    plan.skipped.push(...skipped);

    const newInputs = matched.flatMap((m) => (m.kind === 'new' ? [m.input] : []));
    const products: any[] = newInputs.length
      ? await db.products.findMany({
          where: { id: { in: [...new Set(newInputs.map((n) => n.product_id))] } },
          select: {
            id: true,
            name: true,
            state: true,
            purchase_uom_id: true,
            stock_uom_id: true,
            product_variants: { select: { id: true, name: true } },
          },
        })
      : [];
    const productById = new Map<number, any>(products.map((p) => [p.id, p]));

    /** Neto e impuesto de las líneas como quedarán, para rehacer los totales. */
    const resulting = new Map<
      number | string,
      { net: number; quantity: number; tax: number }
    >(
      existing.map((l) => [
        l.id as number,
        {
          net: savedLineNetTotal(l),
          quantity: Number(l.quantity_ordered ?? 0),
          tax: Number(l.tax_amount ?? 0),
        },
      ]),
    );
    // El descuento general de la orden va repartido dentro de las líneas: se
    // separa del propio para conservar su valor y repartirlo entre las finales.
    const generalDiscount = Number(order.discount_amount ?? 0);
    const prorate = this.prorateHeaderDiscount.bind(this);
    const entries = splitGeneralDiscount(existing, generalDiscount, prorate);
    const INSEPARABLE =
      'la orden tiene un descuento general que no se puede separar del de sus productos: haz el cambio en la orden';
    type LineItem = Parameters<PurchaseOrdersService['resolveLineTaxes']>[0] & {
      unit_price: number;
      quantity: number;
    };
    type Derived = ReturnType<PurchaseOrdersService['resolveLineTaxes']>;
    /** Líneas por calcular; esperan a que el lote final diga cuánto les toca. */
    const pending = new Map<
      number | string,
      { item: LineItem; finish: (derived: Derived, share: number) => void }
    >();
    const taxInputs = (rows: any[], over: (t: any) => Record<string, unknown> = () => ({})) =>
      rows.map((t) => ({
        tax_rate_id: t.tax_rate_id,
        tax_name: t.tax_name,
        tax_type: t.tax_type,
        tax_rate: t.tax_rate == null ? null : Number(t.tax_rate),
        calc_mode: t.calc_mode,
        fixed_amount_per_unit:
          t.fixed_amount_per_unit == null ? null : Number(t.fixed_amount_per_unit),
        base_mode: t.base_mode,
        sequence: t.sequence,
        is_inclusive: t.is_inclusive === true,
        add_to_cost: t.add_to_cost,
        amount_override: t.amount_override == null ? null : Number(t.amount_override),
        ...over(t),
      }));
    /** La línea guardada tal como se digitó, con su descuento propio. */
    const savedItem = (line: any): LineItem => ({
      unit_price: entries!.get(line.id)!.unit_price,
      ...entries!.get(line.id)!.discount,
      quantity: Number(line.quantity_ordered ?? 0),
      prices_include_tax: false,
      tax_rate: 0,
      tax_type: line.tax_type,
      taxes: taxInputs(savedLineTaxes(line)),
    });
    /** La línea como quedaría sin su parte del descuento general. */
    const withoutShare = (line: any) => {
      if (!(entries!.get(line.id)!.share > 0)) return line;
      const own = this.resolveLineTaxes(savedItem(line), { prices_include_tax: false });
      return {
        ...line,
        unit_cost: own.unit_price_net,
        unit_price_net: own.unit_price_net,
        tax_amount: own.tax_amount,
        discount_amount: own.discount_total,
        purchase_order_item_taxes: own.taxes.map((t) => ({ ...t, tax_rate: t.rate })),
      };
    };
    const discountShown = (
      derived: Derived,
      list_cost: number,
      percentage: number | null | undefined,
      share: number,
    ) =>
      derived.discount_total > 0 && list_cost > 0
        ? {
            discount: {
              list_cost,
              percentage:
                share === 0 && percentage
                  ? percentage
                  : round2((1 - derived.unit_price_net / list_cost) * 100),
            },
          }
        : {};
    const lineName = (product?: string | null, variant?: string | null, ref?: number) =>
      [product ?? `producto #${ref ?? '?'}`, variant].filter(Boolean).join(' — ');

    for (const m of matched) {
      if (m.kind === 'existing') {
        const line = m.line;
        const oldQty = Number(line.quantity_ordered ?? 0);
        const change: DraftLineChange = {
          kind: 'update',
          line_id: line.id,
          product_id: line.product_id,
          name: lineName(line.products?.name, line.product_variants?.name, line.product_id),
          before: savedLineSnapshot(line),
          after: null,
        };
        if (m.input.quantity === 0) {
          if (!entries) {
            plan.skipped.push({ item: change.name, reason: INSEPARABLE });
            continue;
          }
          plan.lines.push({ ...change, kind: 'remove' });
          writes.push({ kind: 'remove', line_id: line.id });
          resulting.delete(line.id);
          continue;
        }
        const quantity = m.input.quantity ?? oldQty;
        const own = entries ? withoutShare(line) : line;
        const pricing = savedLinePricing(own);
        const price = repriceLine(
          pricing,
          m.input,
          quantity,
          own === line ? pricing : savedLinePricing(line),
        );
        if (price.ok === false) {
          plan.skipped.push({ item: change.name, reason: price.reason });
          continue;
        }
        const savedTaxes = savedLineTaxes(line);
        const retaxed =
          m.input.tax_rate === undefined
            ? { ok: true as const, changed: false, taxes: savedTaxes }
            : retaxLine(savedTaxes, m.input.tax_rate, oldQty);
        if (retaxed.ok === false) {
          plan.skipped.push({ item: change.name, reason: retaxed.reason });
          continue;
        }
        // Decir que no lleva IVA también es un cambio: deja el 0 confirmado. Si
        // no se nombra, sigue sin confirmar aunque cambie lo demás.
        const unconfirmed = hasUnconfirmedTax(line);
        const taxChanged =
          retaxed.changed || (unconfirmed && m.input.tax_rate !== undefined);
        const stillUnconfirmed = unconfirmed && !taxChanged;
        const changesNotes = m.input.notes !== undefined && m.input.notes !== (line.notes ?? '');
        if (quantity === oldQty && !taxChanged && !changesNotes && !price.changed) {
          plan.skipped.push({ item: change.name, reason: 'ya está así en la orden' });
          continue;
        }
        if (quantity === oldQty && !taxChanged && !price.changed) {
          // Solo la nota: ni costo ni impuestos se recalculan, así el impuesto
          // impreso por el proveedor se queda como llegó.
          writes.push({ kind: 'notes', line_id: line.id, notes: m.input.notes as string });
          plan.lines.push({
            ...change,
            before: { ...change.before!, notes: line.notes ?? null },
            after: { ...change.before!, notes: m.input.notes },
          });
          continue;
        }
        if (!entries) {
          plan.skipped.push({ item: change.name, reason: INSEPARABLE });
          continue;
        }
        // Los impuestos no nombrados se conservan. Los porcentuales se vuelven a
        // calcular sobre el nuevo neto; los fijos por unidad que solo guardan el
        // valor impreso de la línea escalan con la cantidad.
        const taxRows: any[] = retaxed.taxes;
        // Al cambiar costo o IVA la línea queda expresada sin impuesto incluido.
        // Si no, se recalcula desde el precio digitado, con su impuesto adentro:
        // partir del neto ya redondeado correría el total por centavos.
        const restated =
          (price.changed && price.unit_price !== pricing.list) ||
          (retaxed.changed && savedTaxes.some((t) => t.is_inclusive === true));
        const entry = entries.get(line.id)!;
        let cost: Pick<LineItem, 'unit_price' | 'discount_percentage' | 'discount_amount'>;
        if (price.changed) {
          cost = {
            unit_price: restated ? price.unit_price : entry.unit_price,
            discount_percentage: price.discount_percentage,
            discount_amount: price.discount_amount,
          };
        } else if (restated) {
          // Cambió el IVA de un precio que lo traía incluido: se parte del costo
          // sin impuestos, con el descuento propio aparte.
          const discount = pricing.discount_total;
          cost = {
            unit_price:
              oldQty > 0 ? (savedLineNetTotal(own) + discount) / oldQty : pricing.list,
            discount_amount:
              pricing.exact_percentage !== null && oldQty > 0
                ? round2((discount * quantity) / oldQty)
                : discount,
          };
        } else {
          cost = { unit_price: entry.unit_price, ...entry.discount };
        }
        const ownAmount = Number(cost.discount_amount ?? 0);
        if (ownAmount > cost.unit_price * quantity + 0.005) {
          plan.skipped.push({ item: change.name, reason: discountExceeds(ownAmount) });
          continue;
        }
        const write: DraftWrite = { kind: 'update', line_id: line.id, data: {}, taxes: [] };
        writes.push(write);
        plan.lines.push(change);
        if (changesNotes) change.before!.notes = line.notes ?? null;
        pending.set(line.id, {
          item: {
            ...cost,
            quantity,
            prices_include_tax: false,
            tax_rate: 0,
            tax_type: line.tax_type,
            taxes: taxInputs(taxRows, (t) => ({
              is_inclusive: !restated && t.is_inclusive === true,
              amount_override:
                t.calc_mode === 'fixed_per_unit' && t.amount_override != null && oldQty > 0
                  ? round2((Number(t.amount_override) * quantity) / oldQty)
                  : null,
            })),
          },
          finish: (derived, share) => {
            write.data = {
              quantity_ordered: quantity,
              unit_cost: derived.unit_price_net,
              unit_price_net: derived.unit_price_net,
              tax_amount: derived.tax_amount,
              tax_rate: stillUnconfirmed ? null : derived.legacy_tax_rate,
              tax_type: derived.legacy_tax_type,
              discount_amount: derived.discount_total,
              ...(price.changed ? { discount_percentage: price.discount_percentage } : {}),
              ...(restated ? { prices_include_tax: false } : {}),
              ...(changesNotes ? { notes: m.input.notes } : {}),
            };
            write.taxes = this.buildItemTaxRows(derived)?.create ?? [];
            change.after = {
              quantity,
              unit_cost: derived.unit_price_net,
              ...discountShown(
                derived,
                price.changed ? price.unit_price : pricing.list,
                price.changed ? price.discount_percentage : pricing.exact_percentage,
                share,
              ),
              taxes: stillUnconfirmed
                ? [UNCONFIRMED_TAX]
                : derived.taxes.map((t) => describeTax({ ...t, tax_rate: t.rate }, quantity)),
              ...(changesNotes ? { notes: m.input.notes } : {}),
            };
          },
        });
        continue;
      }

      const { input: wanted } = m;
      const product = productById.get(wanted.product_id);
      if (!entries) {
        plan.skipped.push({
          item: product?.name ?? `producto #${wanted.product_id}`,
          reason: INSEPARABLE,
        });
        continue;
      }
      if (!product || product.state === 'archived') {
        plan.skipped.push({
          item: product?.name ?? `producto #${wanted.product_id}`,
          reason: product ? 'está archivado' : 'no existe en esta tienda',
        });
        continue;
      }
      const variants: any[] = product.product_variants ?? [];
      const variant = variants.find((v) => v.id === wanted.product_variant_id);
      if (wanted.product_variant_id !== undefined && !variant) {
        plan.skipped.push({
          item: product.name,
          reason: `la variante #${wanted.product_variant_id} no es de este producto`,
        });
        continue;
      }
      if (variants.length > 0 && !variant) {
        plan.skipped.push({
          item: product.name,
          reason: `tiene variantes: di cuál (${variants
            .slice(0, 10)
            .map((v) => `${v.name ?? 'sin nombre'} #${v.id}`)
            .join(', ')})`,
        });
        continue;
      }
      const isIngredient = order.order_type === 'ingredient';
      const write: DraftWrite = { kind: 'add', data: {}, taxes: [] };
      writes.push(write);
      const change: DraftLineChange = {
        kind: 'add',
        line_id: null,
        product_id: product.id,
        name: lineName(product.name, variant?.name),
        before: null,
        after: null,
      };
      plan.lines.push(change);
      const key = `new:${writes.length - 1}`;
      // Reserva su lugar en el orden de las líneas; los valores llegan al calcular.
      resulting.set(key, { net: 0, quantity: wanted.quantity, tax: 0 });
      pending.set(key, {
        item: {
          unit_price: wanted.unit_price,
          quantity: wanted.quantity,
          prices_include_tax: false,
          discount_percentage: wanted.discount_percentage,
          tax_rate: wanted.tax_rate,
        },
        finish: (derived, share) => {
          write.data = {
            product_id: product.id,
            product_variant_id: variant?.id ?? null,
            quantity_ordered: wanted.quantity,
            unit_cost: derived.unit_price_net,
            unit_price_net: derived.unit_price_net,
            discount_amount: derived.discount_total,
            discount_percentage: wanted.discount_percentage ?? 0,
            tax_rate: derived.legacy_tax_rate,
            tax_type: derived.legacy_tax_type,
            tax_amount: derived.tax_amount,
            prices_include_tax: false,
            notes: wanted.notes ?? null,
            purchase_uom_id: isIngredient ? (product.purchase_uom_id ?? null) : null,
            stock_uom_id: isIngredient ? (product.stock_uom_id ?? null) : null,
          };
          write.taxes = this.buildItemTaxRows(derived)?.create ?? [];
          change.after = {
            quantity: wanted.quantity,
            unit_cost: derived.unit_price_net,
            ...discountShown(derived, wanted.unit_price, wanted.discount_percentage, share),
            taxes:
              derived.legacy_tax_rate === null
                ? [UNCONFIRMED_TAX]
                : derived.taxes.map((t) =>
                    describeTax({ ...t, tax_rate: t.rate }, wanted.quantity),
                  ),
            ...(wanted.notes ? { notes: wanted.notes } : {}),
          };
        },
      });
    }

    if (plan.lines.length === 0 && plan.header.length === 0) {
      return stop(
        plan.skipped.length
          ? `No hay nada que cambiar: ${plan.skipped.map((s) => `${s.item}: ${s.reason}`).join('; ')}.`
          : 'No hay nada que cambiar: la orden ya está así.',
      );
    }
    if (resulting.size === 0) {
      return stop('La orden quedaría sin productos. Si ya no la necesitas, cancélala.');
    }

    // Una nota no mueve dinero: ni el flete ni los totales se rehacen.
    if (entries && writes.some((w) => w.kind !== 'notes')) {
      const keys = [...resulting.keys()];
      const lineById = new Map(existing.map((l) => [l.id as number, l]));
      let shares: number[] = [];
      if (generalDiscount > 0) {
        const weights = keys.map((key) => {
          const item = pending.get(key)?.item;
          if (item) return { unit_price: item.unit_price, quantity: item.quantity };
          return {
            unit_price: entries.get(key as number)!.unit_price,
            quantity: resulting.get(key)!.quantity,
          };
        });
        const gross = weights.reduce((s, w) => s + w.unit_price * w.quantity, 0);
        if (generalDiscount > gross + 0.005) {
          return stop(
            'El descuento general de la orden supera lo que quedarían valiendo sus productos: ajústalo en la orden.',
          );
        }
        shares = prorate(weights, generalDiscount);
        plan.general_discount = generalDiscount;
        // Las líneas que no se nombraron conservan todo lo suyo; solo se rehace
        // la parte del descuento general que ahora les toca.
        keys.forEach((key, index) => {
          if (typeof key !== 'number' || pending.has(key)) return;
          if (entries.get(key)!.share === shares[index]) return;
          const write: DraftWrite = { kind: 'update', line_id: key, data: {}, taxes: [] };
          writes.push(write);
          pending.set(key, {
            item: savedItem(lineById.get(key)),
            finish: (derived) => {
              write.data = {
                unit_cost: derived.unit_price_net,
                unit_price_net: derived.unit_price_net,
                tax_amount: derived.tax_amount,
                discount_amount: derived.discount_total,
              };
              write.taxes = this.buildItemTaxRows(derived)?.create ?? [];
            },
          });
        });
      }
      keys.forEach((key, index) => {
        const line = pending.get(key);
        if (!line) return;
        const share = shares[index] ?? 0;
        const derived = this.resolveLineTaxes(line.item, { prices_include_tax: false }, share);
        line.finish(derived, share);
        resulting.set(key, {
          net: derived.net_total,
          quantity: line.item.quantity,
          tax: derived.tax_amount,
        });
      });
      const lines = [...resulting.values()];
      const netPerLine = lines.map((l) => l.net);
      const shippingCost = Number(order.shipping_cost ?? 0);
      // Las porciones de flete anteriores pertenecían a otro lote de líneas.
      const freight = this.resolveFreightAllocation({
        shippingCost,
        requested: order.shipping_cost_allocation,
        netPerLine,
        quantities: lines.map((l) => l.quantity),
        context: `edición puntual de la orden ${id}`,
      });
      data.shipping_cost_allocation = freight.applied;
      keys.forEach((key, index) => {
        const share = freight.shares[index] ?? 0;
        if (typeof key === 'number') freightShares.set(key, share);
        else {
          const write = writes[Number(key.slice('new:'.length))];
          if (write.kind === 'add') write.data.allocated_shipping_amount = share;
        }
      });
      // Centavos que el total ya traía por líneas que solo guardan el unitario
      // redondeado: los de las líneas que no cambian se conservan, o editar otra
      // movería el total; los de una quitada o recalculada se van con ella.
      const rounding =
        plan.total_before -
        existing.reduce(
          (s, l) => s + savedLineNetTotal(l) + Number(l.tax_amount ?? 0),
          shippingCost,
        );
      const changedIds = new Set(
        writes.flatMap((w) => (w.kind === 'remove' || w.kind === 'update' ? [w.line_id] : [])),
      );
      const subtotal = round2(
        netPerLine.reduce((s, v) => s + v, 0) +
          keptRounding(existing, (l) => !changedIds.has(l.id), rounding),
      );
      const tax = round2(lines.reduce((s, l) => s + l.tax, 0));
      data.subtotal_amount = subtotal;
      data.tax_amount = tax;
      data.total_amount = round2(subtotal + tax + shippingCost);
      plan.total_after = data.total_amount as number;

      const { _sum } = await db.purchase_order_payments.aggregate({
        where: { purchase_order_id: id },
        _sum: { amount: true },
      });
      const paid = Number(_sum.amount ?? 0);
      // Si ya estaba pagada de más, subir el total la acerca a cuadrar: se permite.
      if (paid > plan.total_after + 0.005 && plan.total_after < plan.total_before) {
        const cop = (n: number) =>
          `$${new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 }).format(n)}`;
        return stop(
          `La orden ya tiene ${cop(paid)} pagados y quedaría en ${cop(plan.total_after)}: el total no puede bajar de lo pagado.`,
        );
      }
      const statusBefore = String(order.payment_status ?? 'unpaid');
      const statusAfter = PurchaseOrdersService.paymentStatusFor(paid, plan.total_after);
      if (paid > 0 || statusBefore !== statusAfter) {
        plan.payment = { paid, status_before: statusBefore, status_after: statusAfter };
      }
      if (
        (order.payment_schedules ?? []).length > 0 &&
        plan.total_after !== plan.total_before
      ) {
        plan.warnings.push(
          'El calendario de pagos de la orden no se recalcula con el nuevo total: revísalo en la orden.',
        );
      }
    }
    return { plan, data, writes, freightShares, lines: existing };
  }

  /**
   * Si un flujo frena aprobar esta orden, sin pedir nada todavía: `held` es el
   * motivo que lo impide y `will_request` avisa que intentarlo solo enviaría la
   * solicitud.
   */
  async previewApproval(id: number) {
    return this.previewGate(await this.approvalGateInput(id));
  }

  /** Lo mismo para registrar este pago a proveedor. */
  async previewPaymentApproval(purchaseOrderId: number, dto: RegisterPaymentDto) {
    if (!(await operationIsGoverned(this.prisma, 'supplier_payment.register'))) {
      return this.previewGate(null);
    }
    const po = await this.prisma.purchase_orders.findUnique({
      where: { id: purchaseOrderId },
      select: { supplier_id: true },
    });
    return this.previewGate(
      po ? this.paymentGateInput(purchaseOrderId, po.supplier_id, dto) : null,
    );
  }

  private async previewGate(
    input: ApprovalGateInput | null,
  ): Promise<{ held: string | null; will_request: boolean }> {
    if (!input) return { held: null, will_request: false };
    const decision = await peekApproval(this.prisma, input);
    return {
      held:
        decision.status === 'pending' || decision.status === 'rejected'
          ? await gateMessage(this.prisma, decision.gate)
          : null,
      will_request: decision.status === 'would_request',
    };
  }

  private paymentGateInput(
    purchaseOrderId: number,
    supplierId: number | null,
    dto: RegisterPaymentDto,
  ): ApprovalGateInput {
    return {
      operation: 'supplier_payment.register',
      entity_type: 'purchase_order',
      entity_id: purchaseOrderId,
      amount: Number(dto.amount),
      context: {
        purchase_order_id: purchaseOrderId,
        supplier_id: supplierId,
        amount: dto.amount,
        payment_method: dto.payment_method,
      },
      request: { method: 'registerPurchaseOrderPayment', args: [purchaseOrderId, dto] },
    };
  }

  /** Líneas en las que nadie ha dicho si llevan impuesto. */
  private static readonly TAX_CONFIRMATION_SELECT = {
    status: true,
    order_number: true,
    subtotal_amount: true,
    tax_amount: true,
    total_amount: true,
    purchase_order_items: {
      orderBy: { id: 'asc' },
      select: {
        id: true,
        tax_rate: true,
        quantity_ordered: true,
        unit_cost: true,
        unit_price_net: true,
        products: { select: { name: true } },
        product_variants: { select: { name: true } },
        purchase_order_item_taxes: { select: { id: true } },
      },
    },
    payment_schedules: {
      where: { status: { in: ['planned', 'partial'] } },
      orderBy: [{ scheduled_date: 'asc' }, { id: 'asc' }],
      select: { id: true, amount: true, paid_amount: true },
    },
  } satisfies Prisma.purchase_ordersSelect;

  /** El borrador y sus líneas sin respuesta de IVA, o `null` si no falta nada. */
  private async findUnconfirmedTax(
    db: any,
    id: number,
  ): Promise<{ order: any; lines: any[] } | null> {
    const order = await db.purchase_orders.findUnique({
      where: { id },
      select: PurchaseOrdersService.TAX_CONFIRMATION_SELECT,
    });
    if (order?.status !== 'draft') return null;
    const lines = (order.purchase_order_items ?? []).filter(hasUnconfirmedTax);
    return lines.length > 0 ? { order, lines } : null;
  }

  /**
   * Suma el IVA a las cuotas pendientes, según lo que falta por pagar de cada
   * una, para que el calendario siga cubriendo la deuda. El centavo que sobre
   * va en la última. Devuelve `false` si no hay cuotas pendientes.
   */
  private async addTaxToSchedules(
    tx: any,
    schedules: Array<{ id: number; amount: unknown; paid_amount: unknown }>,
    addedTax: number,
  ): Promise<boolean> {
    const cents = (n: unknown) => Math.round(Number(n ?? 0) * 100);
    const open = schedules
      .map((s) => ({ ...s, due: cents(s.amount) - cents(s.paid_amount) }))
      .filter((s) => s.due > 0);
    const totalDue = open.reduce((sum, s) => sum + s.due, 0);
    if (totalDue === 0) return false;
    let left = cents(addedTax);
    for (const [i, s] of open.entries()) {
      const share =
        i === open.length - 1
          ? left
          : Math.floor((cents(addedTax) * s.due) / totalDue);
      left -= share;
      await tx.purchase_order_payment_schedules.update({
        where: { id: s.id },
        data: { amount: (cents(s.amount) + share) / 100 },
      });
    }
    return true;
  }

  /**
   * Freno único: toda orden pasa por aprobar antes de recibir, así que ninguna
   * nueva entra a bodega sin decir si lleva IVA. Solo mira borradores: las ya
   * aprobadas se siguen recibiendo igual.
   */
  private async assertTaxConfirmed(db: any, id: number): Promise<void> {
    const pending = await this.findUnconfirmedTax(db, id);
    if (!pending) return;
    const { order, lines } = pending;
    throw new VendixHttpException(
      ErrorCodes.PO_TAX_UNCONFIRMED_001,
      'Falta decir si esta compra lleva IVA. Confírmalo en Compras para aprobarla.',
      {
        purchase_order_id: id,
        order_number: order.order_number,
        total_amount: Number(order.total_amount ?? 0),
        lines: lines.map((line) => ({
          line_id: line.id,
          name:
            [line.products?.name, line.product_variants?.name]
              .filter(Boolean)
              .join(' — ') || `Línea #${line.id}`,
          net_total: savedLineNetTotal(line),
        })),
      },
    );
  }

  /**
   * Guarda lo que la persona dijo del IVA de las líneas sin confirmar de un
   * borrador: `0` es «no lleva». El IVA se suma encima del costo guardado, que
   * no cambia; con `prices_include_tax` el costo ya lo traía, así que se extrae
   * y lo que no cambia es el total. Una línea ya respondida se deja igual.
   */
  async confirmLineTaxes(
    id: number,
    answers: Array<{
      line_id: number;
      tax_rate: number;
      prices_include_tax?: boolean;
    }>,
  ) {
    const rates = new Map(answers.map((a) => [a.line_id, a.tax_rate]));
    const withTaxInside = new Set(
      answers.filter((a) => a.prices_include_tax && a.tax_rate > 0).map((a) => a.line_id),
    );
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const store_id = RequestContextService.getStoreId();
    const organization_id = RequestContextService.getOrganizationId();
    if (!store_id || !organization_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const result = await this.prisma.$transaction(async (tx) => {
      await lockPurchaseOrderRow(tx as unknown as Prisma.TransactionClient, id);
      // `tx` no filtra por tienda: se exige aquí. Una bodega central no tiene
      // tienda y solo pertenece a la organización.
      const order = await tx.purchase_orders.findFirst({
        where: {
          id,
          organization_id,
          location: { OR: [{ store_id }, { store_id: null }] },
        },
        select: PurchaseOrdersService.TAX_CONFIRMATION_SELECT,
      });
      if (!order) {
        throw new VendixHttpException(
          ErrorCodes.PO_FIND_001,
          `La orden de compra ${id} no existe.`,
          { purchase_order_id: id },
        );
      }
      this.assertMutable(order, 'editar');

      const answered = order.purchase_order_items.filter(
        (line) => hasUnconfirmedTax(line) && rates.has(line.id),
      );
      const untaxedIds = answered.filter((l) => rates.get(l.id) === 0).map((l) => l.id);
      if (untaxedIds.length > 0) {
        await tx.purchase_order_items.updateMany({
          where: { id: { in: untaxedIds }, purchase_order_id: id, tax_rate: null },
          data: { tax_rate: 0 },
        });
      }
      let addedTax = 0;
      let extractedTax = 0;
      for (const line of answered) {
        const rate = rates.get(line.id)!;
        if (rate === 0) continue;
        const included = withTaxInside.has(line.id);
        const derived = this.resolveLineTaxes(
          {
            unit_price: Number(line.unit_price_net ?? line.unit_cost ?? 0),
            quantity: Number(line.quantity_ordered ?? 0),
            tax_rate: rate,
            tax_type: 'iva',
          },
          { prices_include_tax: included },
        );
        if (included) extractedTax += derived.tax_amount;
        else addedTax += derived.tax_amount;
        await tx.purchase_order_items.update({
          where: { id: line.id },
          data: {
            tax_rate: derived.legacy_tax_rate,
            tax_type: derived.legacy_tax_type,
            tax_amount: derived.tax_amount,
            prices_include_tax: included,
            ...(included && {
              unit_cost: derived.unit_price_net,
              unit_price_net: derived.unit_price_net,
            }),
            purchase_order_item_taxes: this.buildItemTaxRows(derived),
          },
        });
      }
      addedTax = round2(addedTax);
      extractedTax = round2(extractedTax);
      const total = round2(Number(order.total_amount ?? 0) + addedTax);
      const warnings: string[] = [];
      if (answered.length < rates.size) {
        warnings.push(
          'Parte del IVA ya estaba confirmado y se dejó como estaba: revisa el total de la orden.',
        );
      }
      if (addedTax > 0) {
        const raised = await this.addTaxToSchedules(
          tx,
          order.payment_schedules,
          addedTax,
        );
        if (raised) {
          warnings.push('Las cuotas pendientes subieron para incluir el IVA.');
        } else if (
          (await tx.purchase_order_payment_schedules.count({
            where: { purchase_order_id: id },
          })) > 0
        ) {
          warnings.push(
            'Las cuotas ya estaban pagadas: el IVA quedó como saldo pendiente, sin cuota.',
          );
        }
      }
      if (addedTax + extractedTax > 0) {
        await tx.purchase_orders.update({
          where: { id },
          data: {
            subtotal_amount: round2(Number(order.subtotal_amount ?? 0) - extractedTax),
            tax_amount: round2(
              Number(order.tax_amount ?? 0) + addedTax + extractedTax,
            ),
            total_amount: total,
          },
        });
        // Un borrador puede tener pagos: con otro total, «pagada» puede dejar de serlo.
        await tx.purchase_orders.update({
          where: { id },
          data: { payment_status: await this.recalculatePaymentStatus(id, tx) },
        });
      }
      return {
        lines: answered.map((l) => ({
          line_id: l.id,
          tax_rate: rates.get(l.id)!,
          prices_include_tax: withTaxInside.has(l.id),
        })),
        total_amount: total,
        warning: warnings.join(' ') || null,
      };
    }, PO_TX_OPTIONS);

    if (result.lines.length > 0) {
      try {
        await this.auditService.logCustom(
          RequestContextService.getUserId() ?? 0,
          'PO_TAX_CONFIRMED',
          'purchase_orders',
          { purchase_order_id: id, lines: result.lines },
          id,
        );
      } catch (error) {
        this.logger.error(
          `Failed to log audit for PO tax confirmation #${id}: ${error.message}`,
        );
      }
    }
    return {
      purchase_order_id: id,
      confirmed: result.lines.length,
      total_amount: result.total_amount,
      warning: result.warning,
    };
  }

  async approve(id: number) {
    // Antes de la solicitud de aprobación: el monto que se aprueba ya lleva su IVA.
    await this.assertTaxConfirmed(this.prisma, id);
    // Schema only carries `approved_by_user_id` (FK) — there is no
    // `approved_date` column. Audit timestamp is recorded via auditService.
    const approver_id = RequestContextService.getUserId() ?? null;
    // Flujos P1.3: a governed order waits for its request (409 while pending,
    // from any route: UI, API, AI or another flow). An approval is used once.
    const gateInput = await this.approvalGateInput(id);
    const gate = gateInput
      ? await enforceApproval(this.prisma, gateInput)
      : ({ status: 'free' } as const);
    // La lectura y la validación van en la misma transacción que la escritura:
    // fuera de ella dos aprobaciones concurrentes podrían pasar ambas el guard.
    const result = await this.prisma.$transaction(async (tx) => {
      // Una edición simultánea no puede meter una línea sin IVA tras el control.
      await lockPurchaseOrderRow(tx as unknown as Prisma.TransactionClient, id);
      const order = await this.loadOrderOrFail(tx, id);
      this.assertTransition(order, purchase_order_status_enum.approved);
      await this.assertTaxConfirmed(tx, id);
      await consumeApproval(tx, gate);
      const approved = await tx.purchase_orders.update({
        where: { id },
        data: {
          status: purchase_order_status_enum.approved,
          approved_by_user_id: approver_id,
        },
        include: {
          suppliers: true,
          location: true,
          purchase_order_items: {
            include: {
              products: true,
              product_variants: true,
            },
          },
        },
      });
      // Flujos P1.1: purchase_order.approved in the same transaction
      await recordTriggerEvent(tx, 'purchase_order.approved', {
        store_id: approved.location?.store_id ?? RequestContextService.getStoreId(),
        purchase_order_id: approved.id,
        order_number: approved.order_number,
        supplier_id: approved.supplier_id,
        total_amount: approved.total_amount,
      });
      return approved;
    }, PO_TX_OPTIONS);

    // Audit log
    try {
      const user_id = RequestContextService.getUserId();
      await this.auditService.logCustom(
        user_id ?? 0,
        'PO_APPROVED',
        'purchase_orders',
        { purchase_order_id: id },
        id,
      );
    } catch (error) {
      this.logger.error(
        `Failed to log audit for PO approve #${id}: ${error.message}`,
      );
    }

    return result;
  }

  /**
   * Con `options.tx` (deshacer una importación, u4-07) anula en la transacción
   * del llamador y no abre otra; ver {@link cancelInTx}. Sin `tx`, igual que hoy.
   */
  async cancel(
    id: number,
    reason?: string,
    options: { tx?: Prisma.TransactionClient } = {},
  ) {
    if (options.tx) return this.cancelInTx(options.tx, id, reason);
    // Schema has no `cancelled_date` column — cancellation timestamp is
    // captured by the audit log entry below.
    // El guard rechaza `partial` y `received` con PO_CANCEL_RECEIVED_001: esa
    // mercancía ya entró a bodega y sacarla es una devolución a proveedor, no
    // una cancelación. Antes se marcaba `cancelled` dejando el stock dentro.
    const result = await this.prisma.$transaction(async (tx) => {
      const order = await this.loadOrderOrFail(tx, id);
      this.assertTransition(order, purchase_order_status_enum.cancelled);
      // Flujos P1.3: a rejected approval request voids the order with its
      // reason, kept in the internal notes (there is no reason column).
      const note = reason?.trim()
        ? `Anulada: ${reason.trim().slice(0, 500)}`
        : null;
      const previousNotes = note
        ? (
            await tx.purchase_orders.findUnique({
              where: { id },
              select: { internal_notes: true },
            })
          )?.internal_notes
        : null;
      return tx.purchase_orders.update({
        where: { id },
        data: {
          status: purchase_order_status_enum.cancelled,
          ...(note && {
            internal_notes: previousNotes ? `${previousNotes}\n${note}` : note,
          }),
        },
        include: {
          suppliers: true,
          location: true,
          purchase_order_items: {
            include: {
              products: true,
              product_variants: true,
            },
          },
        },
      });
    }, PO_TX_OPTIONS);

    // Audit log
    try {
      const user_id = RequestContextService.getUserId();
      await this.auditService.logCustom(
        user_id ?? 0,
        'PO_CANCELLED',
        'purchase_orders',
        { purchase_order_id: id },
        id,
      );
    } catch (error) {
      this.logger.error(
        `Failed to log audit for PO cancel #${id}: ${error.message}`,
      );
    }

    return result;
  }

  /**
   * Anula en la transacción del llamador, cuyo cliente no trae alcance: la
   * tienda va explícita. La escritura es condicional al estado leído, así que
   * una aprobación simultánea nunca queda pisada.
   */
  private async cancelInTx(
    tx: Prisma.TransactionClient,
    id: number,
    reason?: string,
  ) {
    const { store_id, organization_id } = this.callerTxTenant();
    const where = { id, organization_id, location: { store_id } };
    const order = await tx.purchase_orders.findFirst({
      where,
      select: { id: true, status: true, order_number: true, internal_notes: true },
    });
    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.PO_FIND_001,
        `La orden de compra ${id} no existe.`,
        { purchase_order_id: id },
      );
    }
    this.assertTransition(order, purchase_order_status_enum.cancelled);
    const note = reason?.trim()
      ? `Anulada: ${reason.trim().slice(0, 500)}`
      : null;
    const changed = await tx.purchase_orders.updateMany({
      where: { ...where, status: order.status },
      data: {
        status: purchase_order_status_enum.cancelled,
        ...(note && {
          internal_notes: order.internal_notes
            ? `${order.internal_notes}\n${note}`
            : note,
        }),
      },
    });
    if (changed.count !== 1) {
      throw new VendixHttpException(
        ErrorCodes.PO_STATUS_001,
        `La orden ${order.order_number} cambió de estado mientras se anulaba.`,
        { current_status: order.status, target_status: 'cancelled' },
      );
    }
    await this.auditInTx(tx, 'PO_CANCELLED', id, {
      order_number: order.order_number,
    });
    return tx.purchase_orders.findFirst({
      where,
      include: {
        suppliers: true,
        location: true,
        purchase_order_items: {
          include: { products: true, product_variants: true },
        },
      },
    });
  }

  /**
   * Centralised margin↔price resolution used by `receive()` (and exposed for
   * future call-sites). It encapsulates the "cost anchor" rule used when the
   * confirmation modal does NOT pass any override:
   *
   *   - When an override is provided, that override wins.
   *   - Otherwise the existing base_price is preserved and the margin is
   *     recomputed from the new cost_price. This matches the operator's
   *     mental model: receiving a PO at a higher cost shouldn't silently
   *     change the listing price; the margin absorbs the difference.
   *
   * Returns the final `base_price` and `profit_margin` to persist. Both are
   * numbers (not Decimal) — Prisma will coerce back to Decimal at the column.
   *
   * `costPrice` must already be the *stock* unit cost (post UoM conversion
   * when applicable); margin math is always against the minimum stock unit.
   *
   * QUI-648 — ESCALAS. `costPrice` viene en unidad MÍNIMA de stock (lo escribe
   * `CostingService` como valor / quantity_on_hand) mientras que `base_price` /
   * `price_override` cubren `products.price_unit_quantity` de esas unidades. Un
   * cable con el stock en milímetros guarda $3 el milímetro y $5.000 el metro:
   * restarlos tal cual publicaba un margen del 166.566% y —peor— con un margen
   * pinneado derivaba `base_price = costo_del_milímetro × (1+m)`, o sea que
   * RECIBIR MERCANCÍA dejaba el cable a $3,60 el metro. Por eso el costo se sube
   * a la escala del precio con `resolvePricedUnits`, el mismo resolutor que usan
   * el editor de producto (`tier-margin.util`) y la analítica: las tres puntas
   * miden el margen contra el mismo costo de referencia.
   *
   * `packSize` va en `null` a propósito: una PRESENTACIÓN
   * (`price_tiers.kind = 'sale_unit'`) tiene su propio precio y su propio margen
   * en `product_price_tier_overrides`, y no se deriva desde acá.
   *
   * Con `priceUnitQuantity` ausente, nulo, 0, 1 o no numérico —el catálogo
   * histórico entero— `resolvePricedUnits` devuelve 1, el costo sale intacto
   * (×1 es exacto en IEEE-754) y la aritmética es byte a byte la de siempre.
   */
  static resolvePricingAfterReceipt(args: {
    costPrice: number;
    existingBasePrice: number;
    newBasePrice?: number;
    newProfitMargin?: number;
    /** `products.price_unit_quantity` del producto de la línea. */
    priceUnitQuantity?: number | null;
  }): { basePrice: number; profitMargin: number } {
    const { costPrice, existingBasePrice } = args;
    const { newBasePrice, newProfitMargin } = args;

    // Costo llevado a la escala en la que se publica el precio.
    const costInPriceScale =
      costPrice * resolvePricedUnits(null, args.priceUnitQuantity);

    if (newBasePrice !== undefined && newBasePrice !== null) {
      // Operator pinned the listing price → margin derived from new cost.
      const margin =
        costInPriceScale > 0
          ? Math.round(
              ((newBasePrice - costInPriceScale) / costInPriceScale) * 10000,
            ) / 100
          : 0;
      return {
        basePrice: newBasePrice,
        profitMargin: PurchaseOrdersService.clampProfitMargin(margin),
      };
    }

    if (newProfitMargin !== undefined && newProfitMargin !== null) {
      // Operator pinned the margin → listing price derived from new cost.
      const basePrice = costInPriceScale * (1 + newProfitMargin / 100);
      return {
        basePrice: Math.round(basePrice * 100) / 100,
        profitMargin: PurchaseOrdersService.clampProfitMargin(newProfitMargin),
      };
    }

    // Cost-anchor default: keep the existing base_price, recompute margin.
    const margin =
      costInPriceScale > 0
        ? Math.round(
            ((existingBasePrice - costInPriceScale) / costInPriceScale) * 10000,
          ) / 100
        : 0;
    return {
      basePrice: existingBasePrice,
      profitMargin: PurchaseOrdersService.clampProfitMargin(margin),
    };
  }

  /**
   * Techo y piso del margen publicable, por el ancho real de la columna.
   *
   * `products.profit_margin` y `product_variants.profit_margin` son
   * `Decimal(5,2)`: el rango representable es ±999.99. Un markup mayor —normal
   * cuando el costo por unidad mínima es de centavos frente a un precio de
   * presentación, y también en cualquier producto vendido a más de ~11× su
   * costo— desbordaba la columna con `numeric field overflow` (Postgres 22003)
   * y **revertía la transacción completa de `receive()`**: sin stock, sin capa
   * de costo, sin CxP, sin asiento, y el operador leyendo "Internal server
   * error" en cada reintento. La recepción física no se puede bloquear por el
   * ancho de una columna de presentación, así que el margen se satura y el
   * precio —que es el dato de negocio— se persiste intacto.
   *
   * El spec `purchase-orders.service.spec.ts` documenta el caso que motivó la
   * escala de QUI-648 con un margen de 142.757,14%; esto es la red por debajo,
   * para cuando la escala no alcance a normalizarlo.
   */
  private static clampProfitMargin(margin: number): number {
    const MAX_DECIMAL_5_2 = 999.99;
    if (!Number.isFinite(margin)) return 0;
    if (margin > MAX_DECIMAL_5_2) return MAX_DECIMAL_5_2;
    if (margin < -MAX_DECIMAL_5_2) return -MAX_DECIMAL_5_2;
    return margin;
  }

  /**
   * F2 — Persist the ingredient UoM config captured on the PO line onto the
   * product at receipt time, WITHOUT ever clobbering existing values with
   * null/empty. Idempotent: re-receiving the same line resolves to the same
   * values and produces a no-op update.
   *
   * Sources of the "config capturada":
   *   - purchase_uom_id / stock_uom_id: captured on the PO item at create
   *     (only ingredient orders carry them; retail lines have them null).
   *   - purchase_to_stock_factor: derived from the catalog when both UoMs share
   *     a dimension. For the cross-dimension "contenido por envase" case
   *     (count → mass/volume) the factor is NOT derivable and must already live
   *     on the product (inherited at create, F1) — it is left intact here.
   *   - stock_unit / purchase_unit labels: sourced from the UoM `code`.
   *
   * Only fields that are (a) resolvable AND (b) empty on the product OR differ
   * are written; a field is never overwritten with null/empty. New products
   * already inherit the full config at create (F1), so this is a no-op for them.
   */
  /**
   * Persiste la config de insumo (is_ingredient + UoM FKs + `purchase_to_stock_factor`)
   * al producto EXISTENTE referenciado por una línea de orden tipo `ingredient`
   * (flujo POP configure). purchase_order_items NO tiene columna de factor y el
   * caso cross-dimension (count→mass/volume) no es re-derivable del catálogo en
   * receive, por lo que el producto es el único portador del factor hasta la
   * recepción; resolveUoMConversion exige is_ingredient=true + factor para
   * multiplicar stock = qty × factor. Rellena cuando está vacío o difiere; nunca
   * sobreescribe con vacío. Gatea por industria (solo restaurant soporta insumos).
   */
  /**
   * Persiste la configuración de UNIDAD DE VENTA del producto desde la orden de
   * compra (QUI-648). Espeja `persistIngredientConfigToProduct`: el flujo de
   * compra ya sabía configurar un producto como insumo mientras se lo cargaba a
   * la orden; esto hace lo mismo para la presentación en la que se venderá.
   *
   * Escribe TRES filas coordinadas dentro de la transacción de la OC, o ninguna:
   *
   *   1. `price_tiers` — la presentación, por tienda y de nombre libre
   *      (`kind = 'sale_unit'`). Se reutiliza si ya existe con ese nombre.
   *   2. `product_price_tier_assignments` — habilita el par (producto,
   *      presentación). Es el allowlist que consulta la venta.
   *   3. `product_price_tier_overrides` — factor, precio y margen del producto
   *      para esa presentación.
   *
   * Escribir solo una o dos es el modo de fallo peligroso: prender
   * `has_multiple_price_tiers` sin el assignment guarda sin error y falla recién
   * AL VENDER con `PRICE_TIER_NOT_ALLOWED`, muy lejos de la causa.
   */
  private async persistSaleUnitConfigToProduct(
    productId: number,
    item: {
      sale_unit_name?: string;
      sale_unit_units_per_package?: number;
      sale_unit_price?: number;
      sale_unit_profit_margin?: number;
      sale_unit_is_default?: any;
    },
    tx: any,
    preload?: PersistPreload,
  ): Promise<void> {
    const name = item.sale_unit_name?.trim();
    if (!name) return;

    const product = preload?.products.has(productId)
      ? preload.products.get(productId)
      : await tx.products.findFirst({
          where: { id: productId },
          select: {
            id: true,
            store_id: true,
            cost_price: true,
            price_unit_quantity: true,
            is_ingredient: true,
            is_sellable: true,
          },
        });
    if (!product?.store_id) return;
    // Un insumo puro no se vende, así que no puede tener presentaciones de
    // venta. La rama de insumo del create fuerza `has_multiple_price_tiers=false`
    // por la misma razón; esta guarda evita reactivarlo por la puerta de atrás.
    if (product.is_ingredient && product.is_sellable === false) return;

    // Multi-tarifa ⊕ variantes: configurar una presentación desde la compra es
    // una tercera puerta a la misma regla. Lanza (no silencia) para que el
    // comprador sepa por qué su configuración no se aplicó — la OC entera se
    // revierte con la transacción y él decide si quita las variantes o la
    // presentación.
    await assertTiersAllowed(
      preload
        ? ({
            // Conteo ya leído para todo el lote: mismo contrato que
            // `countProductVariants`, sin una consulta por línea.
            product_variants: {
              count: async () => preload.variantCounts.get(productId) ?? 0,
            },
          } as any)
        : tx,
      productId,
      { action: 'purchase_order_sale_unit_config' },
    );

    // 1. La presentación. `(store_id, name)` es único, así que un nombre repetido
    //    reutiliza la tarifa en vez de fallar. `is_package_unit` se deriva del
    //    factor igual que en PriceTiersService, para no dejar el flag inconsistente.
    const unitsPerPackage = item.sale_unit_units_per_package ?? null;
    const tierKey = `${product.store_id}|${name}`;
    let tier = preload
      ? (preload.tiers.get(tierKey) ?? null)
      : await tx.price_tiers.findFirst({
          where: { store_id: product.store_id, name },
          select: { id: true, kind: true, units_per_package: true },
        });
    if (!tier) {
      tier = await tx.price_tiers.create({
        data: {
          store_id: product.store_id,
          name,
          kind: 'sale_unit',
          discount_percentage: 0,
          is_active: true,
          is_default: false,
          is_package_unit: (unitsPerPackage ?? 0) >= 2,
          units_per_package: unitsPerPackage,
          updated_at: new Date(),
        },
        select: { id: true, kind: true, units_per_package: true },
      });
      // Las líneas siguientes con la misma presentación la reutilizan.
      preload?.tiers.set(tierKey, tier);
    }

    // 2. Allowlist del par (producto, presentación). El default se aplica solo si
    //    la tarifa es una unidad de venta, y desmarcando el anterior ANTES de
    //    marcar el nuevo: el índice único parcial no tolera dos `true` a la vez.
    const wantsDefault =
      item.sale_unit_is_default === true ||
      item.sale_unit_is_default === 'true';
    const canBeDefault = wantsDefault && tier.kind === 'sale_unit';
    if (canBeDefault) {
      await tx.product_price_tier_assignments.updateMany({
        where: {
          product_id: productId,
          is_default: true,
          NOT: { price_tier_id: tier.id },
        },
        data: { is_default: false },
      });
    }
    await tx.product_price_tier_assignments.upsert({
      where: {
        product_id_price_tier_id: {
          product_id: productId,
          price_tier_id: tier.id,
        },
      },
      update: canBeDefault ? { is_default: true } : {},
      create: {
        product_id: productId,
        price_tier_id: tier.id,
        is_default: canBeDefault,
      },
    });

    // 3. Override del producto: factor + precio/margen con criterio cost-anchor.
    const packSize = resolvePackSize(tier.units_per_package, unitsPerPackage);
    const { override_price, override_profit_margin } =
      resolveTierPricingCostAnchor({
        unitCost: Number(product.cost_price ?? 0),
        packSize,
        priceUnitQuantity: product.price_unit_quantity,
        overridePrice: item.sale_unit_price,
        overrideMargin: item.sale_unit_profit_margin,
      });

    const existingOverride = await tx.product_price_tier_overrides.findFirst({
      where: {
        product_id: productId,
        variant_id: null,
        price_tier_id: tier.id,
      },
      select: { id: true },
    });
    const overrideData = {
      override_price,
      override_profit_margin,
      override_units_per_package: unitsPerPackage,
      updated_at: new Date(),
    };
    if (existingOverride) {
      await tx.product_price_tier_overrides.update({
        where: { id: existingOverride.id },
        data: overrideData,
      });
    } else {
      await tx.product_price_tier_overrides.create({
        data: {
          product_id: productId,
          variant_id: null,
          price_tier_id: tier.id,
          ...overrideData,
        },
      });
    }

    // El master switch: sin él `resolveWithTier` delega a la cascada legacy y la
    // presentación quedaría configurada pero inerte.
    await tx.products.update({
      where: { id: productId },
      data: { has_multiple_price_tiers: true },
    });
  }

  /**
   * S13d — deja en el producto (nuevo o existente) la configuración de
   * unidades que trae la línea del POP, validada con exactamente las reglas del
   * editor (`product-uom-config.util`, compartido con `ProductsService`):
   *
   *   - `sale_uoms` presente (incluso `[]` = pieza simple); una sola principal,
   *     sin duplicados, catálogo activo, misma dimensión y enteras sobre el stock.
   *   - `pricing_type` debe ser el que impone la principal (peso ⇔ masa).
   *   - `price_unit_quantity` = escala entera principal/stock.
   *   - Cambiar la unidad de stock de un producto con datos exige
   *     `stock_uom_conversion: 'convert'` y la convierte con
   *     `StockLevelManager.convertStockUom` en la misma transacción.
   *   - Con stock y compra declarados, el factor compra→stock sale del catálogo
   *     (o del contenido por envase manual) y es el que usa la recepción.
   *
   * Todo corre dentro de la transacción de la orden: si algo falla, no queda
   * nada a medias.
   */
  private async persistSaleUomConfigToProduct(
    productId: number,
    item: {
      sale_uoms?: Array<{ uom_id: number; is_principal?: boolean }> | null;
      pricing_type?: string;
      stock_uom_id?: number | null;
      purchase_uom_id?: number | null;
      purchase_to_stock_factor?: number | null;
      scale_code?: number | null;
      stock_uom_conversion?: string | null;
    },
    tx: any,
    lineUnitCostNet?: number,
  ): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return;
    const product = await tx.products.findFirst({
      where: { id: productId, store_id: storeId },
      select: {
        id: true,
        stock_uom_id: true,
        purchase_uom_id: true,
        pricing_type: true,
        cost_price: true,
      },
    });
    if (!product) return;

    const effectiveStockUomId =
      item.stock_uom_id !== undefined
        ? item.stock_uom_id
        : product.stock_uom_id;
    // `null` explícito borra la unidad de compra (pieza simple), igual que el
    // editor; solo `undefined` conserva la persistida.
    const effectivePurchaseUomId =
      item.purchase_uom_id !== undefined
        ? item.purchase_uom_id
        : product.purchase_uom_id;
    const uomFkTouched =
      item.stock_uom_id !== undefined || item.purchase_uom_id !== undefined;
    const requestedPricingType =
      item.pricing_type !== undefined
        ? normalizePricingType(item.pricing_type)
        : undefined;

    if (item.stock_uom_id !== undefined) {
      await assertStockUomEligible(tx, item.stock_uom_id);
    }
    const principalScale = await assertSaleUomsValid(
      tx,
      item.sale_uoms,
      effectiveStockUomId,
      requestedPricingType ?? product.pricing_type,
    );
    if (item.scale_code !== undefined) {
      await assertScaleCodeUnique(tx, item.scale_code, {
        excludeProductId: productId,
      });
    }

    const pendingUomConversion = await resolveStockUomChange(tx, {
      product_id: productId,
      existing_stock_uom_id: product.stock_uom_id,
      new_stock_uom_id: item.stock_uom_id,
      stock_uom_conversion: item.stock_uom_conversion,
    });
    const derivedFactor = uomFkTouched
      ? await derivePurchaseToStockFactor(
          tx,
          effectiveStockUomId,
          effectivePurchaseUomId,
          item.purchase_to_stock_factor,
        )
      : undefined;

    // `cost_price` (producto y variantes) vale por UNIDAD DE STOCK: si la
    // línea cambia esa unidad, el costo se lleva a la nueva en la misma
    // escritura. `convertStockUom` convierte existencias y capas, no esta
    // columna, y sin existencias ni siquiera corre.
    //   - De una unidad declarada a otra (kg → g): costo ÷ razón exacta.
    //   - De ninguna a una con factor de compra (el producto que la compra
    //     acaba de crear nació con el costo de la línea por unidad de compra):
    //     costo neto de la línea ÷ factor compra→stock.
    let stockUnitCost: number | undefined;
    let variantCostDivisor: number | undefined;
    const stockUomChanged =
      item.stock_uom_id != null &&
      product.stock_uom_id != null &&
      Number(item.stock_uom_id) !== Number(product.stock_uom_id);
    if (stockUomChanged) {
      const units = await tx.units_of_measure.findMany({
        where: {
          id: { in: [Number(product.stock_uom_id), Number(item.stock_uom_id)] },
        },
      });
      const from = units.find(
        (u: { id: number }) => u.id === Number(product.stock_uom_id),
      );
      const to = units.find(
        (u: { id: number }) => u.id === Number(item.stock_uom_id),
      );
      const ratio = from && to ? uomRatio(from, to) : null;
      if (ratio != null && ratio > 0 && ratio !== 1) {
        variantCostDivisor = ratio;
        if (product.cost_price != null) {
          stockUnitCost = roundUomMoney(Number(product.cost_price) / ratio);
        }
      }
    } else if (
      product.stock_uom_id == null &&
      item.stock_uom_id != null &&
      derivedFactor != null &&
      Number(derivedFactor) > 0 &&
      Number(derivedFactor) !== 1 &&
      lineUnitCostNet != null &&
      lineUnitCostNet > 0
    ) {
      stockUnitCost = roundUomMoney(lineUnitCostNet / Number(derivedFactor));
    }

    // La conversión va PRIMERO y en la misma transacción: si algo no divide
    // exacto, el producto no llega a cambiar de unidad.
    if (pendingUomConversion) {
      await this.stockLevelManager.convertStockUom({
        product_id: productId,
        from_uom_id: pendingUomConversion.from,
        to_uom_id: pendingUomConversion.to,
        user_id: RequestContextService.getUserId(),
        tx,
      });
    }

    const data: Record<string, unknown> = {
      ...(item.stock_uom_id !== undefined
        ? { stock_uom_id: item.stock_uom_id }
        : {}),
      ...(item.purchase_uom_id !== undefined
        ? { purchase_uom_id: item.purchase_uom_id }
        : {}),
      ...(requestedPricingType !== undefined
        ? { pricing_type: requestedPricingType }
        : {}),
      // Sin principal (pieza simple) el precio vuelve a ser por 1 unidad, como
      // el payload del editor (`price_unit_quantity: 1`): un producto que venía
      // por kg no puede quedar con la escala 1000.
      ...(principalScale !== null
        ? { price_unit_quantity: principalScale }
        : (item.sale_uoms ?? []).length === 0
          ? { price_unit_quantity: 1 }
          : {}),
      ...(item.scale_code !== undefined ? { scale_code: item.scale_code } : {}),
      ...(derivedFactor !== undefined
        ? { purchase_to_stock_factor: derivedFactor }
        : {}),
      ...(stockUnitCost !== undefined ? { cost_price: stockUnitCost } : {}),
    };
    if (Object.keys(data).length > 0) {
      await tx.products.update({
        where: { id: productId },
        data: { ...data, updated_at: new Date() },
      });
    }
    if (variantCostDivisor !== undefined) {
      await tx.product_variants.updateMany({
        where: { product_id: productId, cost_price: { not: null } },
        data: { cost_price: { divide: variantCostDivisor } },
      });
    }

    await syncProductSaleUoms(tx, productId, item.sale_uoms ?? []);
  }

  /**
   * Trae de una vez lo que `persistIngredientConfigToProduct` y
   * `persistSaleUnitConfigToProduct` leerían línea por línea: productos,
   * industrias de la tienda, unidades de medida, presentaciones de venta y
   * conteo de variantes. El número de consultas depende de cuántos TIPOS de
   * lectura hay, no de cuántas líneas trae la orden.
   */
  private async buildPersistPreload(
    tx: any,
    lines: Array<{ item: any; productId: number }>,
    orderType: string,
    lineCtx: LineResolveContext,
  ): Promise<PersistPreload> {
    const preload: PersistPreload = {
      products: new Map(),
      industries: new Map(),
      uoms: new Map(),
      tiers: new Map(),
      variantCounts: new Map(),
    };
    const ingredientLines = lines.filter(
      ({ item, productId }) =>
        orderType === 'ingredient' &&
        item.product_id &&
        productId &&
        (item.purchase_uom_id != null || item.stock_uom_id != null),
    );
    const saleLines = lines.filter(
      ({ item, productId }) =>
        orderType !== 'ingredient' &&
        productId &&
        typeof item.sale_unit_name === 'string' &&
        item.sale_unit_name.trim().length > 0,
    );
    const productIds = Array.from(
      new Set([...ingredientLines, ...saleLines].map((l) => l.productId)),
    );
    if (productIds.length === 0) return preload;
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return preload;

    const products = await tx.products.findMany({
      where: { id: { in: productIds }, store_id: storeId },
      select: PERSIST_PRODUCT_SELECT,
    });
    for (const product of products) preload.products.set(product.id, product);

    if (ingredientLines.length > 0) {
      const storeIds = Array.from(
        new Set(
          ingredientLines
            .map((l) => preload.products.get(l.productId)?.store_id)
            .filter((id): id is number => typeof id === 'number'),
        ),
      );
      if (storeIds.length > 0) {
        const stores = await tx.stores.findMany({
          where: { id: { in: storeIds } },
          select: { id: true, industries: true },
        });
        for (const store of stores) {
          preload.industries.set(store.id, store.industries);
        }
      }
      const uomIds = ingredientLines.flatMap(({ item }) =>
        [item.stock_uom_id, item.purchase_uom_id].filter(
          (id): id is number => id != null,
        ),
      );
      if (uomIds.length > 0) {
        const uoms = await lineCtx.loadUoms(tx, uomIds);
        for (const [id, uom] of uoms) preload.uoms.set(id, uom);
      }
    }

    if (saleLines.length > 0) {
      const saleProductIds = Array.from(
        new Set(saleLines.map((l) => l.productId)),
      );
      const variants = await tx.product_variants.findMany({
        where: { product_id: { in: saleProductIds } },
        select: { product_id: true },
      });
      for (const variant of variants) {
        preload.variantCounts.set(
          variant.product_id,
          (preload.variantCounts.get(variant.product_id) ?? 0) + 1,
        );
      }
      const tierStoreIds = Array.from(
        new Set(
          saleLines
            .map((l) => preload.products.get(l.productId)?.store_id)
            .filter((id): id is number => typeof id === 'number'),
        ),
      );
      const tierNames = Array.from(
        new Set(saleLines.map((l) => String(l.item.sale_unit_name).trim())),
      );
      if (tierStoreIds.length > 0) {
        const tiers = await tx.price_tiers.findMany({
          where: {
            store_id: { in: tierStoreIds },
            name: { in: tierNames },
          },
          select: {
            id: true,
            store_id: true,
            name: true,
            kind: true,
            units_per_package: true,
          },
        });
        for (const tier of tiers) {
          preload.tiers.set(`${tier.store_id}|${tier.name}`, tier);
        }
      }
    }
    return preload;
  }

  /**
   * QUI-978 — Guarda en un producto de venta (no insumo) la unidad de compra
   * que la línea declara, con su factor del catálogo. Solo cuando:
   *  - la línea trae unidad de compra Y de inventario,
   *  - la unidad de inventario de la línea es la que ya tiene el producto
   *    (cambiarla exige convertir existencias: eso es `sale_uoms`), y
   *  - la conversión resuelve (`resolvePurchaseUomFactor` → `ok`).
   * Es la misma regla que QUI-1017 aplica al producto encontrado por SKU. Sin
   * cambios no escribe.
   */
  private async persistRetailPurchaseUomToProduct(
    productId: number,
    item: {
      purchase_uom_id?: number | null;
      stock_uom_id?: number | null;
      purchase_to_stock_factor?: number | null;
    },
    tx: any,
    ctx: { loadUoms: (tx: any, ids: number[]) => Promise<Map<number, any>> },
  ): Promise<boolean> {
    if (item.purchase_uom_id == null || item.stock_uom_id == null) return false;
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return false;
    const product = await tx.products.findFirst({
      where: { id: productId, store_id: storeId },
      select: {
        id: true,
        is_ingredient: true,
        is_sellable: true,
        stock_uom_id: true,
        purchase_uom_id: true,
        purchase_to_stock_factor: true,
      },
    });
    if (!product) return false;
    if (product.is_ingredient && product.is_sellable === false) return false;
    if (
      product.stock_uom_id == null ||
      Number(product.stock_uom_id) !== Number(item.stock_uom_id)
    ) {
      return false;
    }
    const uomMap = await ctx.loadUoms(tx, [
      Number(item.stock_uom_id),
      Number(item.purchase_uom_id),
    ]);
    const resolution = resolvePurchaseUomFactor({
      stock_uom: uomMap.get(Number(item.stock_uom_id)) ?? null,
      purchase_uom: uomMap.get(Number(item.purchase_uom_id)) ?? null,
      purchase_to_stock_factor: item.purchase_to_stock_factor,
    });
    if (resolution.kind !== 'ok') return false;
    const data: Record<string, number> = {};
    if (Number(product.purchase_uom_id) !== Number(item.purchase_uom_id)) {
      data.purchase_uom_id = Number(item.purchase_uom_id);
    }
    if (Number(product.purchase_to_stock_factor) !== resolution.factor) {
      data.purchase_to_stock_factor = resolution.factor;
    }
    if (Object.keys(data).length === 0) return false;
    await tx.products.update({ where: { id: productId }, data });
    return true;
  }

  private async persistIngredientConfigToProduct(
    productId: number,
    item: {
      purchase_uom_id?: number | null;
      stock_uom_id?: number | null;
      purchase_to_stock_factor?: number | null;
    },
    tx: any,
    preload?: PersistPreload,
  ): Promise<void> {
    if (item.purchase_uom_id == null && item.stock_uom_id == null) return;
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return;

    const preloaded = preload?.products.has(productId)
      ? preload.products.get(productId)
      : undefined;
    const product =
      preloaded !== undefined
        ? Number(preloaded.store_id) === Number(storeId)
          ? preloaded
          : null
        : await tx.products.findFirst({
            where: { id: productId, store_id: storeId },
            select: {
              id: true,
              store_id: true,
              is_ingredient: true,
              available_for_ecommerce: true,
              is_featured: true,
              purchase_uom_id: true,
              stock_uom_id: true,
              purchase_to_stock_factor: true,
            },
          });
    if (!product) return;

    const industries = preload?.industries.has(product.store_id)
      ? preload.industries.get(product.store_id)
      : (
          await tx.stores.findUnique({
            where: { id: product.store_id },
            select: { industries: true },
          })
        )?.industries;
    if (!storeIndustriesSupportIngredients(industries)) return;

    // Deriva el factor: manual cross-dimension (count→mass/volume) o catálogo
    // same-dimension. Cross-dimension NO es derivable del factor_to_base.
    let factor: number | undefined;
    if (item.purchase_uom_id != null && item.stock_uom_id != null) {
      const hasPreloadedUoms =
        !!preload &&
        preload.uoms.has(item.stock_uom_id) &&
        preload.uoms.has(item.purchase_uom_id);
      const uoms = hasPreloadedUoms
        ? [
            preload!.uoms.get(item.stock_uom_id),
            preload!.uoms.get(item.purchase_uom_id),
          ]
        : await tx.units_of_measure.findMany({
            where: { id: { in: [item.stock_uom_id, item.purchase_uom_id] } },
          });
      const stockUom = uoms.find((u) => u.id === item.stock_uom_id);
      const purchaseUom = uoms.find((u) => u.id === item.purchase_uom_id);
      if (stockUom && purchaseUom) {
        const manual = item.purchase_to_stock_factor;
        const isCrossDimensionPackaging =
          purchaseUom.dimension === 'count' &&
          (stockUom.dimension === 'mass' || stockUom.dimension === 'volume');
        if (
          manual != null &&
          Number.isInteger(manual) &&
          manual >= 1 &&
          isCrossDimensionPackaging
        ) {
          factor = manual;
        } else if (stockUom.dimension === purchaseUom.dimension) {
          const derived = Math.round(
            Number(purchaseUom.factor_to_base) /
              Number(stockUom.factor_to_base),
          );
          if (Number.isFinite(derived) && derived >= 1) factor = derived;
        }
      }
    }

    const data: Record<string, any> = {};
    if (!product.is_ingredient) data.is_ingredient = true;
    // Regla del dueño: el producto resultante es insumo -> fuera de ecommerce.
    if (product.available_for_ecommerce === true) {
      data.available_for_ecommerce = false;
    }
    if (product.is_featured === true) data.is_featured = false;
    if (
      item.purchase_uom_id != null &&
      product.purchase_uom_id !== item.purchase_uom_id
    ) {
      data.purchase_uom_id = item.purchase_uom_id;
    }
    if (
      item.stock_uom_id != null &&
      product.stock_uom_id !== item.stock_uom_id
    ) {
      data.stock_uom_id = item.stock_uom_id;
    }
    if (factor != null && product.purchase_to_stock_factor !== factor) {
      data.purchase_to_stock_factor = factor;
    }
    if (Object.keys(data).length > 0) {
      await tx.products.update({ where: { id: productId }, data });
      // La precarga se leyó UNA vez para todo el lote: si otra línea trae el
      // mismo producto, tiene que comparar contra lo recién escrito y no contra
      // el valor viejo (gana la última línea, como cuando se leía por línea).
      if (preload?.products.has(productId)) {
        preload.products.set(productId, { ...product, ...data });
      }
    }
  }

  /**
   * QUI-1017 — Unidades de stock y compra de un producto ya leído (solo ids),
   * desde el catálogo cacheado del lote (`ctx.loadUoms`).
   */
  private async loadProductUomRelations(
    tx: any,
    ctx: { loadUoms: (tx: any, ids: number[]) => Promise<Map<number, any>> },
    product: { stock_uom_id?: number | null; purchase_uom_id?: number | null },
  ): Promise<{
    stock_uom: PurchaseUomLite | null;
    purchase_uom: PurchaseUomLite | null;
  }> {
    const ids = [product.stock_uom_id, product.purchase_uom_id].filter(
      (v): v is number => v != null,
    );
    if (ids.length === 0) return { stock_uom: null, purchase_uom: null };
    const uomMap = await ctx.loadUoms(tx, ids);
    return {
      stock_uom:
        product.stock_uom_id != null
          ? (uomMap.get(product.stock_uom_id) ?? null)
          : null,
      purchase_uom:
        product.purchase_uom_id != null
          ? (uomMap.get(product.purchase_uom_id) ?? null)
          : null,
    };
  }

  /**
   * QUI-1017 — Por qué NO se puede recibir cada línea (alineado por índice,
   * `null` = recibible). Evalúa la configuración EFECTIVA al recibir: las
   * unidades capturadas en la línea (insumos) ganan sobre las del producto,
   * igual que `syncIngredientConfigOnReceipt`, que las sella antes de
   * convertir. Lo usan el guard de `receive()` y el detalle de la OC (tienda y
   * organización), para que la UI bloquee exactamente lo que el backend
   * rechaza.
   *
   * `uomReader` lee el catálogo global de unidades: el `tx` de la recepción o
   * el cliente de tienda (su `units_of_measure` no tiene scope).
   */
  async receiptUomBlockMessages(
    uomReader: { units_of_measure: { findMany: (args: any) => Promise<any[]> } },
    lines: ReadonlyArray<ReceiptUomLine | null | undefined>,
  ): Promise<Array<string | null>> {
    const capturedIds = Array.from(
      new Set(
        lines
          .flatMap((l) => [l?.purchase_uom_id, l?.stock_uom_id])
          .filter((v): v is number => v != null)
          .map(Number),
      ),
    );
    const capturedById = new Map<number, PurchaseUomLite>();
    if (capturedIds.length > 0) {
      const rows: Array<PurchaseUomLite & { id: number }> =
        await uomReader.units_of_measure.findMany({
          where: { id: { in: capturedIds } },
          select: { id: true, code: true, dimension: true, factor_to_base: true },
        });
      for (const row of rows) capturedById.set(Number(row.id), row);
    }

    return lines.map((line) => {
      const product = line?.products;
      if (!line || !product) return null;
      const resolution = resolvePurchaseUomFactor({
        name: product.name,
        purchase_to_stock_factor: product.purchase_to_stock_factor,
        stock_uom:
          (line.stock_uom_id != null
            ? capturedById.get(Number(line.stock_uom_id))
            : undefined) ?? product.stock_uom ?? null,
        purchase_uom:
          (line.purchase_uom_id != null
            ? capturedById.get(Number(line.purchase_uom_id))
            : undefined) ?? product.purchase_uom ?? null,
      });
      return resolution.kind === 'blocked' ? resolution.message : null;
    });
  }

  /**
   * Detalle de la OC: cada línea lleva `receipt_uom_block` (mensaje o `null`).
   * Solo líneas con pendiente por recibir pueden bloquear.
   */
  async withReceiptUomBlocks<T extends ReceiptUomLine & {
    quantity_ordered?: number | null;
    quantity_received?: number | null;
  }>(items: T[]): Promise<Array<T & { receipt_uom_block: string | null }>> {
    const pending = items.map((item) =>
      Number(item.quantity_ordered ?? 0) - Number(item.quantity_received ?? 0) >
      0
        ? item
        : null,
    );
    const messages = await this.receiptUomBlockMessages(this.prisma, pending);
    return items.map((item, index) => ({
      ...item,
      receipt_uom_block: messages[index],
    }));
  }

  /**
   * QUI-1017 — Bloquea la recepción si alguna línea tiene stock en masa/volumen
   * sin unidad de compra o sin factor de conversión resoluble.
   */
  private async assertReceiptUomResolvable(
    tx: any,
    lines: ReadonlyArray<ReceiptUomLine>,
  ): Promise<void> {
    const messages = new Set(
      (await this.receiptUomBlockMessages(tx, lines)).filter(
        (m): m is string => m != null,
      ),
    );
    if (messages.size > 0) {
      throw new BadRequestException(
        `No se puede recibir la mercancía. ${Array.from(messages).join(' ')}`,
      );
    }
  }

  private async syncIngredientConfigOnReceipt(
    productId: number,
    orderItem:
      | { purchase_uom_id?: number | null; stock_uom_id?: number | null }
      | undefined
      | null,
    tx: any,
  ): Promise<void> {
    const capturedPurchaseUomId = orderItem?.purchase_uom_id ?? null;
    const capturedStockUomId = orderItem?.stock_uom_id ?? null;

    // Nothing captured on the line → not an ingredient line, no-op.
    if (capturedPurchaseUomId == null && capturedStockUomId == null) {
      return;
    }

    const product = await tx.products.findFirst({
      where: { id: productId },
      select: {
        id: true,
        purchase_uom_id: true,
        stock_uom_id: true,
        purchase_to_stock_factor: true,
        stock_unit: true,
        purchase_unit: true,
      },
    });
    if (!product) return;

    // When both FKs are present, resolve the catalog rows to derive the factor
    // (same-dimension only) and the human-readable unit labels.
    let derivedFactor: number | undefined;
    let stockUnitLabel: string | undefined;
    let purchaseUnitLabel: string | undefined;
    if (capturedPurchaseUomId != null && capturedStockUomId != null) {
      const uoms = await tx.units_of_measure.findMany({
        where: { id: { in: [capturedStockUomId, capturedPurchaseUomId] } },
      });
      const stockUom = uoms.find((u) => u.id === capturedStockUomId);
      const purchaseUom = uoms.find((u) => u.id === capturedPurchaseUomId);
      if (stockUom && purchaseUom) {
        stockUnitLabel = stockUom.code;
        purchaseUnitLabel = purchaseUom.code;
        // Same-dimension → derivable from factor_to_base. Cross-dimension
        // (count → mass/volume) → NOT derivable; keep the product's existing
        // manual factor (F1) untouched.
        if (stockUom.dimension === purchaseUom.dimension) {
          const factor = Math.round(
            Number(purchaseUom.factor_to_base) /
              Number(stockUom.factor_to_base),
          );
          if (Number.isFinite(factor) && factor >= 1) {
            derivedFactor = factor;
          }
        }
      }
    }

    // Fill/patch only when the captured value is present AND the product is
    // empty or differs. Never write null/empty.
    const data: Record<string, any> = {};
    if (
      capturedPurchaseUomId != null &&
      product.purchase_uom_id !== capturedPurchaseUomId
    ) {
      data.purchase_uom_id = capturedPurchaseUomId;
    }
    if (
      capturedStockUomId != null &&
      product.stock_uom_id !== capturedStockUomId
    ) {
      data.stock_uom_id = capturedStockUomId;
    }
    if (
      derivedFactor != null &&
      product.purchase_to_stock_factor !== derivedFactor
    ) {
      data.purchase_to_stock_factor = derivedFactor;
    }
    if (stockUnitLabel && (product.stock_unit ?? '') !== stockUnitLabel) {
      data.stock_unit = stockUnitLabel;
    }
    if (
      purchaseUnitLabel &&
      (product.purchase_unit ?? '') !== purchaseUnitLabel
    ) {
      data.purchase_unit = purchaseUnitLabel;
    }

    if (Object.keys(data).length > 0) {
      await tx.products.update({
        where: { id: productId },
        data,
      });
    }
  }

  /**
   * Lo que se le debe al proveedor por la orden ya recibida completa. Es el
   * total de la orden, que es contra lo que se paga; `computed` (líneas +
   * impuestos + flete) solo difiere en centavos por el redondeo del costo
   * unitario. Si la diferencia es mayor (órdenes viejas con el total guardado
   * sin impuesto) no es redondeo y se conserva lo calculado.
   */
  private static resolveOrderPayableTotal(
    computed: number,
    order: {
      total_amount?: unknown;
      purchase_order_items: Array<{ quantity_ordered: number }>;
    },
  ): number {
    const orderTotal = Number(order.total_amount ?? 0);
    // `unit_cost` guarda 4 decimales: medio diezmilésimo por unidad, más los
    // centavos de sellar el impuesto recepción por recepción.
    const tolerance =
      1 +
      order.purchase_order_items.reduce(
        (sum, i) => sum + i.quantity_ordered * 0.00005,
        0,
      );
    const payable =
      orderTotal > 0 && Math.abs(orderTotal - computed) <= tolerance
        ? orderTotal
        : computed;
    return Math.round(payable * 100) / 100;
  }

  async receive(id: number, dto: ReceivePurchaseOrderDto) {
    const result = await this.prisma.$transaction(
      async (tx) => {
        const overlapped_reception = await lockPurchaseOrderReceipt(
          tx as unknown as Prisma.TransactionClient,
          id,
        );
        // Create reception record
        const user_id = RequestContextService.getUserId();

        // La orden se resuelve ANTES que las líneas: al revés, recibir contra una
        // orden inexistente respondía "La línea N no pertenece a esta orden de
        // compra", que describe un problema que no es el que ocurrió.
        const orderHeader = await this.loadOrderOrFail(tx, id);
        // Solo `approved` y `partial` admiten mercancía. Recibir sobre un borrador
        // saltaría la aprobación, y sobre `cancelled` o `received` ingresaría
        // stock que ningún compromiso vigente respalda. El destino se afina más
        // abajo (partial vs received) según lo que quede pendiente; aquí basta
        // con validar que el estado actual admita recibir algo.
        this.assertTransition(orderHeader, purchase_order_status_enum.partial);

        // Guard: every incoming line must belong to THIS purchase order and must
        // not exceed its pending quantity (ordered − already received). Without
        // this, receive() blindly increments quantity_received, so an over-receipt
        // (e.g. 99 against 1 ordered) is accepted and inflates stock, and a line
        // id from another order could be received against this one. A throw here
        // rolls back the whole transaction (no partial reception is persisted).
        const poLines = await tx.purchase_order_items.findMany({
          where: { purchase_order_id: id },
          select: {
            id: true,
            quantity_ordered: true,
            quantity_received: true,
            // QUI-486: necesarios para el guard de línea base con variantes.
            // Se piden en esta misma consulta para no añadir un round-trip.
            product_id: true,
            product_variant_id: true,
            // QUI-1017: unidades de la línea y del producto para el guard de
            // conversión compra → stock (misma consulta, sin round-trip).
            purchase_uom_id: true,
            stock_uom_id: true,
            products: {
              select: {
                name: true,
                purchase_to_stock_factor: true,
                ...PURCHASE_UOM_RELATIONS_SELECT,
              },
            },
          },
        });
        const poLineById = new Map<
          number,
          {
            id: number;
            quantity_ordered: number;
            quantity_received: number;
            product_id: number | null;
            product_variant_id: number | null;
            purchase_uom_id?: number | null;
            stock_uom_id?: number | null;
            products?: {
              name?: string | null;
              purchase_to_stock_factor?: unknown;
              stock_uom?: PurchaseUomLite | null;
              purchase_uom?: PurchaseUomLite | null;
            } | null;
          }
        >(poLines.map((l) => [l.id, l]));
        // El pendiente se descuenta A MEDIDA que se recorre el payload: el mapa se
        // construye una sola vez, así que dos entradas con el MISMO `id` medían
        // ambas contra el pendiente original y burlaban el tope
        // (`[{id:5,qty:10},{id:5,qty:10}]` sobre 10 pendientes recibía 20). El
        // bucle de escritura de más abajo sí usa `{ increment }` por ítem, o sea
        // que la sobre-recepción se persistía completa.
        const claimedByLine = new Map<number, number>();
        for (const item of dto.items) {
          if (item.quantity_received <= 0) continue;
          const poLine = poLineById.get(item.id);
          if (!poLine) {
            throw new BadRequestException(
              `La línea ${item.id} no pertenece a esta orden de compra`,
            );
          }
          const alreadyClaimed = claimedByLine.get(item.id) ?? 0;
          const pending =
            poLine.quantity_ordered - poLine.quantity_received - alreadyClaimed;
          if (item.quantity_received > pending) {
            throw new BadRequestException(
              `No se puede recibir ${item.quantity_received} unidad(es) de la línea ${item.id}: solo quedan ${Math.max(0, pending)} pendiente(s) de ${poLine.quantity_ordered} pedida(s)`,
            );
          }
          claimedByLine.set(item.id, alreadyClaimed + item.quantity_received);
        }

        // QUI-486 — red de seguridad para las OCs legacy que ya se crearon con
        // línea base antes de que `create()` tuviera el guard. Se valida ANTES
        // de crear la recepción para que el throw revierta la transacción sin
        // dejar recepciones parciales, igual que el guard de sobre-recepción.
        await this.assertNoBaseLineOnVariantProduct(
          tx,
          dto.items
            .filter((item) => item.quantity_received > 0)
            .map((item) => poLineById.get(item.id))
            .filter((line): line is NonNullable<typeof line> => !!line),
          { stage: 'receive', orderId: id },
        );

        // QUI-1017 — un producto con stock en masa/volumen sin unidad de compra
        // (o sin factor resoluble) se recibía 1:1: 10 kg entraban como 10 g y
        // el costo del kilo quedaba como costo del gramo. Se rechaza ANTES de
        // crear la recepción, nombrando cada producto a corregir.
        await this.assertReceiptUomResolvable(
          tx,
          dto.items
            .filter((item) => item.quantity_received > 0)
            .map((item) => poLineById.get(item.id))
            .filter((line): line is NonNullable<typeof line> => !!line),
        );

        const reception = await tx.purchase_order_receptions.create({
          data: {
            purchase_order_id: id,
            received_by_user_id: user_id,
            notes: dto.notes,
          },
        });

        // Process each item
        for (const item of dto.items) {
          if (item.quantity_received <= 0) continue;

          // Create reception item record (QUI-855: per-line motive).
          await tx.purchase_order_reception_items.create({
            data: {
              reception_id: reception.id,
              purchase_order_item_id: item.id,
              quantity_received: item.quantity_received,
              note: item.note ?? null,
            },
          });

          // Increment quantity_received on purchase_order_items
          await tx.purchase_order_items.update({
            where: { id: item.id },
            data: {
              quantity_received: { increment: item.quantity_received },
            },
          });
        }

        // Fetch the updated order to check status and process movements
        const purchaseOrder = await tx.purchase_orders.findUnique({
          where: { id },
          include: {
            // QUI-855 — per-tax rows drive the add_to_cost split below. Absent
            // rows ⇒ legacy single-tax path (byte-identical numbers).
            purchase_order_items: {
              include: { purchase_order_item_taxes: true },
            },
            location: true,
          },
        });

        if (!purchaseOrder) {
          throw new NotFoundException('Purchase order not found');
        }

        // Resolve costing method via the org/store precedence resolver.
        const organizationId = RequestContextService.getOrganizationId();
        const storeId =
          purchaseOrder.location?.store_id ??
          RequestContextService.getStoreId();
        const costingMethod =
          await this.costingMethodResolver.resolveCostingMethod(
            organizationId!,
            storeId ?? undefined,
          );

        // F1 IVA lifecycle: resolve the commerce's VAT responsibility ONCE for
        // this receipt. O-48 (responsible) excludes IVA from inventory cost;
        // O-49 (non-responsible) capitalizes it.
        //
        // B.1 — indeterminado ⇒ NO responsable (fail-closed). Antes el comentario
        // decía «Indeterminate ⇒ responsible» y era cierto: el wrapper fallaba
        // abierto. Ya no.
        const vatOutcome = await this.resolveVatResponsibility(
          organizationId ?? undefined,
          storeId ?? undefined,
        );
        const vatResponsible = vatOutcome.responsible;

        // C.2 — flete capitalizado al costo. `allocated_shipping_amount` se selló
        // por línea al crear/editar la orden (ver `resolveFreightAllocation`), así
        // que la recepción NO vuelve a repartir: reparte quien conoce el lote
        // completo, y recibir parcialmente no debe cambiar el reparto pactado.
        // Solo se capitaliza cuando la cabecera dice `prorate`; con `expense` la
        // columna vale 0 y el flete no toca el costo del inventario.
        const freightProrated =
          (purchaseOrder as { shipping_cost_allocation?: string | null })
            .shipping_cost_allocation === 'prorate';

        // D2: accumulate the purchase-unit subtotal received in THIS specific
        // reception batch (quantity_received_now × unit_cost, in purchase-order
        // currency, matching the same basis used for `subtotal` at PO creation
        // — see the `subtotal = sum(quantity * unit_price)` calc above in
        // create()). Used below to prorate the accounting entry amount.
        let receivedBatchSubtotal = 0;
        // QUI-855 — impuesto capitalizado sellado por ESTE lote (delta de
        // capitalized_tax_amount), sin reescalar por received/ordered.
        let receivedBatchCapitalized = 0;

        // Create inventory movements, update stock, and calculate cost for received items
        for (const item of dto.items) {
          if (item.quantity_received <= 0) continue;

          const orderItem = purchaseOrder.purchase_order_items.find(
            (i) => i.id === item.id,
          );
          const productId = orderItem?.product_id;
          const productVariantId = orderItem?.product_variant_id;

          if (productId) {
            // F1: `unit_cost` now persists the NET price (see create/resolveLineTaxes).
            const netUnitCost = Number(orderItem?.unit_cost || 0);
            // AP proration basis stays on the NET subtotal (matches orderSubtotal
            // below, which reads unit_cost), so the accounting ratio is unchanged.
            receivedBatchSubtotal += item.quantity_received * netUnitCost;

            // ===== F1 IVA lifecycle: cost treatment by fiscal responsibility =====
            // Per-unit IVA sealed on the line at create (tax_amount / qty_ordered),
            // with a recompute fallback for legacy lines that predate F1.
            // QUI-855: when per-tax rows exist, the `add_to_cost` rows
            // (IBUA/ICUI style) split out of the deductible family and capitalize
            // into cost REGARDLESS of responsibility. No rows ⇒ legacy path,
            // byte-identical to before (all tax in the deductible family).
            const qtyOrdered = orderItem?.quantity_ordered ?? 0;
            const lineTaxAmount =
              orderItem?.tax_amount != null
                ? Number(orderItem.tax_amount)
                : null;
            const ivaPerUnit =
              lineTaxAmount != null && qtyOrdered > 0
                ? lineTaxAmount / qtyOrdered
                : netUnitCost * (Number(orderItem?.tax_rate ?? 0) / 100);
            const taxRows =
              (
                orderItem as unknown as
                  | {
                      purchase_order_item_taxes?: Array<{
                        tax_amount: unknown;
                        add_to_cost: boolean | null;
                      }>;
                    }
                  | undefined
              )?.purchase_order_item_taxes ?? [];
            let capitalizedPerUnit = 0;
            let totalPerUnit = ivaPerUnit;
            if (taxRows.length > 0 && qtyOrdered > 0) {
              const capTotal = taxRows
                .filter((r) => r.add_to_cost)
                .reduce((sum, r) => sum + Number(r.tax_amount ?? 0), 0);
              const allTotal = taxRows.reduce(
                (sum, r) => sum + Number(r.tax_amount ?? 0),
                0,
              );
              capitalizedPerUnit = capTotal / qtyOrdered;
              totalPerUnit = allTotal / qtyOrdered;
            } else if (
              qtyOrdered > 0 &&
              (orderItem?.tax_type ?? tax_type_enum.iva) !== tax_type_enum.iva
            ) {
              // QUI-855 — línea legacy SIN filas hijas con tributo distinto de
              // IVA (INC): nunca es descontable, todo su impuesto se capitaliza.
              capitalizedPerUnit = totalPerUnit;
            }
            const deductiblePerUnit = totalPerUnit - capitalizedPerUnit;

            // C.2 — porción del flete que aterrizó en ESTA línea, llevada a
            // unidad de compra. Se divide por `quantity_ordered` (no por lo
            // recibido en este lote) porque el reparto se pactó sobre la orden
            // completa: si se dividiera por lo recibido, una recepción parcial
            // cargaría a esas unidades todo el flete de la línea.
            const freightPerUnit =
              freightProrated && qtyOrdered > 0
                ? Number(
                    (orderItem as { allocated_shipping_amount?: unknown })
                      ?.allocated_shipping_amount ?? 0,
                  ) / qtyOrdered
                : 0;

            // O-48 responsible → cost EXCLUDES IVA (net). O-49 non-responsible →
            // CAPITALIZE IVA into cost. Capitalization is on the PURCHASE unit,
            // BEFORE resolveUoMConversion (so the per-stock-unit cost the FIFO
            // engine sees already carries the capitalized IVA when applicable).
            //
            // C.2 — el flete entra AQUÍ, en unidad de COMPRA, por la misma razón:
            // sumarlo después de `resolveUoMConversion` lo desviaría exactamente
            // por `purchase_to_stock_factor`. En una compra por cajas de 12 el
            // error es de un orden de magnitud y queda sellado en la capa FIFO,
            // irreversible sin un ajuste manual.
            const costUnit =
              (vatResponsible
                ? netUnitCost + capitalizedPerUnit
                : netUnitCost + totalPerUnit) + freightPerUnit;

            // Seal the VAT attributable to the units received in THIS batch,
            // proportional to quantity_received (purchase units), accumulating
            // across partial receptions. O-48 → deductible (descontable);
            // O-49 → capitalized into inventory cost. QUI-855: the add_to_cost
            // portion ALWAYS seals as capitalized, even for a responsible buyer.
            const sealedCapNow = capitalizedPerUnit * item.quantity_received;
            const sealedDedNow = vatResponsible
              ? deductiblePerUnit * item.quantity_received
              : (totalPerUnit - capitalizedPerUnit) * item.quantity_received;
            const prevDed = Number(orderItem?.deductible_tax_amount ?? 0);
            const prevCap = Number(orderItem?.capitalized_tax_amount ?? 0);
            const newDed =
              Math.round(
                (prevDed + (vatResponsible ? sealedDedNow : 0)) * 100,
              ) / 100;
            const newCap =
              Math.round(
                (prevCap + sealedCapNow + (vatResponsible ? 0 : sealedDedNow)) *
                  100,
              ) / 100;
            receivedBatchCapitalized += newCap - prevCap;
            await tx.purchase_order_items.update({
              where: { id: item.id },
              data: {
                deductible_tax_amount: newDed,
                capitalized_tax_amount: newCap,
              },
            });

            // F2 — sellar la config de UoM del producto ANTES de convertir.
            //
            // `resolveUoMConversion` lee `purchase_to_stock_factor` del PRODUCTO,
            // no de la línea. Cuando esta función corría después, la primera
            // recepción convertía con el factor viejo (1 si el producto aún no lo
            // tenía) y la segunda ya con el factor real: 10 L de aceite en dos
            // recepciones parciales entraban como 5 ml + 5.000 ml, con dos capas
            // FIFO a costos que difieren en tres órdenes de magnitud. Y el hueco
            // era alcanzable porque `persistIngredientConfigToProduct` tiene reja
            // de industria (`storeIndustriesSupportIngredients`) que esta función
            // no tiene: una tienda no-restaurante con `order_type='ingredient'`
            // no recibía config al crear y sí al recibir.
            //
            // Es idempotente y nunca sobrescribe con null/vacío, así que adelantarla
            // no cambia nada en el caso donde el producto ya traía su config.
            await this.syncIngredientConfigOnReceipt(productId, orderItem, tx);

            // ===== UoM conversion (purchase unit → minimum stock unit) =====
            // The frontend sends `item.quantity_received` in the purchase unit
            // (e.g. 10 bottles). The stock tables store everything in the
            // minimum stock unit (e.g. ml). resolveUoMConversion is the ONLY
            // place that multiplies by `purchase_to_stock_factor`, so the cost
            // engine and the stock increment see the same numbers and the
            // `stock_unit_cost` we record per movement is internally
            // consistent with `quantity_on_hand`.
            const {
              stockQuantity: stockQtyReceived,
              stockUnitCost: receiptUnitCost,
              purchaseFactor,
            } = await this.resolveUoMConversion(
              productId,
              item.quantity_received,
              costUnit,
              tx,
            );

            if (purchaseFactor > 1) {
              this.logger.log(
                `[UoM] PO #${id} item #${item.id}: ${item.quantity_received} × ${purchaseFactor} = ${stockQtyReceived} stock units @ ${receiptUnitCost}/unit`,
              );
            }

            // Cost FIRST: weighted-average needs pre-receipt stock reads.
            let costResult: CostCalculationResult | null = null;
            try {
              costResult = await this.costingService.calculateCostOnReceipt(
                {
                  product_id: productId,
                  variant_id: productVariantId || undefined,
                  location_id: purchaseOrder.location_id!,
                  quantity_received: stockQtyReceived,
                  unit_cost: receiptUnitCost,
                  costing_method: costingMethod,
                  purchase_order_id: id,
                  batch_number: orderItem?.batch_number || undefined,
                  manufacturing_date:
                    orderItem?.manufacturing_date || undefined,
                  expiration_date: orderItem?.expiration_date || undefined,
                },
                tx,
              );
            } catch (error) {
              this.logger.error(
                `Failed to calculate cost for PO item #${item.id}: ${error.message}`,
                error.stack,
              );
              // Do not block receipt — fall back to the receipt unit cost below.
            }

            // Then update stock levels using StockLevelManager.
            await this.stockLevelManager.updateStock(
              {
                product_id: productId,
                variant_id: productVariantId || undefined,
                location_id: purchaseOrder.location_id!,
                quantity_change: stockQtyReceived,
                movement_type: 'stock_in',
                reason: 'Purchase order receipt',
                create_movement: true,
                source_module: 'pop_purchase',
                unit_cost: costResult?.new_cost_per_unit ?? receiptUnitCost,
                movement_unit_cost: receiptUnitCost,
              },
              tx,
            );

            // ===== QUI-431: serial pool population (same tx) =====
            // For serialized products, every received unit must exist as a real
            // `in_stock` pool row at this location. We populate exactly
            // `stockQtyReceived` rows (the minimum-stock-unit count that
            // updateStock added to quantity_on_hand) using the provided serials,
            // auto-generating unique placeholders for any shortfall so the pool
            // stays in strict parity with stock-on-hand. No-op for products that
            // do not require serial numbers.
            if (await this.serialEnforcement.isSerialized(productId, tx)) {
              // Resolve the optional inventory_batches.id from the PO line's
              // batch_number (batch_id on serials is nullable; we only link
              // when an existing batch row matches product + batch_number).
              let serialBatchId: number | undefined;
              if (orderItem?.batch_number) {
                const batch = await tx.inventory_batches.findFirst({
                  where: {
                    product_id: productId,
                    batch_number: orderItem.batch_number,
                  },
                  select: { id: true },
                });
                serialBatchId = batch?.id;
              }

              await this.serialNumbersService.populatePoolOnReceipt(
                productId,
                productVariantId || undefined,
                purchaseOrder.location_id!,
                serialBatchId,
                item.serial_numbers,
                receiptUnitCost,
                stockQtyReceived,
                tx,
              );

              // Validate parity at item close (count in_stock serials vs on-hand).
              await this.serialEnforcement.assertParityForLocation(
                productId,
                productVariantId || undefined,
                purchaseOrder.location_id!,
                tx,
              );
            }

            // ===== QUI-425 (D2): apply optional pricing overrides =====
            // When the confirmation modal sends new_base_price or
            // new_profit_margin, persist them to the product (and variant when
            // applicable). When neither override is provided we still re-anchor
            // the existing base_price against the *new* cost_price so the
            // stored margin reflects reality — this is the cost-anchor rule
            // and matches what the modal displays in `resulting_margin`.
            // QUI-648 — escala de publicación del precio del producto. Se lee UNA
            // vez y alimenta los cuatro call-sites de
            // `resolvePricingAfterReceipt` (producto/variante × con/sin override):
            // el costo que entra ahí está en unidad MÍNIMA de stock y
            // `base_price`/`price_override` cubren `price_unit_quantity` de esas
            // unidades. Sin esto, recibir un cable vendido por metro reescribía su
            // precio con el costo del milímetro. La variante hereda la escala del
            // producto: `price_unit_quantity` no existe en `product_variants`.
            const pricingScaleProduct = await tx.products.findUnique({
              where: { id: productId },
              select: { price_unit_quantity: true },
            });
            const priceUnitQuantity =
              pricingScaleProduct?.price_unit_quantity ?? null;

            if (
              item.new_base_price !== undefined ||
              item.new_profit_margin !== undefined
            ) {
              const dtoItem = item;
              // QUI-425: recompute margin against the SCOPED cost (the value
              // persisted to cost_price), not the receiving-location-only cost,
              // so base_price = cost_price·(1+margin/100) stays consistent and
              // matches the cost preview's resulting_margin.
              const costForPricing =
                costResult?.new_scoped_cost_per_unit ??
                costResult?.new_cost_per_unit ??
                receiptUnitCost;

              // Persist on the variant first (if present), then on the product
              // for variant-less items. Variants use price_override (NOT
              // base_price) per the product-pricing skill.
              if (productVariantId) {
                const existingVariant = await tx.product_variants.findUnique({
                  where: { id: productVariantId },
                  select: {
                    price_override: true,
                    profit_margin: true,
                    products: { select: { base_price: true } },
                  },
                });
                // Acá el operador pinneó precio o margen, así que escribir
                // `price_override` es correcto: es un precio propio deliberado.
                // La referencia sigue siendo el precio EFECTIVO (heredado si la
                // variante no tenía override) y no 0 — con ambos overrides
                // ausentes esta rama caería al cost-anchor y un 0 daría un margen
                // de -100%, el mismo defecto de la rama sin override.
                const referencePrice =
                  existingVariant?.price_override == null
                    ? Number(existingVariant?.products?.base_price ?? 0)
                    : Number(existingVariant.price_override);
                const resolved =
                  PurchaseOrdersService.resolvePricingAfterReceipt({
                    costPrice: Number(costForPricing),
                    existingBasePrice: referencePrice,
                    newBasePrice: dtoItem.new_base_price,
                    newProfitMargin: dtoItem.new_profit_margin,
                    priceUnitQuantity,
                  });
                await tx.product_variants.update({
                  where: { id: productVariantId },
                  data: {
                    price_override: resolved.basePrice,
                    profit_margin: resolved.profitMargin,
                  },
                });
              } else {
                const existingProduct = await tx.products.findUnique({
                  where: { id: productId },
                  select: { base_price: true, profit_margin: true },
                });
                const resolved =
                  PurchaseOrdersService.resolvePricingAfterReceipt({
                    costPrice: Number(costForPricing),
                    existingBasePrice: Number(existingProduct?.base_price ?? 0),
                    newBasePrice: dtoItem.new_base_price,
                    newProfitMargin: dtoItem.new_profit_margin,
                    priceUnitQuantity,
                  });
                await tx.products.update({
                  where: { id: productId },
                  data: {
                    base_price: resolved.basePrice,
                    profit_margin: resolved.profitMargin,
                  },
                });
              }
            } else {
              // No override — apply the cost-anchor rule so the persisted
              // margin tracks the new cost. Without this, the displayed
              // resulting_margin in the preview would diverge from the stored
              // margin on the product.
              // QUI-425: recompute margin against the SCOPED cost (the value
              // persisted to cost_price), not the receiving-location-only cost,
              // so base_price = cost_price·(1+margin/100) stays consistent and
              // matches the cost preview's resulting_margin.
              const costForPricing =
                costResult?.new_scoped_cost_per_unit ??
                costResult?.new_cost_per_unit ??
                receiptUnitCost;
              if (costForPricing > 0) {
                if (productVariantId) {
                  const existingVariant = await tx.product_variants.findUnique({
                    where: { id: productVariantId },
                    select: {
                      price_override: true,
                      profit_margin: true,
                      products: { select: { base_price: true } },
                    },
                  });
                  // `price_override = null` significa HEREDA del producto, y esa
                  // semántica no se puede aplastar con `?? 0`: el 0 resultante se
                  // persistía como precio propio de la variante y dejaba
                  // `profit_margin = -100`. Peor, `referencePrice = override ??
                  // base_price` en `ProductVariantService` volvía imposible todo
                  // PATCH posterior sobre una variante en oferta —`sale_price >= 0`
                  // siempre— con `PROD_VAR_SALE_PRICE_001` permanente. Y el propio
                  // invariante del dominio (`PROD_VAR_PRICE_001`) rechaza un
                  // `price_override <= 0`: la recepción era el único escritor que
                  // se lo saltaba. Referencia correcta = el precio efectivo hoy;
                  // el override solo se escribe si la variante ya tenía uno.
                  const inheritsPrice = existingVariant?.price_override == null;
                  const referencePrice = inheritsPrice
                    ? Number(existingVariant?.products?.base_price ?? 0)
                    : Number(existingVariant?.price_override);
                  const resolved =
                    PurchaseOrdersService.resolvePricingAfterReceipt({
                      costPrice: Number(costForPricing),
                      existingBasePrice: referencePrice,
                      priceUnitQuantity,
                    });
                  await tx.product_variants.update({
                    where: { id: productVariantId },
                    data: {
                      ...(inheritsPrice
                        ? {}
                        : { price_override: resolved.basePrice }),
                      profit_margin: resolved.profitMargin,
                    },
                  });
                } else {
                  const existingProduct = await tx.products.findUnique({
                    where: { id: productId },
                    select: { base_price: true, profit_margin: true },
                  });
                  const resolved =
                    PurchaseOrdersService.resolvePricingAfterReceipt({
                      costPrice: Number(costForPricing),
                      existingBasePrice: Number(
                        existingProduct?.base_price ?? 0,
                      ),
                      priceUnitQuantity,
                    });
                  await tx.products.update({
                    where: { id: productId },
                    data: {
                      base_price: resolved.basePrice,
                      profit_margin: resolved.profitMargin,
                    },
                  });
                }
              }
            }

            // (F2 se movió al inicio del cuerpo del ítem: la conversión de UoM lee
            // el factor del producto y necesitaba que ya estuviera sellado.)
          }
        }

        // Determine new status based on cumulative quantities
        const all_items_received = purchaseOrder.purchase_order_items.every(
          (item) => (item.quantity_received || 0) >= item.quantity_ordered,
        );

        const some_items_received = purchaseOrder.purchase_order_items.some(
          (item) => (item.quantity_received || 0) > 0,
        );

        let newStatus = purchaseOrder.status;
        if (all_items_received) {
          newStatus = purchase_order_status_enum.received;
        } else if (
          some_items_received &&
          newStatus !== purchase_order_status_enum.received
        ) {
          newStatus = 'partial' as purchase_order_status_enum;
        }

        // Update purchase order status
        const updated_po = await tx.purchase_orders.update({
          where: { id },
          data: {
            status: newStatus,
            received_date: all_items_received ? new Date() : null,
            // F2 IVA lifecycle: persist the supplier's own invoice reference when
            // provided at receipt. Used as the fiscal document's invoice_number
            // and issue_date for the deductible-VAT recognition (240804).
            ...(dto.supplier_invoice_number != null && {
              supplier_invoice_number: dto.supplier_invoice_number,
            }),
            ...(dto.supplier_invoice_date != null && {
              supplier_invoice_date: new Date(dto.supplier_invoice_date),
            }),
          },
          include: {
            suppliers: true,
            location: true,
            purchase_order_items: {
              include: {
                products: true,
                product_variants: true,
                // QUI-855 — base cascada del IVA para `buildPurchaseTaxGroups`.
                purchase_order_item_taxes: true,
              },
            },
          },
        });

        // D2: order-wide subtotal at the same basis as `subtotal` in create()
        // (quantity_ordered × unit_cost across ALL items, not just this batch).
        // Used to derive the proportional share of `total_amount` (which already
        // folds in discount/tax/shipping at header level) for THIS reception.
        const orderSubtotal = updated_po.purchase_order_items.reduce(
          (sum, i) => sum + i.quantity_ordered * Number(i.unit_cost || 0),
          0,
        );

        // The exact accounting batch is worked out after the commit; this is the
        // received value of the batch with its share of prorated freight.
        await recordTriggerEvent(tx, 'purchase_order.received', {
          store_id:
            updated_po.location?.store_id ?? RequestContextService.getStoreId(),
          purchase_order_id: updated_po.id,
          reception_id: reception.id,
          supplier_id: updated_po.supplier_id,
          total_amount:
            Math.round(
              (receivedBatchSubtotal +
                Number(receivedBatchCapitalized ?? 0) +
                (freightProrated && orderSubtotal > 0
                  ? (receivedBatchSubtotal / orderSubtotal) *
                    Number(updated_po.shipping_cost ?? 0)
                  : 0)) *
                100,
            ) / 100,
        });

        return {
          updated_po,
          all_items_received,
          overlapped_reception,
          reception_id: reception.id,
          received_batch_subtotal: receivedBatchSubtotal,
          received_batch_capitalized: receivedBatchCapitalized,
          order_subtotal: orderSubtotal,
          // F1/F2 IVA lifecycle: fiscal responsibility resolved once inside the
          // tx (O-48 → net cost + deductible VAT; O-49 → capitalized in cost).
          // Surfaced here so the post-tx block can decide whether to recognize
          // the deductible VAT (only O-48).
          vat_responsible: vatResponsible,
          // B.4/C.11 — el resultado de TRES estados y el método de costeo viajan
          // fuera de la transacción para sellarse en la auditoría. Re-derivarlos
          // después leería la configuración de DESPUÉS, y entonces nada
          // distinguiría un cambio de configuración de un defecto.
          vat_outcome: vatOutcome,
          costing_method: costingMethod,
          // C.3 — modo de flete de la orden (sellado al crear) y su monto.
          freight_allocation:
            (updated_po as { shipping_cost_allocation?: string | null })
              .shipping_cost_allocation ?? null,
          freight_total:
            Math.round(Number(updated_po.shipping_cost ?? 0) * 100) / 100,
        };
      },
      // A.11 — techo EXPLÍCITO de transacción, igual que en `create()`. Una
      // recepción de 80 líneas encadena costeo FIFO, movimientos, niveles de
      // stock, series y precios: del orden de 3.000 consultas. Con el techo
      // heredado de 5.000 ms aborta con P2028 en RDS y es invisible en local.
      { timeout: 120_000, maxWait: 10_000 },
    );

    // C.3 — el flete de la cabecera, resuelto UNA vez para los dos consumidores
    // de más abajo: la auditoría (que lo sella) y la emisión contable (que lo
    // reparte entre 1435 y 513550 según el modo).
    const freight_total = result.freight_total;
    const freight_prorated = result.freight_allocation === 'prorate';
    // El flete-gasto se reconoce UNA sola vez, en la recepción que cierra la
    // orden: es un cargo de cabecera, no de línea, así que prorratearlo entre
    // recepciones parciales sólo fabricaría residuos de redondeo. Misma
    // convención que el complemento de IVA descontable.
    const freight_expense_amount =
      !freight_prorated && result.all_items_received ? freight_total : 0;

    // ===== C.11 — sellar la decisión fiscal y el modo de flete =====
    //
    // El `metadata` de una recepción era literalmente
    // `{"items_count": 1, "purchase_order_id": 213}`. La única huella indirecta
    // de la estrategia fiscal aplicada eran las dos columnas de impuesto, y en
    // 134 de 152 líneas ambas valen cero: para esas líneas la estrategia es
    // IRRECUPERABLE. Y re-derivarla mañana leería los datos fiscales de mañana —
    // tras B.2, configurar el RUT la semana que viene haría que la re-derivación
    // contradijera la orden sin que nada distinga un cambio de configuración de
    // un defecto.
    //
    // Se usa `log()` y no `logCustom()` porque `logCustom` no acepta `store_id`
    // y lo dejaba nulo en las 256 filas de compras, así que la auditoría de
    // compras no se podía filtrar por tienda. `logCustom` vive en el dominio
    // común y no se toca desde aquí.
    try {
      const user_id = RequestContextService.getUserId();
      const audit_action = result.all_items_received
        ? 'PO_RECEIVED'
        : 'PO_PARTIALLY_RECEIVED';
      await this.auditService.log({
        userId: user_id ?? 0,
        storeId:
          result.updated_po.location?.store_id ??
          RequestContextService.getStoreId() ??
          undefined,
        organizationId: result.updated_po.organization_id ?? undefined,
        action: audit_action,
        resource: 'purchase_orders',
        resourceId: id,
        metadata: {
          purchase_order_id: id,
          order_number: result.updated_po.order_number,
          reception_id: result.reception_id,
          items_count: dto.items.length,
          all_items_received: result.all_items_received,
          costing_method: toPublicCostingMethod(result.costing_method),
          fiscal_explanation: this.buildFiscalExplanation(result.vat_outcome),
          shipping_cost: result.freight_total,
          // El modo SELLADO en la cabecera, que es el que la recepción obedeció.
          // El modo SOLICITADO por el operador vive en el `metadata` de
          // `PO_CREATED`: la degradación `prorate → expense` (sin base sobre la
          // que repartir) ocurre al crear, y aquí ya no es observable. Guardar
          // dos veces el mismo valor con dos nombres distintos fingiría una
          // distinción que este punto del flujo no puede hacer.
          shipping_cost_allocation_applied: result.freight_allocation,
          // C.3 — cuánto del flete se llevó a gasto en esta recepción (513550).
          // Cero en modo `prorate` (fue al costo) y en recepciones parciales.
          freight_expense_recognized: freight_expense_amount,
          request_id: RequestContextService.getRequestId(),
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to log audit for PO receive #${id}: ${error.message}`,
      );
    }

    // ===== F2 IVA lifecycle: shared context for the accounting emits =====
    const store_id = result.updated_po.location?.store_id ?? undefined;
    const supplier = result.updated_po.suppliers
      ? {
          id: result.updated_po.suppliers.id,
          name: result.updated_po.suppliers.name,
          tax_id: result.updated_po.suppliers.tax_id ?? undefined,
        }
      : undefined;

    // Step 10: resolve the fiscal accounting entity ONCE (via the canonical
    // FiscalScopeService) and propagate it explicitly to every emitted
    // accounting event. This makes the entity deterministic/traceable instead
    // of relying on createAutoEntry's fallback resolution.
    let accounting_entity_id: number | undefined;
    try {
      const entity =
        await this.fiscalScopeService.resolveAccountingEntityForFiscal({
          organization_id: result.updated_po.organization_id,
          store_id,
        });
      accounting_entity_id = entity?.id;
    } catch (error: any) {
      this.logger.warn(
        `F2: could not resolve fiscal accounting entity for PO #${id}: ${error?.message}`,
      );
    }

    // D2: emit purchase_order.received on EVERY reception (partial or final)
    // so inventory (DR 1435) recognized at receipt time is matched by
    // accounts payable (CR 2205) in the SAME event — no more waiting for the
    // order to be fully received.
    //
    // F2: the amount is the NET share received (Σ quantity × unit_cost, with
    // unit_cost = net per F1). We scale on the NET order subtotal, NOT on
    // `purchase_orders.total_amount` — the latter is inconsistent (net in
    // "exclude"/added-on-top mode, gross in "include" mode). Posting NET here
    // is what lets the F2 VAT complement (DR 240804 / CR 2205 for the IVA)
    // bring the payable to gross WITHOUT double-counting the tax.
    //
    // Idempotency: `source_id` is the reception id (`purchase_order_receptions.id`,
    // unique per reception, not per order), NOT the purchase_order_id. This
    // lets createAutoEntry's (source_type, source_id) duplicate guard allow a
    // second/third partial reception of the SAME order to post its own entry
    // instead of being skipped as a duplicate of the first.
    //
    // The reception that completes the order (all_items_received) posts only
    // the REMAINDER against the net order total — not its own prorated share —
    // so rounding drift from prior partial receptions never leaves a gap or a
    // double-count. The remainder is computed against what accounting has
    // ACTUALLY posted so far (sum of total_debit for this order's previous
    // reception ids), so a prior reception whose emit failed is naturally
    // recovered here instead of being silently lost.
    //
    // `batch_amount` (monto contabilizado como CxP en 2205 por ESTA recepción)
    // se declara en el scope externo para reutilizarlo luego en la
    // reclasificación de anticipos (DR 2205 / CR 133005).
    let batch_amount = 0;
    try {
      // NET order total (Σ quantity_ordered × unit_cost, unit_cost = net). The
      // authoritative net value, independent of the inconsistent total_amount.
      const net_total = Number(result.order_subtotal || 0);

      // F2: régime-aware emit total. O-48 (responsible) posts NET here and lets
      // the VAT complement (DR 240804 / CR 2205) bring the payable to gross.
      // O-49 (non-responsible) has its IVA CAPITALIZED into inventory cost by F1
      // (sealed in capitalized_tax_amount) and NEVER generates a VAT complement,
      // so the reception itself must post GROSS (net + capitalized IVA) — else
      // the GL 1435 understates inventory vs. the FIFO layer AND the CR 2205
      // understates what is actually owed to the supplier. The all_items_received
      // remainder branch trues the order-level total up to gross even across
      // partial receptions.
      // QUI-855 — SIEMPRE Σ capitalized_tax_amount. Con O-48 esa columna sólo
      // lleva la porción capitalizable (INC/ICUI/IBUA y add_to_cost), que sí
      // entra a la capa FIFO y por tanto a 1435; con O-49 lleva todo el
      // impuesto. Excluirla con `vat_responsible` dejaba fuera el INC
      // capitalizado y 1435/CxP quedaban por debajo del FIFO.
      const capitalized_iva =
        Math.round(
          result.updated_po.purchase_order_items.reduce(
            (sum, i) => sum + Number(i.capitalized_tax_amount ?? 0),
            0,
          ) * 100,
        ) / 100;

      // C.3 — el flete entra al asiento. Hoy `shipping_cost` sumaba en
      // `total_amount` mientras el asiento y el auxiliar de cartera se
      // construían sobre `orderSubtotal`, que NO lo incluye; el techo de
      // sobrepago de `registerPayment` SÍ. Con flete > 0 una orden alcanzaba el
      // estado `paid` con la cartera todavía abierta por el monto del flete.
      //
      // Los dos modos difieren en QUÉ cuenta recibe el débito, no en si el
      // proveedor cobra:
      //   - `prorate`: el flete ya está DENTRO del costo de los productos
      //     (`allocated_shipping_amount` → `costUnit` → capa FIFO), así que
      //     entra al mismo asiento de recepción (DR 1435 / CR 2205).
      //   - `expense`: el flete NO toca el inventario; va a gasto del período
      //     (513550 «Transporte, Fletes y Acarreos»). Ese débito es una LÍNEA
      //     DISTINTA que el listener contable tiene que emitir — ver
      //     `freight_expense_amount` en el evento. Mientras esa línea no exista,
      //     el flete-gasto NO se suma al `total_amount` del asiento (hacerlo lo
      //     mandaría a inventario, justo lo contrario de lo que el operador
      //     eligió), pero SÍ al auxiliar de cartera, que es lo que de verdad se
      //     le debe al proveedor.
      const capitalized_freight = freight_prorated ? freight_total : 0;

      const emit_total =
        Math.round((net_total + capitalized_iva + capitalized_freight) * 100) /
        100;

      // Si otra recepción se guardó mientras esta esperaba el candado, su asiento
      // aún puede no existir: el remanente contabilizaría también su mercancía.
      // En ese cruce cada una contabiliza solo su parte.
      if (result.all_items_received && !result.overlapped_reception) {
        // Sum what accounting already posted (NET) for THIS order's earlier
        // receptions (source_type is fixed; source_id ranges over this
        // order's other reception ids).
        const priorReceptionIds = (
          await this.prisma.purchase_order_receptions.findMany({
            where: { purchase_order_id: id, id: { not: result.reception_id } },
            select: { id: true },
          })
        ).map((r) => r.id);

        let alreadyPosted = 0;
        if (priorReceptionIds.length > 0) {
          const priorEntries = await this.prisma.accounting_entries.findMany({
            where: {
              source_type: 'purchase_order.received',
              source_id: { in: priorReceptionIds },
            },
            select: { total_debit: true },
          });
          alreadyPosted = priorEntries.reduce(
            (sum, e) => sum + Number(e.total_debit || 0),
            0,
          );
        }
        batch_amount = Math.round((emit_total - alreadyPosted) * 100) / 100;
      } else if (result.order_subtotal > 0) {
        // QUI-855 — lote = subtotal NETO recibido + impuesto capitalizado de ESE
        // lote (sin reescalar: el acumulado ya contiene lotes previos y
        // escalarlo por received/ordered descuadraba DR 1435 vs la capa FIFO) +
        // la porción proporcional del flete capitalizado. La recepción final
        // sigue cuadrando por el remanente contra `emit_total`.
        batch_amount =
          Math.round(
            (result.received_batch_subtotal +
              Number(result.received_batch_capitalized ?? 0) +
              (result.received_batch_subtotal / result.order_subtotal) *
                capitalized_freight) *
              100,
          ) / 100;
      } else {
        batch_amount = 0;
      }

      // ===== C.3/C.9 — el evento se emite SIEMPRE =====
      //
      // Antes esto era `if (batch_amount > 0 || freight_expense_amount > 0)`.
      // Una recepción de monto cero y sin flete —el último lote de una orden ya
      // posteada por completo, o una orden de valor cero— no emitía nada, así que
      // el dominio contable no llegaba a enterarse de que existió: sin evento no
      // hay fila de instrumentación, y el camino quedaba MUDO justo donde había
      // que poder explicar por qué no hay asiento. Es la misma forma del defecto
      // que este plan entero cierra —el sistema decide algo y no lo dice— sólo
      // que en el registro contable en vez de en la pantalla.
      //
      // Se eligió emitir siempre y dejar que el listener clasifique el caso
      // (`SKIPPED_ZERO_AMOUNT`, que ya existe y ya escribe fila) en vez de
      // registrar el salto acá. La razón es que la clasificación de por qué una
      // recepción no genera asiento queda en UN solo sitio: repartirla entre el
      // emisor y el consumidor es exactamente cómo dos lados del mismo flujo
      // terminan contando historias distintas sobre la misma recepción.
      //
      // El auxiliar de cartera no se ve afectado: `upsertPayableForReception`
      // clampea la contribución a >= 0 y es idempotente por
      // `ap_reception_links.reception_id`, así que un lote de cero sólo deja el
      // vínculo de la recepción sin mover el saldo.
      // O-48 subledger gross-up (decisión de negocio jul-2026, confirmada por
      // el usuario): la CxP (accounts_payable) DEBE reflejar el BRUTO que se le
      // debe al proveedor (= neto + IVA descontable), no el neto. El GL 2205 ya
      // llega a bruto vía DOS asientos: `purchase_order.received` (neto) + el
      // complemento `purchase.vat_recognized` (IVA, solo en la recepción final,
      // ver :2154). El subledger se alimenta ÚNICAMENTE de `gross_reception_share`,
      // así que espejamos ese complemento aquí: en la recepción final de una
      // compra O-48 sumamos el IVA descontable total del pedido a la porción del
      // subledger — SIN tocar `total_amount`, que consume el asiento GL de
      // recepción y debe seguir neto para no doble-contar el CR 2205.
      // (O-49 nunca entra: su IVA ya viene capitalizado en batch_amount.)
      let subledger_gross_share = batch_amount;
      if (result.vat_responsible && result.all_items_received) {
        const deductible_iva =
          Math.round(
            result.updated_po.purchase_order_items.reduce(
              (sum, i) => sum + Number(i.deductible_tax_amount ?? 0),
              0,
            ) * 100,
          ) / 100;
        subledger_gross_share =
          Math.round((batch_amount + deductible_iva) * 100) / 100;
      }
      // C.3 — con `expense` el flete no está dentro de `batch_amount` (no fue
      // al inventario) pero SÍ se le debe al proveedor. Sumarlo aquí es lo que
      // hace que `accounts_payable.original_amount` cuadre con
      // `purchase_orders.total_amount` y que una orden con flete deje de poder
      // llegar a `paid` con cartera abierta. Con `prorate` ya viene dentro.
      if (freight_expense_amount > 0) {
        subledger_gross_share =
          Math.round((subledger_gross_share + freight_expense_amount) * 100) /
          100;
      }
      // La deuda y el asiento restan cosas distintas al cerrar la orden: el
      // asiento, lo ya CONTABILIZADO (`batch_amount`); la deuda, lo ya cargado
      // en la cuenta por pagar. Con las compras sin contabilizar, o el asiento
      // anterior fallido o demorado, la resta contable volvía a sumar todo. Por
      // eso la última recepción manda el total de la orden y
      // `upsertPayableForReception` calcula el resto contra lo ya cargado.
      const order_payable_total = result.all_items_received
        ? PurchaseOrdersService.resolveOrderPayableTotal(
            emit_total +
              freight_expense_amount +
              (result.vat_responsible
                ? result.updated_po.purchase_order_items.reduce(
                    (sum, i) => sum + Number(i.deductible_tax_amount ?? 0),
                    0,
                  )
                : 0),
            result.updated_po,
          )
        : undefined;
      this.eventEmitter.emit('purchase_order.received', {
        purchase_order_id: result.updated_po.id,
        order_number: result.updated_po.order_number,
        all_items_received: result.all_items_received,
        reception_id: result.reception_id,
        organization_id: result.updated_po.organization_id,
        store_id,
        accounting_entity_id,
        // BRUTO real de la CxP: para O-49 = batch_amount (IVA ya capitalizado);
        // para O-48 en recepción final = batch_amount + IVA descontable total.
        // ApEventsListener.create→upsertPayableForReception lo usa como
        // gross_amount y crea 1 sola CxP por OC (incrementa original/balance en
        // cada recepción, idempotente por ap_reception_links.reception_id @unique).
        gross_reception_share: subledger_gross_share,
        // Solo en la recepción que cierra la orden: lo que se debe por TODA la
        // compra. Cuando viene, manda sobre `gross_reception_share`.
        order_payable_total,
        // GL de recepción (DR 1435 / CR 2205): SIEMPRE neto del batch para O-48
        // (el IVA va por el complemento vat_recognized) y bruto para O-49.
        // Alias legacy para listeners que aún lean `total_amount`.
        total_amount: batch_amount,
        user_id: RequestContextService.getUserId(),
        // ApEventsListener maps the scalar `supplier_id` into the required
        // accounts_payable relation; without it createFromEvent receives
        // `undefined` and the AP row is never created (no CxP on reception).
        supplier_id: result.updated_po.supplier_id,
        // C4-followup: result.updated_po.suppliers ya viene completo del
        // include de la transacción — sin lookup adicional.
        supplier,
        // ===== C.3 — contrato de flete del evento =====
        // `shipping_expense_amount` es el monto que el listener contable
        // debita a 513550 «Transporte, Fletes y Acarreos» como línea PROPIA
        // del asiento (clave de mapeo `purchase_order.received.shipping_expense`,
        // dueño: dominio contable, C.6). El NOMBRE es el contrato: el
        // consumidor lo lee por esa clave exacta y un campo bautizado de otra
        // forma no rompe nada visiblemente — simplemente no se postea nunca la
        // línea de gasto, y el GL 2205 queda por debajo del auxiliar sin que
        // nadie reciba un error.
        //
        // Es > 0 SOLO en modo `expense` y SOLO en la recepción que cierra la
        // orden. Con `prorate` vale 0 porque el flete ya viajó dentro de
        // `total_amount` hacia 1435 (está en el costo del inventario).
        shipping_expense_amount: freight_expense_amount,
        // Contexto para lectores no contables (auditoría, depuración): el modo
        // aplicado y el flete TOTAL de la orden, que no es lo mismo que la
        // porción reconocida como gasto en esta recepción.
        shipping_cost_allocation: result.freight_allocation,
        freight_total,
      });
    } catch (error) {
      this.logger.error(
        `Failed to emit purchase_order.received for PO #${id} (reception #${result.reception_id}): ${error.message}`,
      );
    }

    // ===== ANTICIPO A PROVEEDORES: reclasificación al recibir =====
    // Si la OC tuvo pagos ANTICIPADOS (posteados a 133005 con
    // source_type='purchase_order.advance_payment'), al crear la CxP (CR 2205)
    // en la recepción hay que trasladar el anticipo contra ese pasivo:
    //   DR 2205 Proveedores / CR 133005 Anticipos, por
    //   min(monto_recibido_de_esta_recepción, saldo_anticipo_disponible).
    //
    // El SALDO se calcula desde la contabilidad REALMENTE posteada (fuente de
    // verdad, no desde flags de dominio), sin acoplarse a códigos de cuenta:
    //   saldo = Σ total_debit(advance_payment de esta OC)
    //         − Σ total_credit(advance_reclass ya posteadas de esta OC)
    // Así nunca deja 133005 en negativo aunque un pago anticipado aún no haya
    // posteado (quedaría en cola de reintento y se reclasificaría después).
    //
    // IDEMPOTENCIA: el asiento usa source_id=reception_id, así que cada
    // recepción reclasifica una sola vez (el guard de createAutoEntry lo cubre);
    // re-emitir esta recepción no duplica.
    //
    // LIMITACIÓN (parciales): con múltiples recepciones, cada una consume el
    // saldo restante en orden (FIFO por recepción) hasta agotarlo. `batch_amount`
    // es el neto (O-48) o bruto (O-49) contabilizado en 2205 por esta recepción;
    // para O-48 el complemento de IVA (240804/2205) se maneja aparte y NO se
    // reclasifica contra el anticipo (que fue caja real).
    try {
      if (batch_amount > 0) {
        // Débitos realmente posteados a 133005 por pagos anticipados de esta OC.
        const paymentIds = (
          await this.prisma.purchase_order_payments.findMany({
            where: { purchase_order_id: id },
            select: { id: true },
          })
        ).map((p) => p.id);

        let advanceDebits = 0;
        if (paymentIds.length > 0) {
          const advanceEntries = await this.prisma.accounting_entries.findMany({
            where: {
              source_type: 'purchase_order.advance_payment',
              source_id: { in: paymentIds },
            },
            select: { total_debit: true },
          });
          advanceDebits = advanceEntries.reduce(
            (sum, e) => sum + Number(e.total_debit || 0),
            0,
          );
        }

        // Anticipo ya reclasificado en recepciones previas (y la actual, si se
        // reintentara) de esta OC.
        const receptionIds = (
          await this.prisma.purchase_order_receptions.findMany({
            where: { purchase_order_id: id },
            select: { id: true },
          })
        ).map((r) => r.id);

        let alreadyReclassified = 0;
        if (receptionIds.length > 0) {
          const reclassEntries = await this.prisma.accounting_entries.findMany({
            where: {
              source_type: 'purchase_order.advance_reclass',
              source_id: { in: receptionIds },
            },
            select: { total_credit: true },
          });
          alreadyReclassified = reclassEntries.reduce(
            (sum, e) => sum + Number(e.total_credit || 0),
            0,
          );
        }

        const advanceBalance =
          Math.round((advanceDebits - alreadyReclassified) * 100) / 100;
        const reclassAmount =
          Math.round(Math.min(batch_amount, advanceBalance) * 100) / 100;

        if (reclassAmount > 0) {
          this.eventEmitter.emit('purchase_order.advance_reclass', {
            purchase_order_id: id,
            reception_id: result.reception_id,
            organization_id: result.updated_po.organization_id,
            store_id,
            accounting_entity_id,
            amount: reclassAmount,
            user_id: RequestContextService.getUserId(),
            supplier,
          });
        }
      }
    } catch (error) {
      this.logger.error(
        `Failed to emit purchase_order.advance_reclass for PO #${id} (reception #${result.reception_id}): ${error.message}`,
      );
    }

    // ===== F2 (Step 9): recognize the DEDUCTIBLE VAT (IVA descontable) =====
    // Only for a VAT-responsible commerce (O-48), only once the order is fully
    // received (Σ deductible_tax_amount is fully sealed by F1 across partial
    // receptions), and only when there is IVA to recognize. O-49 never reaches
    // here — its VAT is already capitalized into inventory cost by F1.
    //
    // Reserve the deductible VAT contribution as operational/GL provenance.
    // It is not fiscal declaration authority: declaration eligibility and
    // effects are determined by the received-tax fiscal authority.
    try {
      if (
        result.vat_responsible &&
        result.all_items_received &&
        store_id != null
      ) {
        // F-214 — el desglose por tarifa sale del catálogo de cada línea
        // (`purchase_order_items.tax_rate`), nunca de un cociente entre
        // agregados de cabecera. Ver `buildPurchaseTaxGroups`.
        const tax_groups = this.buildPurchaseTaxGroups(
          result.updated_po.purchase_order_items,
        );
        const iva_amount =
          Math.round(
            tax_groups.reduce((sum, g) => sum + g.tax_amount, 0) * 100,
          ) / 100;
        const net_amount = Number(result.order_subtotal || 0);

        if (iva_amount > 0 && accounting_entity_id != null) {
          if (!result.updated_po.suppliers?.id || store_id == null) {
            throw new Error(
              'F2: supplier and store are required to reserve deductible VAT',
            );
          }
          const contribution =
            await this.purchaseVatContributionService.reserve({
              organization_id: result.updated_po.organization_id,
              accounting_entity_id,
              store_id,
              purchase_order_id: result.updated_po.id,
              reception_id: result.reception_id,
              supplier_id: result.updated_po.suppliers.id,
              supplier_tax_id_snapshot:
                result.updated_po.suppliers.tax_id ?? null,
              invoice_number_snapshot:
                result.updated_po.supplier_invoice_number ?? null,
              invoice_issue_date_snapshot:
                result.updated_po.supplier_invoice_date ?? null,
              currency: 'COP',
              // Preserve the exact cent precision of the recognized contribution.
              net_amount: Math.round(net_amount * 100) / 100,
              iva_amount,
              tax_groups,
            });
          if (!contribution?.id) {
            throw new Error(
              'F2: VAT contribution reservation did not return an id',
            );
          }
          this.eventEmitter.emit('purchase.vat_recognized', {
            purchase_order_id: result.updated_po.id,
            reception_id: result.reception_id,
            organization_id: result.updated_po.organization_id,
            store_id,
            accounting_entity_id,
            iva_amount,
            contribution_id: contribution.id,
            supplier,
            user_id: RequestContextService.getUserId(),
          });
        }
      }
    } catch (error: any) {
      this.logger.error(
        `F2: failed to recognize deductible VAT for PO #${id} (reception #${result.reception_id}): ${error?.message}`,
      );
    }

    return result.updated_po;
  }

  /**
   * F-214 — agrupa las líneas de la orden por su tarifa de catálogo
   * (`purchase_order_items.tax_rate`) para conservar el desglose real en el
   * snapshot de la contribución, en vez de derivar una tarifa efectiva del
   * cociente `iva_amount / net_amount` de cabecera. Ese cociente
   * es el defecto medido en producción: una línea exenta infla el
   * denominador sin aportar al numerador y el resultado (17,92 %, 0,04 %) no
   * existe en ningún catálogo tributario colombiano (evidencia F-214).
   *
   * `taxable_amount` por línea usa `quantity_ordered × unit_cost` — la misma
   * base que ya usa `order_subtotal` (el neto de cabecera histórico) — porque
   * este método solo se invoca cuando `result.all_items_received` es true:
   * en ese punto lo ordenado ya fue recibido en su totalidad, así que ambas
   * cantidades coinciden y la suma de los grupos reconstruye exactamente el
   * neto de cabecera. `tax_amount` por línea es `deductible_tax_amount`, ya
   * sellado por F1 al recibir — nunca se recalcula aquí.
   *
   * Caso borde — línea SIN tarifa asignada (`tax_rate IS NULL`, 43 % de las
   * líneas medidas en producción): no hay forma de saber si esa línea es
   * exenta (0 %), grava a alguna tarifa vigente, o simplemente nunca se
   * configuró — inferir 0 % en silencio sería inventar una clasificación
   * fiscal igual que el defecto que este método reemplaza. Por eso se falla
   * cerrado: se aborta la reserva del desglose de contribución (el `catch` del
   * llamador lo registra y no bloquea la recepción) en vez de persistir una
   * tarifa adivinada como provenance operativa.
   *
   * QUI-INC — el grupo lleva TAMBIÉN el `tax_type` de la línea
   * (`purchase_order_items.tax_type`) para preservar la clasificación en el
   * snapshot de contribución. La contribución soporta provenance operativa y
   * GL; no define autoridad fiscal declarativa. QUI-855 (multi-impuesto): una línea
   * INC/ICUI/IBUA sin porción deducible (siempre capitalizada) se SALTA en vez
   * de abortar; sólo una línea no-IVA con monto deducible > 0 —estado
   * imposible tras receive()— sigue lanzando (ver la guarda).
   */
  private buildPurchaseTaxGroups(
    items: Array<{
      tax_rate: Prisma.Decimal | number | string | null;
      tax_type?: tax_type_enum | null;
      quantity_ordered: number;
      unit_cost: Prisma.Decimal | number | string | null;
      deductible_tax_amount: Prisma.Decimal | number | string | null;
      purchase_order_item_taxes?: Array<{
        tax_type: tax_type_enum | string;
        taxable_amount: Prisma.Decimal | number | string | null;
      }> | null;
    }>,
  ): Array<{
    tax_rate: number;
    tax_type: tax_type_enum;
    taxable_amount: number;
    tax_amount: number;
  }> {
    const groups = new Map<
      string,
      {
        tax_rate: number;
        tax_type: tax_type_enum;
        taxable_amount: number;
        tax_amount: number;
      }
    >();

    for (const item of items) {
      // QUI-855 — INC/ICUI/IBUA nunca son IVA descontable: una línea no-IVA
      // sin porción deducible no aporta a este snapshot y se SALTA (antes
      // abortaba toda la reserva). Con O-48 y filas hijas, su
      // impuesto quedó sellado como capitalizado, no deducible.
      const lineType = item.tax_type ?? tax_type_enum.iva;
      if (
        lineType !== tax_type_enum.iva &&
        Number(item.deductible_tax_amount ?? 0) === 0
      ) {
        continue;
      }
      if (item.tax_rate == null) {
        throw new Error(
          'F-214: línea de compra sin tax_rate asignado — no hay tarifa de ' +
            'catálogo a la que atribuir su base; se aborta la ' +
            'materialización del documento soporte en vez de inventar una ' +
            'tarifa.',
        );
      }

      // QUI-INC — el tipo fiscal se resuelve AQUÍ, contra la fila fuente
      // (`purchase_order_items.tax_type`, que es la MISMA que aporta tarifa y
      // base). El `?? iva` es el default canónico de una fila
      // sin tipar (regla «sin tipar significa IVA» de `vendix-tax-typing`) y
      // acá sí puede aplicarse: se ve la columna, así que «ausente» no se
      // confunde con «tipada y no propagada».
      const taxType = item.tax_type ?? tax_type_enum.iva;

      // Caso borde — línea tipada con algo que NO es IVA. Este documento es
      // el reconocimiento del IVA DESCONTABLE (F2): su importe viaja como
      // `iva_amount` al evento `purchase.vat_recognized` (DR 240804) y su
      // desglose alimenta el lado deducible de `calculateVat`. Una línea INC
      // sólo tiene dos destinos posibles y los dos son falsos: etiquetarla
      // IVA la hace deducir un impuesto que no es deducible, y tiparla bien
      // la saca de la declaración pero la deja dentro del asiento, que sigue
      // usando el mismo escalar. Se falla cerrado, igual que con `tax_rate`
      // nulo: el `catch` del llamador lo registra y no bloquea la recepción.
      if (taxType !== tax_type_enum.iva) {
        throw new Error(
          `QUI-INC: línea de compra tipada '${taxType}' dentro del documento ` +
            'de IVA descontable (F2) — este documento sólo reconoce IVA; se ' +
            'aborta la materialización en vez de declarar el tributo ' +
            'equivocado.',
        );
      }

      const rate = Math.round(Number(item.tax_rate) * 100) / 100;
      // QUI-855 — con fila hija IVA la base es su `taxable_amount` (cascada:
      // puede ser neto + impuestos previos); sin ella, neto qty × unit_cost.
      const ivaRow = (item.purchase_order_item_taxes ?? []).find(
        (r) => r.tax_type === tax_type_enum.iva,
      );
      const taxableAmount = ivaRow
        ? Number(ivaRow.taxable_amount ?? 0)
        : Number(item.quantity_ordered ?? 0) * Number(item.unit_cost ?? 0);
      const taxAmount = Number(item.deductible_tax_amount ?? 0);

      // La llave incluye el tipo: dos líneas a la misma tarifa pero de tributos
      // distintos son dos filas de `invoice_taxes`, no una.
      const key = `${rate}|${taxType}`;
      const current = groups.get(key) ?? {
        tax_rate: rate,
        tax_type: taxType,
        taxable_amount: 0,
        tax_amount: 0,
      };
      current.taxable_amount =
        Math.round((current.taxable_amount + taxableAmount) * 100) / 100;
      current.tax_amount =
        Math.round((current.tax_amount + taxAmount) * 100) / 100;
      groups.set(key, current);
    }

    return Array.from(groups.values()).sort((a, b) => b.tax_rate - a.tax_rate);
  }

  // ===== Receptions =====

  async getReceptions(purchaseOrderId: number) {
    return this.prisma.purchase_order_receptions.findMany({
      where: { purchase_order_id: purchaseOrderId },
      include: {
        received_by: {
          select: {
            id: true,
            username: true,
            first_name: true,
            last_name: true,
          },
        },
        items: {
          include: {
            purchase_order_item: {
              include: {
                products: { select: { id: true, name: true } },
                product_variants: {
                  select: { id: true, sku: true, name: true },
                },
              },
            },
          },
        },
      },
      orderBy: { received_at: 'desc' },
    });
  }

  // ===== Cost Summary =====

  async getCostSummary(purchaseOrderId: number) {
    return this.prisma.inventory_cost_layers.findMany({
      where: { purchase_order_id: purchaseOrderId },
      orderBy: { received_at: 'desc' },
    });
  }

  // ===== Timeline =====

  async getTimeline(purchaseOrderId: number) {
    const [auditLogs, receptions, payments, attachments] = await Promise.all([
      this.prisma.audit_logs.findMany({
        where: { resource: 'purchase_orders', resource_id: purchaseOrderId },
        include: {
          users: {
            select: {
              id: true,
              username: true,
              first_name: true,
              last_name: true,
            },
          },
        },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.purchase_order_receptions.findMany({
        where: { purchase_order_id: purchaseOrderId },
        include: {
          received_by: {
            select: {
              id: true,
              username: true,
              first_name: true,
              last_name: true,
            },
          },
          items: {
            include: {
              purchase_order_item: {
                include: {
                  products: { select: { id: true, name: true, sku: true } },
                  product_variants: {
                    select: { id: true, sku: true, name: true },
                  },
                },
              },
            },
          },
        },
        orderBy: { received_at: 'desc' },
      }),
      this.prisma.purchase_order_payments.findMany({
        where: { purchase_order_id: purchaseOrderId },
        include: {
          created_by: {
            select: {
              id: true,
              username: true,
              first_name: true,
              last_name: true,
            },
          },
        },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.purchase_order_attachments.findMany({
        where: { purchase_order_id: purchaseOrderId },
        include: {
          uploaded_by: {
            select: {
              id: true,
              username: true,
              first_name: true,
              last_name: true,
            },
          },
        },
        orderBy: { created_at: 'desc' },
      }),
    ]);

    const timeline = [
      ...redactAuditRows<(typeof auditLogs)[number]>(auditLogs).map((l) => ({
        type: 'audit' as const,
        date: l.created_at || new Date(0),
        data: l,
      })),
      ...receptions.map((r) => ({
        type: 'reception' as const,
        date: r.received_at,
        data: r,
      })),
      ...payments.map((p) => ({
        type: 'payment' as const,
        date: p.created_at,
        data: p,
      })),
      ...attachments.map((a) => ({
        type: 'attachment' as const,
        date: a.created_at,
        data: a,
      })),
    ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    return timeline;
  }

  // ===== Attachments =====

  /** Org + tienda del request, con slug, para construir keys de S3. */
  private async resolveS3Contexts() {
    const storeId = RequestContextService.getStoreId();
    const organizationId = RequestContextService.getOrganizationId();
    if (!storeId || !organizationId) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_CONTEXT_001);
    }
    const [store, organization] = await Promise.all([
      this.prisma.stores.findFirst({
        where: { id: storeId, organization_id: organizationId },
        select: { id: true, slug: true },
      }),
      this.prisma.organizations.findFirst({
        where: { id: organizationId },
        select: { id: true, slug: true },
      }),
    ]);
    if (!store) throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    if (!organization) throw new VendixHttpException(ErrorCodes.ORG_FIND_001);
    return { store, organization };
  }

  /** Prefijo de S3 donde viven los documentos escaneados de la tienda actual. */
  async getScanStoragePrefix(): Promise<string> {
    const { store, organization } = await this.resolveS3Contexts();
    return this.s3Paths.buildPurchaseOrderScanPath(organization, store);
  }

  /**
   * QUI-855 — sube el documento escaneado a S3 (bajo la tienda) y devuelve la
   * KEY (nunca una URL firmada). Se llama ANTES de la IA para que el archivo
   * sobreviva aunque el OCR falle.
   */
  async uploadScanDocument(file: Express.Multer.File): Promise<{
    key: string;
    file_name: string;
    file_type: string;
    file_size: number;
  }> {
    const prefix = await this.getScanStoragePrefix();
    const safeName =
      (file.originalname ?? '')
        .split(/[\\/]/)
        .pop()!
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .replace(/\.{2,}/g, '.')
        .slice(0, 120) || 'factura';
    const key = await this.s3Service.uploadFile(
      file.buffer,
      `${prefix}/${Date.now()}-${safeName}`,
      file.mimetype,
    );
    return {
      key,
      file_name: file.originalname || safeName,
      file_type: file.mimetype,
      file_size: file.size,
    };
  }

  /**
   * QUI-855 — liga el documento escaneado a la OC dentro de la tx de la OC.
   * Rechaza keys que no cuelguen del prefijo de escaneos de la tienda actual y
   * es idempotente por (purchase_order_id, file_url).
   */
  private async linkScanAttachment(
    tx: any,
    purchaseOrderId: number,
    scan?: ScanAttachmentDto | null,
  ): Promise<void> {
    if (!scan) return;
    const prefix = await this.getScanStoragePrefix();
    if (!isSafeS3Key(scan.key) || !scan.key.startsWith(`${prefix}/`)) {
      throw new BadRequestException(
        'El documento escaneado no pertenece a esta tienda.',
      );
    }
    const existing = await tx.purchase_order_attachments.findFirst({
      where: { purchase_order_id: purchaseOrderId, file_url: scan.key },
      select: { id: true },
    });
    if (existing) return;
    await tx.purchase_order_attachments.create({
      data: {
        purchase_order_id: purchaseOrderId,
        file_url: scan.key,
        file_name: scan.file_name,
        file_type: scan.file_type,
        file_size: scan.file_size,
        supplier_invoice_number: scan.supplier_invoice_number ?? null,
        supplier_invoice_date: scan.supplier_invoice_date
          ? new Date(scan.supplier_invoice_date)
          : null,
        supplier_invoice_amount: scan.supplier_invoice_amount ?? null,
        notes: 'Factura escaneada con IA',
        uploaded_by_user_id: RequestContextService.getUserId() ?? null,
      },
    });
  }

  /** 404 PO_FIND_001 si la OC no es de la tienda actual (prisma scoped). */
  private async assertOrderInStore(purchaseOrderId: number) {
    const order = await this.prisma.purchase_orders.findFirst({
      where: { id: purchaseOrderId },
      select: { id: true },
    });
    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.PO_FIND_001,
        `La orden de compra ${purchaseOrderId} no existe.`,
        { purchase_order_id: purchaseOrderId },
      );
    }
  }

  async addAttachment(
    purchaseOrderId: number,
    file: Express.Multer.File,
    dto: AddAttachmentDto,
  ) {
    await this.assertOrderInStore(purchaseOrderId);
    const { store, organization } = await this.resolveS3Contexts();

    // 1. Upload to S3 using S3Service (store the KEY, not the presigned URL)
    const s3Key = await this.s3Service.uploadFile(
      file.buffer,
      `${this.s3Paths.buildPurchaseOrderAttachmentPath(organization, store, purchaseOrderId)}/${Date.now()}-${file.originalname}`,
      file.mimetype,
    );

    // 2. Create DB record with S3 key
    const userId = RequestContextService.getUserId();
    const attachment = await this.prisma.purchase_order_attachments.create({
      data: {
        purchase_order_id: purchaseOrderId,
        file_url: s3Key,
        file_name: file.originalname,
        file_type: file.mimetype,
        file_size: file.size,
        supplier_invoice_number: dto.supplier_invoice_number,
        supplier_invoice_date: dto.supplier_invoice_date
          ? new Date(dto.supplier_invoice_date)
          : null,
        supplier_invoice_amount: dto.supplier_invoice_amount,
        notes: dto.notes,
        // FASE TRACK B2/B4 — liga el adjunto a un pago concreto cuando el modal
        // de pago sube el comprobante tras registrar el pago. Nullable: los
        // adjuntos de factura/OC normales siguen sin payment_id.
        payment_id: dto.payment_id ?? null,
        uploaded_by_user_id: userId,
      },
    });

    // 3. Audit log
    try {
      await this.auditService.logCustom(
        userId ?? 0,
        'PO_ATTACHMENT_ADDED',
        'purchase_orders',
        { file_name: file.originalname, attachment_id: attachment.id },
        purchaseOrderId,
      );
    } catch (error) {
      this.logger.error(
        `Failed to log audit for PO attachment #${purchaseOrderId}: ${error.message}`,
      );
    }

    return attachment;
  }

  async getAttachments(purchaseOrderId: number) {
    await this.assertOrderInStore(purchaseOrderId);
    const attachments = await this.prisma.purchase_order_attachments.findMany({
      where: { purchase_order_id: purchaseOrderId },
      include: {
        uploaded_by: {
          select: {
            id: true,
            username: true,
            first_name: true,
            last_name: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    // Generate presigned URLs for each attachment
    return Promise.all(
      attachments.map(async (att) => ({
        ...att,
        download_url: await this.s3Service.signUrl(att.file_url),
      })),
    );
  }

  async removeAttachment(purchaseOrderId: number, attachmentId: number) {
    await this.assertOrderInStore(purchaseOrderId);
    const attachment = await this.prisma.purchase_order_attachments.findFirst({
      where: { id: attachmentId, purchase_order_id: purchaseOrderId },
    });

    if (!attachment) {
      throw new NotFoundException('Attachment not found');
    }

    // Delete from S3
    try {
      await this.s3Service.deleteFile(attachment.file_url);
    } catch (error) {
      this.logger.error(
        `Failed to delete S3 file ${attachment.file_url}: ${error.message}`,
      );
    }

    // Delete from DB
    await this.prisma.purchase_order_attachments.deleteMany({
      where: { id: attachmentId, purchase_order_id: purchaseOrderId },
    });

    return { deleted: true };
  }

  // ===== Payments =====

  /**
   * QUI-647 — registra el PAGO REAL de un abono declarado al crear la OC.
   *
   * `create()` corre dentro de `this.prisma.$transaction` y Prisma NO permite
   * anidar transacciones, así que este helper recibe el `tx` abierto y ejecuta
   * el core de `registerPayment` (fila de pago + recálculo de payment_status)
   * SIN abrir otra transacción.
   *
   * El abono es un ANTICIPO (is_advance=true): la OC no tiene recepciones al
   * momento de crearse, y el asiento DR 133005 / CR 1110 lo postea el handler
   * de `purchase_order.payment` que se emite DESPUÉS del commit — ver
   * emitPurchaseOrderPaymentEvent. Aquí no se hace el puente PO→AP: al crear la
   * OC la CxP no existe todavía (nace con la recepción). `configurePaymentPlan`
   * sí puede encontrarla en una OC recibida en parte, y lo hace él mismo.
   */
  private async registerAdvancePaymentInTx(
    tx: any,
    purchaseOrderId: number,
    amount: number,
    userId: number | undefined,
  ): Promise<{
    id: number;
    paymentDate: Date;
    paymentStatus: 'unpaid' | 'partial' | 'paid';
  }> {
    const payment = await tx.purchase_order_payments.create({
      data: {
        purchase_order_id: purchaseOrderId,
        amount,
        payment_date: new Date(),
        payment_method: PO_ADVANCE_PAYMENT_METHOD,
        source: PO_ADVANCE_SOURCE,
        created_by_user_id: userId,
      },
    });

    const status = await this.recalculatePaymentStatus(purchaseOrderId, tx);
    await tx.purchase_orders.update({
      where: { id: purchaseOrderId },
      data: { payment_status: status as any },
    });

    return {
      id: payment.id,
      paymentDate: payment.payment_date,
      paymentStatus: status,
    };
  }

  /**
   * QUI-647 — emite `purchase_order.payment` para contabilidad.
   *
   * El EMISOR resuelve `is_advance` (la OC no tenía recepciones al momento del
   * pago → anticipo) y el snapshot del proveedor/entidad fiscal; el handler
   * contable NUNCA lo detecta. Se llama SIEMPRE después del commit de la
   * transacción que creó la fila de pago (los handlers corren async y deben
   * leer la fila ya persistida). Compartido por registerPayment y create().
   */
  private async emitPurchaseOrderPaymentEvent(params: {
    purchaseOrder: {
      id: number;
      organization_id: number;
      location?: { store_id?: number | null } | null;
      suppliers?: {
        id: number;
        name: string;
        tax_id?: string | null;
      } | null;
    };
    paymentId: number;
    amount: number;
    paymentMethod: string;
    userId?: number;
    /** R9 · DT-76 — retención tardía descontada de este pago. */
    withholdingBreakdown?: WithholdingLine[];
  }) {
    try {
      const {
        purchaseOrder: po,
        paymentId,
        amount,
        paymentMethod,
        userId,
        withholdingBreakdown,
      } = params;
      const receptionsCount = await this.prisma.purchase_order_receptions.count(
        {
          where: { purchase_order_id: po.id },
        },
      );
      const is_advance = receptionsCount === 0;

      const store_id = po.location?.store_id ?? undefined;
      const supplier = po.suppliers
        ? {
            id: po.suppliers.id,
            name: po.suppliers.name,
            tax_id: po.suppliers.tax_id ?? undefined,
          }
        : undefined;

      let accounting_entity_id: number | undefined;
      try {
        const entity =
          await this.fiscalScopeService.resolveAccountingEntityForFiscal({
            organization_id: po.organization_id,
            store_id,
          });
        accounting_entity_id = entity?.id;
      } catch (error: any) {
        this.logger.warn(
          `Could not resolve fiscal accounting entity for PO payment #${po.id}: ${error?.message}`,
        );
      }

      this.eventEmitter.emit('purchase_order.payment', {
        purchase_order_id: po.id,
        payment_id: paymentId,
        organization_id: po.organization_id,
        store_id,
        accounting_entity_id,
        amount: Number(amount),
        payment_method: paymentMethod,
        is_advance,
        user_id: userId,
        supplier,
        ...(withholdingBreakdown?.length
          ? { withholding_breakdown: withholdingBreakdown }
          : {}),
      });
    } catch (error) {
      this.logger.error(
        `Failed to emit purchase_order.payment for PO #${params.purchaseOrder.id}: ${error.message}`,
      );
    }
  }

  /**
   * Flujos P1.3: an advance declared while creating an order is a real
   * supplier payment. When a flow governs it, the order cannot carry it
   * (there is no order yet to hold a request on): creating fails with 409 and
   * the user registers the payment from the order, which asks approval.
   */
  private async assertCreateAdvanceNotGoverned(downPayment: number): Promise<void> {
    if (
      await operationIsGoverned(
        this.prisma,
        'supplier_payment.register',
        downPayment,
      )
    ) {
      throw new VendixHttpException(
        ErrorCodes.WORKFLOW_APPROVAL_REQUIRED,
        `El anticipo de $${downPayment} necesita aprobación (Pagos: pago a proveedor). Crea la orden sin anticipo y registra el pago desde la orden para pedir la aprobación.`,
      );
    }
  }

  /**
   * Lo castigado no se paga: si la compra ya tiene una cuenta castigada, sus
   * pagos no pueden pasar del total menos ese castigo. Corre con la orden
   * bloqueada y el pago ya guardado; si se pasa, se deshace todo.
   */
  private async assertWithinUnforgivenTotalInTx(
    tx: any,
    purchaseOrderId: number,
    paymentAmount: number,
  ): Promise<void> {
    const forgiven = await writtenOffForOrder(tx, purchaseOrderId);
    if (forgiven <= 0) return;
    const { total_amount } = await tx.purchase_orders.findUniqueOrThrow({
      where: { id: purchaseOrderId },
      select: { total_amount: true },
    });
    const paid = await tx.purchase_order_payments.aggregate({
      where: { purchase_order_id: purchaseOrderId },
      _sum: { amount: true },
    });
    const excess = Number(paid._sum.amount ?? 0) - (Number(total_amount) - forgiven);
    if (excess > 0.005) {
      const payable = Math.max(
        Math.round((paymentAmount - excess) * 100) / 100,
        0,
      );
      throw new BadRequestException(
        `Una parte de esta compra ya fue castigada: lo máximo que puedes pagar es $${payable.toLocaleString('es-CO', { maximumFractionDigits: 2 })}.`,
      );
    }
  }

  /**
   * Copia un pago de la compra a su cuenta por pagar y baja el saldo, en la
   * misma transacción del pago y con la orden bloqueada. No emite
   * `ap.payment_registered`: la caja la contabiliza el pago de la compra.
   *
   * Bloquea la cuenta antes de leerla: la tarea de mora no bloquea la orden.
   * Una cuenta castigada no recibe pagos, igual que en Cuentas por Pagar.
   */
  private async mirrorPaymentToPayableInTx(
    tx: any,
    purchaseOrderId: number,
    payableId: number,
    payment: {
      payment_id: number;
      amount: number;
      payment_date: Date;
      payment_method: string;
      reference?: string;
      notes?: string;
      user_id?: number;
    },
  ): Promise<void> {
    const apRow = await this.accountsPayableService.lockPayable(tx, payableId);
    if (apRow.status === 'written_off') {
      throw new BadRequestException(
        'La cuenta por pagar de esta compra ya fue castigada: no se le pueden registrar pagos.',
      );
    }
    await this.assertWithinUnforgivenTotalInTx(
      tx,
      purchaseOrderId,
      payment.amount,
    );
    const { payment_id, ...copy } = payment;
    await this.accountsPayableService.mirrorPoPaymentToAp(
      {
        purchase_order_payment_id: payment_id,
        accounts_payable_id: payableId,
        ...copy,
      },
      tx,
    );
    // Al centavo: un residuo de coma flotante dejaba la cuenta abierta con
    // saldo $0.
    const newPaid =
      Math.round((Number(apRow.paid_amount) + payment.amount) * 100) / 100;
    const newBalance = Math.max(
      Math.round((Number(apRow.original_amount) - newPaid) * 100) / 100,
      0,
    );
    const newStatus =
      newBalance <= 0
        ? 'paid'
        : apRow.status === 'overdue'
          ? 'overdue'
          : 'partial';
    await tx.accounts_payable.update({
      where: { id: payableId },
      data: { paid_amount: newPaid, balance: newBalance, status: newStatus },
    });
  }

  async registerPayment(purchaseOrderId: number, dto: RegisterPaymentDto) {
    const po = await this.prisma.purchase_orders.findUnique({
      where: { id: purchaseOrderId },
      include: { suppliers: true, location: true },
    });
    if (!po) {
      throw new NotFoundException('Purchase order not found');
    }

    // Flujos P1.3: a governed supplier payment is not registered until its
    // request is approved; then it runs once, as the requester, with this
    // same DTO (`registerPurchaseOrderPayment` of the gate processor).
    const gate = (await operationIsGoverned(this.prisma, 'supplier_payment.register'))
      ? await enforceApproval(
          this.prisma,
          this.paymentGateInput(purchaseOrderId, po.supplier_id, dto),
        )
      : ({ status: 'free' } as const);

    const userId = RequestContextService.getUserId();

    // Atomic: validate overpay → create payment row → recalc payment_status.
    // Mirrors and backfill (Fase 3) MUST run inside the same $transaction so
    // the helper's SUM() sees the new row before committing — and so a failed
    // recompute rolls back the payment insert (no half-state on disk).
    const { payment, paymentStatus, lateDeduction } = await this.prisma.$transaction(
      async (tx) => {
        await consumeApproval(tx, gate);
        // QUI-714 — bloqueo de la orden ANTES de la guarda de sobrepago: dos
        // pagos simultáneos (o un pago y la recepción que materializa el plan)
        // se esperan uno al otro, y el segundo suma ya el pago del primero.
        // Sin el bloqueo ambos leían la misma suma y ambos confirmaban.
        await lockPurchaseOrderRow(tx, purchaseOrderId);
        // Overpay guard — runs INSIDE the tx and after the row lock, so a
        // concurrent registerPayment can't slip past the check.
        // El total también se lee con el bloqueo tomado: una edición simultánea
        // pudo bajarlo después de la primera lectura.
        const locked = await tx.purchase_orders.findUnique({
          where: { id: purchaseOrderId },
          select: { total_amount: true },
        });
        if (!locked) {
          throw new NotFoundException('Purchase order not found');
        }
        const totalAmount = Number(locked.total_amount);
        const currentAgg = await tx.purchase_order_payments.aggregate({
          where: { purchase_order_id: purchaseOrderId },
          _sum: { amount: true },
        });
        const projectedTotal =
          Number(currentAgg._sum.amount || 0) + Number(dto.amount);
        if (projectedTotal > totalAmount + 0.005) {
          throw new BadRequestException(
            'El pago excedería el monto total de la orden',
          );
        }

        const created = await tx.purchase_order_payments.create({
          data: {
            purchase_order_id: purchaseOrderId,
            amount: dto.amount,
            payment_date: new Date(dto.payment_date),
            payment_method: dto.payment_method,
            reference: dto.reference,
            notes: dto.notes,
            created_by_user_id: userId,
            source: 'po_modal',
          },
        });

        // R9 · DT-76 — retención tardía: si la compra tiene una pendiente (y
        // este pago prueba que aún hay saldo) o el contador difirió una de
        // este proveedor, se descuenta aquí. El pago sigue cancelando
        // `dto.amount` de la deuda; de caja sale `dto.amount - retención`.
        const lateDeduction: LatePaymentDeduction =
          await this.lateWithholdingService.applyOnPaymentInTx(tx, {
            organization_id: po.organization_id,
            purchase_order_id: purchaseOrderId,
            supplier_id: po.supplier_id ?? null,
            payment_id: created.id,
            payment_amount: Number(dto.amount),
          });
        if (lateDeduction.withholding_amount > 0) {
          await tx.purchase_order_payments.update({
            where: { id: created.id },
            data: { withholding_amount: lateDeduction.withholding_amount },
          });
        }

        // QUI-714 — el pago se reparte entre las cuotas del plan (una o
        // varias elegidas, abono parcial, sobrante a la siguiente, sin cuota
        // → las más antiguas) en la MISMA transacción. Reemplaza al marcado
        // de QUI-647, que daba por pagada la cuota fuera cual fuera el monto.
        const touchedSchedules = await applyPaymentToPoSchedulesInTx(
          tx,
          purchaseOrderId,
          created.id,
          Number(dto.amount),
          this.requestedScheduleAllocations(dto),
        );

        // FASE 3 — PUENTE PO→AP: si la OC ya tiene una CxP, espejar el pago
        // hacia ap_payments (source='po_bridge') y bajar balance/paid_amount.
        // El espejo NO emite ap.payment_registered (no doble caja contable).
        // Esta llamada requiere el AccountsPayableService — se hace vía tx
        // compartido para no romper la atomicidad. La búsqueda de la CxP y
        // el espejo se ejecutan dentro del mismo $transaction.
        const ap = await findOrderPayable(tx, purchaseOrderId);
        if (ap && touchedSchedules.length > 0) {
          // QUI-714 (D3) — la cuota de CxP dice lo mismo que la de la OC.
          await syncApSchedulesFromPoInTx(tx, ap.id, touchedSchedules);
        }
        if (ap) {
          await this.mirrorPaymentToPayableInTx(tx, purchaseOrderId, ap.id, {
            payment_id: created.id,
            amount: Number(dto.amount),
            payment_date: created.payment_date,
            payment_method: dto.payment_method,
            reference: dto.reference,
            notes: dto.notes,
            user_id: userId ?? undefined,
          });
        }

        const status = await this.recalculatePaymentStatus(purchaseOrderId, tx);
        await tx.purchase_orders.update({
          where: { id: purchaseOrderId },
          data: { payment_status: status as any },
        });

        // Flujos P1.1: supplier_payment.registered in the same transaction
        await recordTriggerEvent(tx, 'supplier_payment.registered', {
          store_id: po.location?.store_id ?? RequestContextService.getStoreId(),
          payment_id: created.id,
          purchase_order_id: purchaseOrderId,
          supplier_id: po.supplier_id,
          amount: created.amount,
          payment_method: created.payment_method,
        });

        return { payment: created, paymentStatus: status, lateDeduction };
      },
    );

    // Audit log
    try {
      await this.auditService.logCustom(
        userId ?? 0,
        'PO_PAYMENT_REGISTERED',
        'purchase_orders',
        {
          amount: dto.amount,
          method: dto.payment_method,
          payment_id: payment.id,
          ...(lateDeduction.withholding_amount > 0
            ? {
                late_withholding_amount: lateDeduction.withholding_amount,
                late_withholding_ids: lateDeduction.late_withholding_ids,
              }
            : {}),
        },
        purchaseOrderId,
      );
    } catch (error) {
      this.logger.error(
        `Failed to log audit for PO payment #${purchaseOrderId}: ${error.message}`,
      );
    }

    if (LateWithholdingService.touched(lateDeduction)) {
      await this.lateWithholdingService.auditPaymentDeduction(lateDeduction, {
        purchase_order_id: purchaseOrderId,
        payment_id: payment.id,
      });
    }

    // Emit event for accounting (helper compartido con create(): el EMISOR
    // resuelve `is_advance` y el snapshot proveedor/entidad; el handler
    // contable NUNCA lo detecta).
    await this.emitPurchaseOrderPaymentEvent({
      purchaseOrder: po,
      paymentId: payment.id,
      amount: Number(dto.amount),
      paymentMethod: dto.payment_method,
      userId,
      withholdingBreakdown: lateDeduction.lines,
    });

    return {
      ...payment,
      withholding_amount: lateDeduction.withholding_amount,
    };
  }

  /**
   * QUI-714 — cuotas que el cliente eligió para el pago: `allocations` o, por
   * compatibilidad con QUI-647, `payment_schedule_id` (todo el pago a esa
   * cuota). Vacío = pago sin cuota elegida (D1: van las más antiguas).
   */
  private requestedScheduleAllocations(
    dto: RegisterPaymentDto,
  ): RequestedAllocation[] {
    if (dto.allocations?.length) {
      return dto.allocations.map((a) => ({
        payment_schedule_id: Number(a.payment_schedule_id),
        amount: Number(a.amount),
      }));
    }
    if (dto.payment_schedule_id) {
      return [
        {
          payment_schedule_id: Number(dto.payment_schedule_id),
          amount: Number(dto.amount),
        },
      ];
    }
    return [];
  }

  async getPayments(purchaseOrderId: number) {
    return this.prisma.purchase_order_payments.findMany({
      where: { purchase_order_id: purchaseOrderId },
      include: {
        created_by: {
          select: {
            id: true,
            username: true,
            first_name: true,
            last_name: true,
          },
        },
        // QUI-714 — a qué cuotas del plan se aplicó cada pago.
        schedule_allocations: {
          select: { payment_schedule_id: true, amount: true },
          orderBy: { payment_schedule_id: 'asc' },
        },
      },
      orderBy: { created_at: 'desc' },
    });
  }

  /**
   * Avisa ANTES de crear la OC qué líneas «nuevas» (sin product_id) se
   * fusionarían con un producto existente o repiten un código de barras.
   *
   * Replica el orden de resolución de `create()`: primero SKU, luego código de
   * barras (ambos contra productos NO archivados de la tienda). Una línea que
   * no resuelve a un producto y repite el código de una línea anterior (que
   * tampoco resolvió) crearía un duplicado, así que se reporta aparte.
   */
  async findNewItemConflicts(dto: NewItemConflictsDto) {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      throw new BadRequestException('Store ID not found in context');
    }

    const lines = dto.items.map((item) => ({
      line_index: item.line_index,
      sku: typeof item.sku === 'string' ? item.sku.trim() : '',
      barcode: typeof item.barcode === 'string' ? item.barcode.trim() : '',
    }));
    const skus = [...new Set(lines.map((l) => l.sku).filter(Boolean))];
    const barcodes = [...new Set(lines.map((l) => l.barcode).filter(Boolean))];

    // Una sola consulta para todas las líneas; los archivados no ocupan SKU
    // ni código (índices únicos parciales), así que no cuentan.
    const orFilters: any[] = [];
    if (skus.length) orFilters.push({ sku: { in: skus } });
    if (barcodes.length) orFilters.push({ barcode: { in: barcodes } });
    const products = orFilters.length
      ? await this.prisma.products.findMany({
          where: {
            store_id: storeId,
            state: { not: 'archived' },
            OR: orFilters,
          },
          select: {
            id: true,
            name: true,
            sku: true,
            barcode: true,
            state: true,
            requires_serial_numbers: true,
          },
        })
      : [];

    const bySku = new Map<string, (typeof products)[number]>();
    const byBarcode = new Map<string, (typeof products)[number]>();
    for (const p of products) {
      if (p.sku) bySku.set(p.sku, p);
      if (p.barcode) byBarcode.set(p.barcode, p);
    }

    // Variantes: solo cuentan cuando ningún producto reclama el código (el
    // producto gana, igual que en `create()`).
    const variantFilters: any[] = [];
    if (skus.length) variantFilters.push({ sku: { in: skus } });
    if (barcodes.length) variantFilters.push({ barcode: { in: barcodes } });
    const variants = variantFilters.length
      ? await this.prisma.product_variants.findMany({
          where: {
            products: { store_id: storeId, state: { not: 'archived' } },
            OR: variantFilters,
          },
          select: {
            id: true,
            sku: true,
            barcode: true,
            product_id: true,
            products: {
              select: {
                name: true,
                sku: true,
                state: true,
                requires_serial_numbers: true,
              },
            },
          },
        })
      : [];
    const variantBySku = new Map<string, (typeof variants)[number]>();
    const variantByBarcode = new Map<string, (typeof variants)[number]>();
    for (const v of variants) {
      if (v.sku) variantBySku.set(v.sku, v);
      if (v.barcode) variantByBarcode.set(v.barcode, v);
    }

    const conflicts: Array<Record<string, unknown>> = [];
    // Código de barras -> primera línea que NO resolvió a un producto existente.
    const firstLineByBarcode = new Map<string, number>();

    for (const line of lines) {
      const bySkuMatch = line.sku ? bySku.get(line.sku) : undefined;
      const byBarcodeMatch =
        !bySkuMatch && line.barcode ? byBarcode.get(line.barcode) : undefined;
      const match = bySkuMatch ?? byBarcodeMatch;

      if (match) {
        conflicts.push({
          line_index: line.line_index,
          kind: bySkuMatch ? 'sku' : 'barcode',
          sku: line.sku || null,
          barcode: line.barcode || null,
          product_id: match.id,
          product_name: match.name,
          product_sku: match.sku,
          product_state: match.state,
          ...(match.requires_serial_numbers && { requires_serial_numbers: true }),
        });
        continue;
      }

      const variantBySkuMatch = line.sku
        ? variantBySku.get(line.sku)
        : undefined;
      const variantMatch =
        variantBySkuMatch ??
        (line.barcode ? variantByBarcode.get(line.barcode) : undefined);
      if (variantMatch) {
        conflicts.push({
          line_index: line.line_index,
          kind: variantBySkuMatch ? 'sku' : 'barcode',
          sku: line.sku || null,
          barcode: line.barcode || null,
          product_id: variantMatch.product_id,
          product_name: variantMatch.products.name,
          product_sku: variantMatch.products.sku,
          product_state: variantMatch.products.state,
          ...(variantMatch.products.requires_serial_numbers && {
            requires_serial_numbers: true,
          }),
          is_variant: true,
          product_variant_id: variantMatch.id,
          variant_sku: variantMatch.sku,
        });
        continue;
      }

      if (line.barcode) {
        const earlier = firstLineByBarcode.get(line.barcode);
        if (earlier !== undefined) {
          conflicts.push({
            line_index: line.line_index,
            kind: 'duplicate_barcode_in_order',
            barcode: line.barcode,
            duplicate_of_line_index: earlier,
          });
        } else {
          firstLineByBarcode.set(line.barcode, line.line_index);
        }
      }
    }

    return { conflicts };
  }

  /**
   * Vista previa del costo de una compra ANTES de crearla.
   *
   * CP-PURCHASE-TRANSPARENCY A.2 / A.12 / B.4 la reordenó por tres razones:
   *
   *  - **A.2 — el prorrateo se calcula sobre el LOTE, no por ítem.** Antes el
   *    bucle procesaba cada línea aislada y DECLINABA repartir el descuento de
   *    cabecera, con un comentario que reconocía que adivinar la porción
   *    mostraría un costo que `create()` no iba a persistir. Con el flete esa
   *    concesión deja de ser aceptable: si la vista previa no reparte, miente.
   *    Ahora el descuento de cabecera y el flete se reparten con los MISMOS
   *    helpers que usa `create()` (`prorateHeaderDiscount`,
   *    `resolveFreightAllocation`), así que la paridad se garantiza por
   *    contrato compartido y no por réplica aritmética.
   *  - **A.12 — las consultas salen del bucle, TODAS.** El producto, la
   *    variante, el nivel de stock, la configuración de unidad de medida y el
   *    agregado de stock con alcance se leían línea por línea. La vista previa
   *    se redispara con cada cambio de cabecera, así que su costo tiene que ser
   *    constante y no crecer con el tamaño del carrito. Hoy el bucle NO emite
   *    ninguna consulta: es aritmética sobre mapas ya resueltos. El agregado
   *    con alcance fue el último en izarse, vía
   *    `CostingService.getScopedStockAggregates` (una consulta para los N
   *    pares, más una sola resolución de la ubicación de cabecera).
   *  - **B.4 — devuelve `fiscal_explanation`.** El frontend deja de re-derivar
   *    el predicado de IVA para explicar el costo. Había cuatro réplicas del
   *    predicado en el repositorio con valores por omisión divergentes: si el
   *    paso de recepción se explica con el dato del backend y el de
   *    confirmación con el selector del frontend, dos pasos del MISMO asistente
   *    pueden contradecirse sobre la misma factura.
   */
  async getCostPreview(dto: CostPreviewDto) {
    const organizationId = RequestContextService.getOrganizationId();
    if (!organizationId) {
      throw new BadRequestException('Organization ID not found in context');
    }

    // C.7 — la vista previa aplica la MISMA regla de cabecera que la creación.
    // Un flete sin modo de imputación no se puede costear, y aceptarlo acá
    // dejaría al operador aprobar una simulación que el `POST` rechaza.
    const freightContractError = validateFreightAndTaxHeader(
      dto as {
        shipping_cost?: number;
        shipping_cost_allocation?: string;
        prices_include_tax?: boolean;
        items?: Array<{ tax_rate?: number } | null | undefined>;
      },
    );
    if (freightContractError) {
      throw new BadRequestException(freightContractError);
    }

    // ===== A.12: resoluciones de CONJUNTO, una sola vez para todo el lote =====

    // Resolve costing method via org/store precedence (mirrors receive()).
    const location = await this.prisma.inventory_locations.findUnique({
      where: { id: dto.location_id },
      select: { store_id: true },
    });
    const storeId = location?.store_id ?? RequestContextService.getStoreId();
    const costingMethod = await this.costingMethodResolver.resolveCostingMethod(
      organizationId,
      storeId ?? undefined,
    );

    // F3 preview↔persist parity: resolve the commerce's VAT responsibility ONCE
    // for this preview, using the SAME source of truth as receive(). O-48
    // responsible → IVA is descontable, EXCLUDED from cost (net). O-49
    // non-responsible → IVA is CAPITALIZED into the inventory cost. Without
    // this, the preview shows a NET cost while receive() persists a GROSS one,
    // so the modal's new_cost_per_unit diverges from the recorded cost_per_unit
    // by exactly the IVA factor (the observed 1.19 for a 19% line).
    //
    // B.1 — el resultado trae TRES estados. `responsible` gobierna la
    // aritmética; `indeterminate` y `reason` gobiernan lo que se le explica al
    // operador (ver `fiscal_explanation` al final).
    const vatOutcome = await this.resolveVatResponsibility(
      organizationId,
      storeId ?? undefined,
    );
    const vatResponsible = vatOutcome.responsible;

    const productIds = Array.from(
      new Set(dto.items.map((i) => i.product_id).filter((id) => !!id)),
    );
    const variantIds = Array.from(
      new Set(
        dto.items
          .map((i) => i.product_variant_id)
          .filter((id): id is number => !!id),
      ),
    );

    // Un solo barrido del catálogo para TODO el lote. Trae a la vez el snapshot
    // de precio para la UX de margen y la configuración de unidad de medida que
    // `applyUoMConversion` necesita: son la misma fila, leerla dos veces era
    // pagar el doble por el mismo dato.
    type PreviewProductRow = {
      id: number;
      name: string | null;
      base_price: unknown;
      profit_margin: unknown;
      price_unit_quantity: number | null;
      requires_serial_numbers: boolean | null;
      is_ingredient: boolean | null;
      purchase_to_stock_factor: unknown;
      stock_uom_id: number | null;
      purchase_uom_id: number | null;
      stock_uom: PurchaseUomLite | null;
      purchase_uom: PurchaseUomLite | null;
    };
    const productRows: PreviewProductRow[] = productIds.length
      ? await this.prisma.products.findMany({
          where: { id: { in: productIds } },
          select: {
            id: true,
            name: true,
            base_price: true,
            profit_margin: true,
            // QUI-648 — escala de publicación del precio: sin ella el margen que
            // muestra el modal mezcla el costo del milímetro con el precio del
            // metro (ver `resolvePricingAfterReceipt`).
            price_unit_quantity: true,
            // «Crear + Recibir» pide los números de serie antes de confirmar.
            requires_serial_numbers: true,
            is_ingredient: true,
            purchase_to_stock_factor: true,
            stock_uom_id: true,
            purchase_uom_id: true,
            // QUI-1017 — misma conversión que la recepción (factor del catálogo).
            ...PURCHASE_UOM_RELATIONS_SELECT,
          },
        })
      : [];
    const productById = new Map(productRows.map((p) => [p.id, p]));

    // QUI-978 — unidades capturadas en las líneas (compra = kg), en UNA
    // consulta para todo el lote. `receive()` las sella en el producto antes de
    // convertir (`syncIngredientConfigOnReceipt`), así que la vista previa
    // convierte con ellas y no con las que el producto tenga guardadas.
    const lineUomIds = Array.from(
      new Set(
        dto.items
          .flatMap((i) => [i.purchase_uom_id, i.stock_uom_id])
          .filter((v): v is number => v != null)
          .map(Number),
      ),
    );
    const lineUomById = new Map<number, PurchaseUomLite>();
    if (lineUomIds.length > 0) {
      const uomRows: Array<PurchaseUomLite & { id: number }> =
        await this.prisma.units_of_measure.findMany({
          where: { id: { in: lineUomIds } },
          select: { id: true, code: true, dimension: true, factor_to_base: true },
        });
      for (const row of uomRows) lineUomById.set(Number(row.id), row);
    }

    // Variants carry their own price_override (NOT base_price) and
    // profit_margin. We read both so the margin UX reflects the variant
    // pricing when a variant is involved.
    type PreviewVariantRow = {
      id: number;
      name: string | null;
      price_override: unknown;
      profit_margin: unknown;
    };
    const variantRows: PreviewVariantRow[] = variantIds.length
      ? await this.prisma.product_variants.findMany({
          where: { id: { in: variantIds } },
          select: {
            id: true,
            name: true,
            price_override: true,
            profit_margin: true,
          },
        })
      : [];
    const variantById = new Map(variantRows.map((v) => [v.id, v]));

    // Snapshot por ubicación (solo para mostrar). NO alimenta el CPP: eso sale
    // de `getScopedStockAggregate`.
    type PreviewStockRow = {
      product_id: number;
      product_variant_id: number | null;
      quantity_on_hand: unknown;
      cost_per_unit: unknown;
    };
    const stockRows: PreviewStockRow[] = productIds.length
      ? await this.prisma.stock_levels.findMany({
          where: {
            location_id: dto.location_id,
            product_id: { in: productIds },
          },
          select: {
            product_id: true,
            product_variant_id: true,
            quantity_on_hand: true,
            cost_per_unit: true,
          },
        })
      : [];
    const stockKey = (productId: number, variantId: number | null) =>
      `${productId}:${variantId ?? 'base'}`;
    const stockByKey = new Map(
      stockRows.map((s) => [
        stockKey(s.product_id, s.product_variant_id ?? null),
        s,
      ]),
    );

    // A.12 (cierre) — el agregado de stock con alcance, que era la ÚLTIMA
    // lectura que quedaba dentro del bucle, también sale de él.
    //
    // Es el número que gobierna la vista previa: `global_stock` decide si la
    // compra es una reactivación y `global_cost_per_unit` es la base del CPP
    // que el modal muestra. Se leía una vez por renglón, y cada lectura traía
    // además su propia resolución de ubicación (`inventory_locations` +
    // alcance operativo): una orden de 30 líneas pagaba ~60-90 consultas en un
    // endpoint que se redispara con cada tecla del encabezado. Ahora es UNA
    // consulta para todo el lote, más la resolución de ubicación una sola vez
    // —la ubicación receptora es de la CABECERA, no de la línea.
    //
    // La aritmética no cambia: `getScopedStockAggregates` es la implementación
    // canónica y `getScopedStockAggregate` (el que usa `receive()` dentro de su
    // transacción) delega en ella, así que vista previa y recepción siguen
    // emitiendo la MISMA consulta sobre el MISMO universo — el contrato A.0.
    const scopedAggregates = await this.costingService.getScopedStockAggregates(
      {
        keys: dto.items.map((i) => ({
          product_id: i.product_id,
          variant_id: i.product_variant_id ?? null,
        })),
        location_id: dto.location_id,
      },
    );

    // ===== A.2: el prorrateo se resuelve sobre el LOTE, antes del bucle =====

    // QUI-661 — el descuento de cabecera se reparte con el MISMO helper que
    // `create()`. Antes la vista previa lo ignoraba y mostraba un costo que la
    // orden nunca iba a tener.
    const headerShares = this.prorateHeaderDiscount(
      dto.items,
      Number(dto.discount_amount || 0),
    );

    // F1 IVA lifecycle: derive the NET cost from the entered (possibly gross)
    // unit_cost + tax_rate + effective include-tax mode. The NET is the cost
    // basis for CPP/FIFO — mirrors what create/receive persist.
    const derivedByLine = dto.items.map((item, index) =>
      this.resolveLineTaxes(
        {
          unit_cost: item.unit_cost,
          quantity: item.quantity,
          tax_rate: item.tax_rate,
          tax_type: item.tax_type,
          prices_include_tax: item.prices_include_tax,
          discount_percentage: item.discount_percentage,
          discount_amount: item.discount_amount,
          taxes: (item as { taxes?: Array<any> }).taxes,
        },
        dto,
        headerShares[index],
      ),
    );

    const quantitiesPerLine = dto.items.map((i) => Number(i.quantity ?? 0));
    const netPerLine = derivedByLine.map((d) => d.net_total);

    // C.2 — mismo reparto de flete que `create()`. La base es el neto después
    // de descuentos y el residuo va a la última línea, así que la suma de
    // porciones es EXACTAMENTE el flete de la cabecera.
    const freight = this.resolveFreightAllocation({
      shippingCost: Number(dto.shipping_cost || 0),
      requested: dto.shipping_cost_allocation,
      netPerLine,
      quantities: quantitiesPerLine,
      context: `getCostPreview() ubicación ${dto.location_id}`,
    });
    const freightCapitalized = freight.applied === 'prorate';

    const items: Array<{
      product_id: number;
      product_variant_id: number | null;
      product_name: string;
      variant_name?: string;
      current_stock: number;
      current_cost_per_unit: number;
      global_stock: number;
      global_cost_per_unit: number;
      new_stock: number;
      new_cost_per_unit: number;
      incoming_quantity: number;
      incoming_cost: number;
      // F1 IVA lifecycle preview parity (frontend mirrors the purchase-line-taxes kernel):
      incoming_gross_cost: number;
      unit_price_net: number;
      incoming_tax_per_unit: number;
      incoming_tax_amount: number;
      /** QUI-855 — impuestos resueltos por el kernel (mismas filas que persistiría create). */
      taxes: Array<{
        tax_type: string;
        tax_name: string | null;
        calc_mode: string;
        rate: number | null;
        fixed_amount_per_unit: number | null;
        base_mode: string;
        sequence: number;
        is_inclusive: boolean;
        add_to_cost: boolean;
        taxable_amount: number;
        tax_amount: number;
        amount_override: number | null;
      }>;
      effective_include: boolean;
      /**
       * B.4 — el desglose por línea en las MISMAS dos columnas mutuamente
       * excluyentes que `receive()` sella (`deductible_tax_amount` /
       * `capitalized_tax_amount`). Una de las dos es siempre 0.
       */
      deductible_tax_amount: number;
      capitalized_tax_amount: number;
      /** QUI-661 — descuento total aplicado (propio + porción de cabecera). */
      discount_amount: number;
      header_discount_share: number;
      /** C.2 — porción del flete de la cabecera imputada a esta línea. */
      allocated_shipping_amount: number;
      shipping_per_unit: number;
      is_reactivation: boolean;
      current_base_price: number;
      current_profit_margin: number;
      resulting_margin: number | null;
      /** El producto exige número de serie: hay que capturarlos para recibir. */
      requires_serial_numbers: boolean;
      /**
       * QUI-648 — a cuántas unidades de stock corresponde `current_base_price`.
       * `resulting_margin` ya viene medido en esta escala; el campo viaja para
       * que el modal pueda re-derivar el margen con el mismo cociente cuando el
       * operador escribe un precio a mano (hoy lo hace contra
       * `new_cost_per_unit`, que está en unidad mínima). 1 = sin escala.
       */
      price_unit_quantity: number;
    }> = [];

    for (let index = 0; index < dto.items.length; index++) {
      const item = dto.items[index];
      const product = productById.get(item.product_id);
      const stockLevel = stockByKey.get(
        stockKey(item.product_id, item.product_variant_id ?? null),
      );

      const currentStock = Number(stockLevel?.quantity_on_hand ?? 0);
      const currentCost = Number(stockLevel?.cost_per_unit ?? 0);

      // Universo de stock en alcance (organización o tienda + bodega central)
      // ya resuelto para TODO el lote antes del bucle. Acá sólo se lee la
      // entrada del par.
      //
      // Por qué ese universo es el que es: A.0 lo unificó. El agregado emite
      // una consulta CRUDA con la pertenencia de ubicación escrita en el
      // `WHERE` (`il.organization_id` siempre; bajo alcance STORE también la
      // tienda MÁS `il.store_id IS NULL`), y por eso es inmune al alcance del
      // cliente que la ejecute: la vista previa la corre por el cliente sin
      // alcance y `receive()` por su handle transaccional, y agregan EL MISMO
      // conjunto. Antes no: `StorePrismaService` sobrescribe `$transaction`
      // hacia el cliente CON alcance y `mergeScopedWhere` ANDea el filtro, así
      // que la recepción perdía la bodega central de la organización. La
      // brecha medida era del 4,8 % entre lo que el operador aprobaba y lo que
      // el sistema sellaba (producto 268: 119 unidades y 1.649.457,36 en la
      // vista previa contra 25 y 1.728.571,43 en la recepción).
      //
      // El aislamiento entre organizaciones lo da ese `WHERE`, no el cliente
      // Prisma. Ver `CostingService.getScopedStockAggregates`.
      const scoped = scopedAggregates.get(
        scopedStockKey(item.product_id, item.product_variant_id ?? null),
      ) ?? { quantity: 0, cost_per_unit: 0 };
      const globalStock = scoped.quantity;
      const globalCostPerUnit = scoped.cost_per_unit;

      const derivedTax = derivedByLine[index];
      const netUnitCost = derivedTax.unit_price_net;
      const quantity = quantitiesPerLine[index];

      // ===== F3 preview↔persist parity: mirror receive()'s unit cost EXACTLY =====
      // receive() derives the per-stock-unit cost that FIFO/CPP consumes as:
      //   costUnit = (vatResponsible ? net : net + iva) + freightPerUnit
      //   { stockQuantity, stockUnitCost } = resolveUoMConversion(qty, costUnit)
      // where ivaPerUnit == orderItem.tax_amount / quantity_ordered and
      // freightPerUnit == allocated_shipping_amount / quantity_ordered. Because
      // create() persists tax_amount = resolveLineTaxes().tax_amount (= per-unit
      // tax × quantity), allocated_shipping_amount = prorateShipping()[i] and
      // quantity_ordered = quantity, ambos cocientes son exactamente los que se
      // calculan acá.
      //
      // (1) IVA: O-48 responsible → NET; O-49 non-responsible → capitalize IVA.
      // QUI-855: `add_to_cost` rows (IBUA/ICUI style) capitalize ALWAYS, even
      // for a responsible buyer — they are cost, never deductible VAT.
      const ivaPerUnit = derivedTax.tax_amount_per_unit;
      const capitalizedPerUnit = derivedTax.capitalized_per_unit;
      // (2) Flete: solo en modo `prorate`, y en unidad de COMPRA — sumarlo
      // después de la conversión de unidad de medida lo desviaría exactamente
      // por `purchase_to_stock_factor`.
      const lineFreight = freightCapitalized ? (freight.shares[index] ?? 0) : 0;
      const freightPerUnit = quantity > 0 ? lineFreight / quantity : 0;
      const costUnit =
        (vatResponsible
          ? netUnitCost + capitalizedPerUnit
          : netUnitCost + ivaPerUnit) + freightPerUnit;

      // (3) UoM: convert the incoming purchase-unit quantity + capitalized cost
      // to MINIMUM stock units via the SAME arithmetic receive() uses. The CPP
      // must be computed in stock units because globalStock/globalCostPerUnit
      // come from stock_levels (already in stock units) — mixing a purchase-unit
      // quantity into the denominator drifts the result by the conversion
      // factor. Con factor 1 (todo el catálogo retail) el resultado es idéntico
      // al de antes.
      const {
        stockQuantity: incomingStockQty,
        stockUnitCost: incomingStockUnitCost,
      } = PurchaseOrdersService.applyUoMConversion(
        PurchaseOrdersService.withLineUoms(product, item, lineUomById),
        quantity,
        costUnit,
      );

      const newStock = globalStock + incomingStockQty;
      // D.2 (ya aterrizado) — `globalStock` NO cuenta stock de productos
      // archivados. El filtro (`p.state IS DISTINCT FROM 'archived'`) vive
      // dentro del SQL del agregado, y este `globalStock` sale precisamente de
      // ahí, así que la detección de reactivación ya no lo ve: volver a
      // comprar un producto que el operador archivó se trata como stock en
      // cero y se cotiza al costo ENTRANTE, en vez de promediarse contra las
      // existencias fantasma que el archivado dejó en `stock_levels`. Medido
      // en desarrollo: el producto 378, archivado con 20.000 unidades a 3,00,
      // hacía que una compra a 100,00 cotizara 2,03; hoy cotiza 100,00.
      const isReactivation = globalStock <= 0;

      let newCostPerUnit: number;
      if (isReactivation || costingMethod === 'fifo') {
        // Stock at zero: previous CPP is orphaned, new cost = the capitalized,
        // stock-unit receipt cost receive() would seal.
        newCostPerUnit = incomingStockUnitCost;
      } else {
        // CPP (weighted average) in STOCK units — mirrors calculateCostOnReceipt.
        newCostPerUnit =
          (globalStock * globalCostPerUnit +
            incomingStockQty * incomingStockUnitCost) /
          newStock;
      }

      // Round to 2 decimals for display
      newCostPerUnit = Math.round(newCostPerUnit * 100) / 100;

      const variant = item.product_variant_id
        ? variantById.get(item.product_variant_id)
        : undefined;
      const variantName = variant?.name || undefined;
      const variantBasePrice =
        variant?.price_override != null ? Number(variant.price_override) : null;
      const variantMargin =
        variant?.profit_margin != null ? Number(variant.profit_margin) : null;

      // Current selling price: variant override wins, otherwise product base.
      // current_profit_margin: variant margin wins, otherwise product margin.
      const currentBasePrice =
        variantBasePrice !== null
          ? variantBasePrice
          : Number(product?.base_price ?? 0);
      const currentProfitMargin =
        variantMargin !== null
          ? variantMargin
          : Number(product?.profit_margin ?? 0);

      // Resulting margin reflects what the margin will become if the operator
      // accepts the new cost without changing the base price. Null when the
      // new cost is 0 (e.g. reactivation of a previously-orphaned stock) to
      // avoid a divide-by-zero display.
      //
      // QUI-648 — se mide contra el costo llevado a la ESCALA DEL PRECIO, igual
      // que `resolvePricingAfterReceipt`: `new_cost_per_unit` es el costo de la
      // unidad mínima de stock y `current_base_price` cubre
      // `price_unit_quantity` de esas unidades. Este es el número que el modal
      // propone como margen por defecto, así que la vista previa y lo que la
      // recepción persiste tienen que salir del mismo cociente. Con escala 1
      // —todo el catálogo histórico— `costInPriceScale === newCostPerUnit` y el
      // resultado es idéntico al de antes.
      //
      // `new_cost_per_unit` NO se re-escala a propósito: es el costo que la
      // recepción sella en `stock_levels.cost_per_unit` / `products.cost_price`
      // y la paridad preview↔persist de F3 depende de que siga en unidad mínima.
      const costInPriceScale =
        newCostPerUnit * resolvePricedUnits(null, product?.price_unit_quantity);
      // Mismo techo/piso que la persistencia: el modal no debe ofrecer como
      // margen por defecto un número que la columna `Decimal(5,2)` rechazaría —
      // el operador lo aceptaba y la recepción moría con un 500 opaco.
      const rawResultingMargin =
        costInPriceScale > 0
          ? Math.round(
              ((currentBasePrice - costInPriceScale) / costInPriceScale) *
                10000,
            ) / 100
          : null;
      const resultingMargin =
        rawResultingMargin === null
          ? null
          : PurchaseOrdersService.clampProfitMargin(rawResultingMargin);

      const lineTaxTotal = Math.round(derivedTax.tax_amount * 100) / 100;

      items.push({
        product_id: item.product_id,
        product_variant_id: item.product_variant_id || null,
        product_name: product?.name || 'Producto desconocido',
        variant_name: variantName,
        current_stock: currentStock,
        current_cost_per_unit: isReactivation
          ? 0
          : Math.round(currentCost * 100) / 100,
        // QUI-1365 (R50): lo que entra sobre un negativo se suma. El costo no lo
        // pondera (`globalStock` lo excluye), pero las unidades que ve el
        // comprador sí: −10 y llegan 4 = −6.
        global_stock: globalStock + Math.min(0, currentStock),
        global_cost_per_unit: Math.round(globalCostPerUnit * 100) / 100,
        new_stock: newStock + Math.min(0, currentStock),
        new_cost_per_unit: newCostPerUnit,
        incoming_quantity: quantity,
        // incoming_cost is the NET cost basis that actually enters inventory
        // (equals the entered value when no tax applies — legacy-compatible).
        incoming_cost: Math.round(netUnitCost * 100) / 100,
        incoming_gross_cost: item.unit_cost,
        unit_price_net: Math.round(netUnitCost * 100) / 100,
        incoming_tax_per_unit:
          Math.round(derivedTax.tax_amount_per_unit * 100) / 100,
        incoming_tax_amount: lineTaxTotal,
        taxes: derivedTax.taxes.map((t) => ({
          tax_type: t.tax_type,
          tax_name: t.tax_name,
          calc_mode: t.calc_mode,
          rate: t.rate,
          fixed_amount_per_unit: t.fixed_amount_per_unit,
          base_mode: t.base_mode,
          sequence: t.sequence,
          is_inclusive: t.is_inclusive,
          add_to_cost: t.add_to_cost,
          taxable_amount: t.taxable_amount,
          tax_amount: t.tax_amount,
          amount_override: t.amount_override,
        })),
        effective_include: derivedTax.effective_include,
        // Mutuamente excluyentes, igual que las columnas que sella `receive()`.
        // QUI-855: la porción `add_to_cost` siempre capitaliza, aun con
        // responsable de IVA; solo el resto es descontable.
        deductible_tax_amount: vatResponsible
          ? Math.round(derivedTax.deductible_total * 100) / 100
          : 0,
        capitalized_tax_amount: vatResponsible
          ? Math.round(derivedTax.capitalized_total * 100) / 100
          : lineTaxTotal,
        discount_amount: Math.round(derivedTax.discount_total * 100) / 100,
        header_discount_share:
          Math.round((headerShares[index] ?? 0) * 100) / 100,
        allocated_shipping_amount: freight.shares[index] ?? 0,
        shipping_per_unit: Math.round(freightPerUnit * 100) / 100,
        is_reactivation: isReactivation,
        current_base_price: currentBasePrice,
        current_profit_margin: currentProfitMargin,
        resulting_margin: resultingMargin,
        requires_serial_numbers: product?.requires_serial_numbers === true,
        price_unit_quantity: resolvePricedUnits(
          null,
          product?.price_unit_quantity,
        ),
      });
    }

    // `vat_responsible` viaja al frontend porque sin él la vista previa no
    // puede explicar su propio número: con responsabilidad de IVA el costo que
    // entra a inventario es el NETO y el IVA es descontable (240804), mientras
    // que sin ella el IVA ya está capitalizado DENTRO de `new_cost_per_unit`.
    // Es la misma cifra en pantalla con dos significados opuestos, y el operador
    // calcula su margen sobre ella.
    //
    // B.4 — `fiscal_explanation` es el contrato ESTRUCTURADO de esa explicación:
    // distingue «declaró que no es responsable» de «no pudimos saberlo», dice
    // qué se hizo con el impuesto, lo fundamenta y —solo cuando el estado es
    // indeterminado— ofrece la acción que lo resuelve. `vat_responsible` se
    // conserva para los clientes que ya lo leen; un cliente antiguo ignora el
    // campo nuevo sin romperse.
    return {
      costing_method: toPublicCostingMethod(costingMethod),
      vat_responsible: vatResponsible,
      fiscal_explanation: this.buildFiscalExplanation(vatOutcome),
      shipping_cost: freight.total,
      // Solicitado y aplicado por separado: `prorate` degrada a `expense`
      // cuando no hay neto ni cantidad sobre la que repartir, y el operador
      // tiene que ver que su elección no se pudo honrar.
      shipping_cost_allocation_requested: freight.requested,
      shipping_cost_allocation_applied: freight.applied,
      items,
    };
  }

  /**
   * Borrado físico, reservado a borradores. Antes era un `delete()` desnudo:
   * se podía eliminar una orden recibida y con ella sus líneas, dejando el
   * stock ingresado sin documento que lo respaldara.
   */
  async remove(id: number) {
    return this.prisma.$transaction(async (tx) => {
      const order = await this.loadOrderOrFail(tx, id);
      this.assertMutable(order, 'eliminar');
      // QUI-684 — un documento soporte (vigente o anulado) es traza fiscal y
      // su FK a la orden es RESTRICT: se nombra el bloqueo antes de borrar.
      const support_document = await tx.invoices.findFirst({
        where: { purchase_order_id: id },
        select: { id: true, invoice_number: true },
      });
      if (support_document) {
        throw new VendixHttpException(
          ErrorCodes.PO_DELETE_SUPPORT_DOCUMENT_001,
          `La orden ${order.order_number} tiene el documento soporte ${support_document.invoice_number ?? `#${support_document.id}`}: no se puede eliminar. Cancélala si ya no la necesitas.`,
          {
            invoice_id: support_document.id,
            invoice_number: support_document.invoice_number,
          },
        );
      }
      // QUI-855 — la FK de las filas de impuestos a la línea es RESTRICT y la
      // línea cae en cascada con la orden: sin borrarlas antes, el delete falla.
      await tx.purchase_order_item_taxes.deleteMany({
        where: { purchase_order_items: { purchase_order_id: id } },
      });
      // QUI-714 — el vínculo pago ↔ cuota es RESTRICT hacia ambos lados y los
      // dos caen en cascada con la orden: se limpia antes, igual que arriba.
      await tx.purchase_order_payment_allocations.deleteMany({
        where: { payment: { purchase_order_id: id } },
      });
      return tx.purchase_orders.delete({
        where: { id },
      });
    });
  }

  /**
   * Canonical helper for `purchase_orders.payment_status`. Single writer.
   *
   * Sums ALL payment rows attached to the PO (primary `po_modal` + any mirror
   * from the AP↔OC bridge in Fase 3 + any advance backfill) and compares to
   * the gross `total_amount` minus what was written off (`orderPaymentStatus`,
   * shared with AP). Use inside an existing `$transaction` so the
   * SUM sees uncommitted rows in the same tx; passing the `prisma` client as
   * `tx` is what makes that work.
   *
   * Exported via `as any` on the call site to satisfy the schema enum without
   * importing the Prisma-generated enum (avoids circular enum imports in
   * downstream services that may consume this helper in Fase 3).
   */
  async recalculatePaymentStatus(
    purchaseOrderId: number,
    tx: any,
  ): Promise<'unpaid' | 'partial' | 'paid'> {
    const status = await orderPaymentStatus(tx, purchaseOrderId);
    if (!status) throw new NotFoundException('Purchase order not found');
    return status;
  }

  private static paymentStatusFor(
    paid: number,
    total: number,
  ): 'unpaid' | 'partial' | 'paid' {
    const EPS = 0.005;
    if (paid >= total - EPS) return 'paid';
    if (paid > EPS) return 'partial';
    return 'unpaid';
  }

  /**
   * QUI-647 — Configura el plan de pago de una OC ya creada (PATCH payment-plan).
   *
   * Reglas:
   *  - NO aplica a OCs recibidas completas, cerradas o anuladas. Una recibida
   *    en parte sí: su cuenta por pagar ya existe, así que el abono, la fecha y
   *    las cuotas se llevan a ella en la misma transacción (QUI-1421).
   *  - NO permite el cambio si ya existen pagos reales registrados contra la
   *    OC. Devuelve 409 en ese caso.
   *  - Aplica la matriz anti-doble-registro reusando registerAdvancePaymentInTx
   *    para abonos y materializando schedules para cuotas/fechas del saldo.
   *  - Un abono acá es un ANTICIPO con asiento: emite `purchase_order.payment`
   *    después del commit, igual que create() y registerPayment. Sin eso el
   *    abono quedaba registrado contra la OC sin contrapartida contable.
   *  - payment_status queda persistido en los dos caminos (lo escribe el
   *    helper cuando hay abono; el recálculo del final cuando no lo hay).
   */
  async configurePaymentPlan(
    id: number,
    dto: import('./dto/configure-payment-plan.dto').ConfigurePaymentPlanDto,
    userId?: number,
  ): Promise<unknown> {
    const order = await this.prisma.purchase_orders.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        total_amount: true,
        organization_id: true,
        payment_plan: true,
        // El EMISOR de `purchase_order.payment` resuelve la entidad fiscal por
        // store y el snapshot del proveedor; el handler contable nunca los
        // consulta, así que tienen que viajar en este mismo read.
        location: { select: { store_id: true } },
        suppliers: { select: { id: true, name: true, tax_id: true } },
      },
    });
    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.PO_FIND_001,
        'Orden de compra no encontrada',
      );
    }

    const assertConfigurable = async (status: string, db: any) => {
      if (['received', 'cancelled', 'closed'].includes(status)) {
        throw new VendixHttpException(
          ErrorCodes.PO_PAYMENT_006,
          `No se puede reconfigurar el plan de pago: la orden está ${status}.`,
        );
      }
      const existingPayments = await db.purchase_order_payments.findMany({
        where: { purchase_order_id: id },
        select: { id: true },
      });
      if (existingPayments.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.PO_PAYMENT_006,
          'La orden ya tiene pagos registrados; no se puede reconfigurar el plan.',
        );
      }
    };
    await assertConfigurable(order.status, this.prisma);

    const totalAmount = Number(order.total_amount);
    const plan = dto.payment_plan;
    const down = plan === 'partial' ? Number(dto.down_payment_amount ?? 0) : 0;
    const dueDate = dto.payment_due_date ?? null;
    const installments = dto.payment_installments ?? [];

    const todayLocal = localDateString(new Date(), 'America/Bogota');
    const isPast = (s: string) => s < todayLocal;

    if (plan === 'partial') {
      if (!(down > 0 && down < totalAmount)) {
        throw new VendixHttpException(
          ErrorCodes.PO_PAYMENT_002,
          `El abono ${down} debe ser mayor que 0 y menor que el total ${totalAmount}.`,
        );
      }
      if (dueDate && isPast(dueDate)) {
        throw new VendixHttpException(
          ErrorCodes.PO_PAYMENT_004,
          `La fecha de pago del saldo ${dueDate} no puede ser anterior a hoy (${todayLocal}).`,
        );
      }
    } else if (plan === 'deferred') {
      if (!dueDate || isPast(dueDate)) {
        throw new VendixHttpException(
          ErrorCodes.PO_PAYMENT_003,
          `Pago diferido requiere fecha ≥ hoy (${todayLocal}).`,
        );
      }
    } else if (plan === 'installments') {
      if (installments.length === 0) {
        throw new VendixHttpException(
          ErrorCodes.PO_PAYMENT_006,
          'Crédito con cuotas requiere al menos una cuota.',
        );
      }
      const sum = installments.reduce((s, i) => s + Number(i.amount), 0);
      // F-222: MISMO umbral que el `> 0.01` original (tolera 1 centavo), pero
      // medido en centavos enteros: `>= 2` ¢. Ver ADR-16.
      if (differsByAtLeastCents(sum, totalAmount, 2)) {
        throw new VendixHttpException(
          ErrorCodes.PO_PAYMENT_005,
          `La suma de cuotas ${sum} no coincide con el total ${totalAmount}.`,
        );
      }
      if (installments.some((i) => isPast(i.scheduled_date))) {
        throw new VendixHttpException(
          ErrorCodes.PO_PAYMENT_004,
          'Alguna cuota tiene fecha anterior a hoy.',
        );
      }
    }

    // Flujos P1.3: the advance configured here is a real supplier payment.
    // A governed one waits for its request (409 while pending); once
    // approved this same call runs once, as the requester
    // (`configurePurchaseOrderPaymentPlan` of the gate processor).
    const gate =
      plan === 'partial' &&
      down > 0 &&
      (await operationIsGoverned(this.prisma, 'supplier_payment.register'))
        ? await enforceApproval(this.prisma, {
            operation: 'supplier_payment.register',
            entity_type: 'purchase_order',
            entity_id: id,
            amount: down,
            context: {
              purchase_order_id: id,
              supplier_id: order.suppliers?.id ?? null,
              amount: down,
              payment_method: PO_ADVANCE_PAYMENT_METHOD,
            },
            request: {
              method: 'configurePurchaseOrderPaymentPlan',
              args: [id, dto],
            },
          })
        : ({ status: 'free' } as const);

    const orderId = order.id;
    const advanceRegistered = await this.prisma.$transaction(async (tx) => {
      await consumeApproval(tx, gate);
      // Se vuelve a revisar con la orden bloqueada: otra persona o pestaña pudo
      // configurar el plan, pagar o editar el total después de la primera lectura.
      await lockPurchaseOrderRow(tx as unknown as Prisma.TransactionClient, orderId);
      const locked = await tx.purchase_orders.findUniqueOrThrow({
        where: { id: orderId },
        select: { status: true, total_amount: true, payment_due_date: true },
      });
      await assertConfigurable(locked.status, tx);
      if (Number(locked.total_amount) !== totalAmount) {
        throw new VendixHttpException(
          ErrorCodes.PO_PAYMENT_006,
          'El total de la orden cambió. Actualiza la orden y vuelve a configurar el plan.',
        );
      }
      const payable = await findOrderPayable(
        tx as unknown as Prisma.TransactionClient,
        orderId,
      );
      let advance: { paymentId: number; amount: number } | null = null;

      if (payable) {
        // Bloqueada desde aquí: ni el estado ni el vencimiento pisan un castigo.
        await this.accountsPayableService.lockPayable(
          tx as unknown as Prisma.TransactionClient,
          payable.id,
        );
        await this.accountsPayableService.cancelPoSchedulesInAp(
          orderId,
          payable.id,
          tx,
        );
      }
      await tx.purchase_order_payment_schedules.deleteMany({
        where: {
          purchase_order_id: orderId,
          status: {
            in: payable ? ['planned', 'materialized', 'written_off'] : ['planned'],
          },
        },
      });

      const newDown = plan === 'partial' ? down : null;
      const newDueDate =
        plan === 'deferred' || (plan === 'partial' && dueDate) ? dueDate : null;

      await tx.purchase_orders.update({
        where: { id: orderId },
        data: {
          payment_plan: plan,
          down_payment_amount: newDown,
          payment_due_date: newDueDate ? new Date(newDueDate) : null,
        },
      });

      if (plan === 'partial' && down > 0) {
        // El abono configurado acá es un PAGO REAL, igual que el declarado al
        // crear la OC: se delega en el mismo helper para que la fila lleve
        // created_by_user_id y para que payment_status quede PERSISTIDO. El
        // asiento DR 133005 / CR 1110 lo dispara el evento que se emite
        // después del commit (ver más abajo).
        const registered = await this.registerAdvancePaymentInTx(
          tx,
          orderId,
          down,
          userId,
        );
        advance = { paymentId: registered.id, amount: down };
        if (payable) {
          await this.mirrorPaymentToPayableInTx(tx, orderId, payable.id, {
            payment_id: registered.id,
            amount: down,
            payment_date: registered.paymentDate,
            payment_method: PO_ADVANCE_PAYMENT_METHOD,
            user_id: userId,
          });
        }
        if (dueDate) {
          await tx.purchase_order_payment_schedules.create({
            data: {
              purchase_order_id: orderId,
              scheduled_date: new Date(dueDate),
              amount: new Prisma.Decimal(totalAmount).minus(down),
              status: 'planned',
            },
          });
        }
      }

      if (plan === 'installments') {
        for (const inst of installments) {
          await tx.purchase_order_payment_schedules.create({
            data: {
              purchase_order_id: orderId,
              scheduled_date: new Date(inst.scheduled_date),
              amount: new Prisma.Decimal(inst.amount),
              status: 'planned',
            },
          });
        }
      }

      if (payable) {
        await this.accountsPayableService.applyPoPlanToAp(
          {
            accounts_payable_id: payable.id,
            purchase_order_id: orderId,
            due_date: newDueDate ? new Date(newDueDate) : null,
            had_due_date: locked.payment_due_date != null,
            today: new Date(todayLocal),
          },
          tx,
        );
      }

      // registerAdvancePaymentInTx ya recalculó Y escribió payment_status en el
      // camino con abono; repetirlo acá sería recalcular dos veces sobre las
      // mismas filas. Los planes sin pago (immediate/deferred/installments) no
      // pasan por el helper, y ahí el recálculo solo servía si además se
      // persiste — antes se descartaba el retorno y el estado nunca bajaba.
      if (!advance) {
        const status = await this.recalculatePaymentStatus(orderId, tx);
        await tx.purchase_orders.update({
          where: { id: orderId },
          data: { payment_status: status as any },
        });
      }

      return advance;
    });

    // El evento contable se emite DESPUÉS del commit: el handler de
    // `purchase_order.payment` corre async y debe leer la fila de pago ya
    // persistida (misma convención que create() y registerPayment).
    if (advanceRegistered) {
      await this.emitPurchaseOrderPaymentEvent({
        purchaseOrder: order,
        paymentId: advanceRegistered.paymentId,
        amount: advanceRegistered.amount,
        paymentMethod: PO_ADVANCE_PAYMENT_METHOD,
        userId,
      });
    }

    return await this.findOne(orderId);
  }
}
