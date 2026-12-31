import { withJobOrigin } from '../../../common/queue/job-origin';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  resolveCustomerAddressSnapshot,
  toAddressSnapshotJson,
} from '../quotations/customer-address-snapshot.util';
import {
  customerDisplayName,
  resolveCustomerSnapshotName,
} from '../../../common/helpers/customer-display-name.helper';
import { AIEngineService } from '../../../ai-engine/ai-engine.service';
import {
  CreateDispatchNoteDto,
  UpdateDispatchNoteDto,
  DispatchNoteQueryDto,
  CreateFromOrderDto,
  CreateFromOrderItemDto,
  CreateFromOrdersBatchDto,
  CreateTransferDispatchDto,
  CreateReturnDispatchDto,
  CreatePurchaseReceiptDispatchDto,
  UpdateDispatchNoteAddressDto,
  UpdateDispatchNoteCourierDto,
  DeliverFromOrderDto,
} from './dto';
import { isShippingDispatchNote } from './utils/dispatch-shipping.util';
import {
  describeDispatchShortage,
  dispatchShortage,
  type DispatchShortageReason,
} from './utils/dispatch-stock-shortage.util';
import {
  ScanReceiptResult,
  ScannedReceiptItem,
  RawReceiptScan,
  RawReceiptItem,
} from './dto/scan-receipt.dto';
import {
  ReceiptScanJob,
  ReceiptScanJobStatusResult,
  ReceiptScanJobState,
} from './receipt-scan-job.interface';
import { ReceiptScanReaderService } from './receipt-scan-reader.service';
import type { AiJobProgress } from '@common/ai-scan-jobs/ai-job-monitor.service';
import {
  dispatch_note_status_enum,
  dispatch_route_status_enum,
  dispatch_note_direction_enum,
  dispatch_note_subtype_enum,
  dispatch_note_reason_enum,
  Prisma,
} from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DispatchNumberGenerator } from './utils/dispatch-number-generator';
import { projectOrderInvoiceLines } from '../invoicing/utils/order-invoice-lines.util';
import { buildCustomerReturnNoteData } from './utils/customer-return-note.builder';
import {
  NOT_ANNEXED_REPLACEMENT_WHERE,
  isAnnexedReplacementNote,
  replacementLinesChargeMoney,
} from './utils/return-replacement.util';
import {
  NOTHING_SENT,
  scaledOrderLineBase,
  shareOfOrderLine,
  withPriceScale,
  type SentLineValue,
} from './utils/order-line-value.util';
import {
  EVERY_LINE_CANCELLED_MESSAGE,
  LEFT_TO_DISPATCH_LINE_SELECT,
  LEFT_TO_DISPATCH_NOTE_SELECT,
  dispatchedUnitsByLine,
  keptUnits,
  FREE_ITEMS_ONLY_MESSAGE,
  hasOnlyFreeItems,
  isEveryLineCancelled,
  pendingOrderLines,
  unitsWithoutNote,
} from './utils/pending-order-lines.util';
import {
  partiallyDispatchedLines,
  returnedUnitsByLine,
  withReturnedUnits,
  type PartlyOut,
} from '../inventory/shared/helpers/partially-dispatched-lines.helper';
import { DispatchNoteFlowService } from './dispatch-note-flow/dispatch-note-flow.service';
import { RouteNumberGenerator } from '../dispatch-routes/utils/route-number-generator';
import { activeStopWhere } from '../dispatch-routes/utils/active-stop';
import {
  buildStopsData,
  ROUTE_TOTALS_STOP_SELECT,
  computeRouteTotals,
  RouteStopNoteInput,
  RouteStopSequenceInput,
} from '../dispatch-routes/utils/route-stop-calc';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  kitchenDispatchBlocker,
  kitchenDispatchError,
} from '../orders/order-flow/order-action-policy.util';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import {
  resolveOrderLineTaxTotal,
  roundMoney2,
  scaledNoteLineBase,
} from '../taxes/utils/final-price.util';
import {
  loadDeliverDishesPolicy,
  type DeliverDishesPolicy,
} from '../settings/utils/dispatch-kitchen-policy.util';
import { KitchenFireService } from '../kitchen-fire/kitchen-fire.service';
import { OrderHistoryService } from '../orders/order-history/order-history.service';
import {
  cleanCourierName,
  DispatchCouriersService,
} from '../dispatch-couriers/dispatch-couriers.service';
import type { DispatchNoteDeliveredEvent } from './types/dispatch-note-delivered-event.type';
import { deliverDishesInTx } from './utils/deliver-dishes.util';
import { StockValidatorService } from '../inventory/shared/services/stock-validator.service';
import { resolvePosStockScope } from '../inventory/shared/helpers/pos-stock-scope.helper';
import { mergeStoreSettingsWithDefaults } from '../settings/defaults/default-store-settings';
import { PurchaseOrdersService } from '../orders/purchase-orders/purchase-orders.service';
import { receiptStockUnits } from '../orders/purchase-orders/purchase-uom-factor.util';
import {
  VALID_SUBTYPES_BY_DIRECTION,
  VALID_REASONS_BY_SUBTYPE,
} from './types/dispatch-note-direction.type';
import { DispatchFulfillmentListener } from './listeners/dispatch-fulfillment.listener';
import { POOL_PUBLISHABLE_ORDER_STATES } from '../carrier/carrier-pool.contract';
import {
  COD_PENDING_COLLECTION_ORDER_SELECT,
  resolveCodPendingCollection,
} from './utils/cod-pending-collection.util';
import {
  emitCarrierRouteUpdated,
  type CarrierRouteNoticeRow,
} from '../dispatch-routes/utils/carrier-route-guard';
import {
  CARD_TERMINAL_DUE_ORDER_SELECT,
  CardTerminalDueOrder,
  resolveNoteCardTerminalDue,
} from '../dispatch-routes/utils/card-terminal-due';

const DISPATCH_NOTE_INCLUDE = {
  dispatch_note_items: {
    include: {
      product: true,
      product_variant: true,
      location: true,
    },
  },
  customer: {
    select: {
      id: true,
      first_name: true,
      last_name: true,
      legal_name: true,
      email: true,
      phone: true,
    },
  },
  sales_order: {
    select: {
      id: true,
      order_number: true,
      status: true,
    },
  },
  order: {
    select: {
      id: true,
      order_number: true,
      state: true,
      // QUI-1023: decides if the remisión is a shipment (courier field).
      delivery_type: true,
      shipping_tax_amount: true,
      shipping_tax_name: true,
      // «Cobrar y cerrar»: saldo contra entrega pendiente (solo lectura).
      ...COD_PENDING_COLLECTION_ORDER_SELECT,
    },
  },
  invoice: {
    select: {
      id: true,
      invoice_number: true,
      status: true,
    },
  },
  dispatch_location: {
    select: {
      id: true,
      name: true,
      code: true,
    },
  },
  created_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  confirmed_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  delivered_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  voided_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  // Reverse relation so the UI can show "asignada a planilla #N" on
  // the dispatch note detail / list. Includes the full history (released
  // stops from prior routes) plus the parent route summary.
  dispatch_route_stops: {
    orderBy: { id: 'desc' as const },
    select: {
      id: true,
      route_id: true,
      stop_sequence: true,
      status: true,
      result: true,
      route: {
        select: {
          id: true,
          route_number: true,
          route_code: true,
          status: true,
        },
      },
    },
  },
};

export interface CreateFromOrderOptions {
  /**
   * Entrega también los platos que permita el ajuste de la tienda, solo si la
   * remisión nace confirmada: un borrador los entrega al confirmarse. Lo piden
   * «Despachar», el lote y el asistente; al tomar un pedido se espera a la cocina.
   */
  deliver_dishes?: boolean;
  /** La remisión nace entregada, en la misma transacción. */
  deliver?: { courier_name?: string };
  /** Queda esperando repartidor: la orden pasa a enviada cuando él salga. */
  awaiting_carrier?: boolean;
  /**
   * Corre en la misma transacción, con la orden bloqueada y antes de crear la
   * remisión. Recibe las unidades que ella lleva y entrega sus platos en lugar de
   * este método; devuelve los tickets de cocina tocados.
   */
  with_order_locked?: (
    tx: Prisma.TransactionClient,
    units: ReadonlyMap<number, number>,
  ) => Promise<number[]>;
  /** Última remisión que vio quien llama; otra más nueva es un despacho a la vez. */
  last_note_id?: number;
}

type AttachedRouteRow = CarrierRouteNoticeRow & { status: dispatch_route_status_enum };

/** Rechazos que también recibe quien repite un despacho ya hecho. */
const ALREADY_DISPATCHED_CODES: ReadonlySet<string> = new Set([
  ErrorCodes.DSP_ORDER_STATE_001.code,
  ErrorCodes.DSP_ORDER_CONCURRENT_001.code,
  ErrorCodes.DSP_VALIDATE_005.code,
  // El primer clic ya descontó: el segundo puede no encontrar existencias.
  ErrorCodes.DISPATCH_NOTE_INSUFFICIENT_STOCK.code,
]);

const REPLAY_AFTER_MS = 30_000;

@Injectable()
export class DispatchNotesService {
  private readonly logger = new Logger(DispatchNotesService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly dispatchNumberGenerator: DispatchNumberGenerator,
    private readonly routeNumberGenerator: RouteNumberGenerator,
    private readonly eventEmitter: EventEmitter2,
    private readonly stockValidator: StockValidatorService,
    // AIEngineService is provided by the @Global() AIEngineModule. Since
    // ia-cargas F5a the receipt scan calls the model through
    // `ReceiptScanReaderService`; the parameter stays so the positional
    // constructor used across specs does not shift.
    private readonly aiEngine: AIEngineService,
    // Async receipt-scan queue (registered in DispatchNotesModule). The HTTP
    // path preprocesses + enqueues here (202 + job_id); the worker restores the
    // tenant context and runs the OCR out-of-band. See receipt-scan.processor.ts.
    @InjectQueue('receipt-scan')
    private readonly receiptScanQueue: Queue<ReceiptScanJob>,
    // Bug C — recompute orders.dispatch_fulfillment inline for the createFromOrder
    // 'draft' path, which does NOT emit an event but whose draft note already
    // counts toward the rollup. Same module provider (only depends on prisma —
    // no DI cycle).
    private readonly dispatchFulfillment: DispatchFulfillmentListener,
    // Injected for createPurchaseReceipt delegation when purchase_order_id is
    // present. Optional so the module can boot without the PurchaseOrdersModule
    // if that dependency is not wired yet (defensive — the module imports it).
    private readonly purchaseOrdersService?: PurchaseOrdersService,
    // ia-cargas F5a (#11): document side of the receipt scanner (S3 copy of
    // the upload, shared page reader). Optional and last so the positional
    // constructor used across specs keeps working.
    private readonly receiptReader?: ReceiptScanReaderService,
    // Despacho rápido. Opcionales y al final por la misma razón.
    private readonly kitchenFire?: KitchenFireService,
    private readonly orderHistory?: OrderHistoryService,
    private readonly couriers?: DispatchCouriersService,
    private readonly noteFlow?: DispatchNoteFlowService,
  ) {}

  // ───────────────────────────────────────────────────────────────────────
  // R4c — Purchase-receipt AI scanner
  // (POST /store/dispatch-notes/receipt-scan)
  // ───────────────────────────────────────────────────────────────────────

  /** Mimetypes accepted by the receipt scanner (mirrors invoice/member scanners). */
  private static readonly RECEIPT_SCAN_ALLOWED_MIMETYPES = [
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf',
  ];

  /**
   * Scan a purchase receipt / supplier invoice (image or PDF) and return
   * suggested line items + supplier, each matched (tenant-scoped) against the
   * store catalog. Does NOT persist anything.
   *
   * 1:1 mechanism calque of InvoiceScannerService / MemberBulkScannerService:
   * validate → shared page reader with 'invoice_ocr' (ia-cargas F5a) → defensive JSON
   * parse → normalize → catalog matching. Product/supplier ids are NEVER
   * invented: a match is emitted only on an exact SKU hit (variant or product)
   * or an unambiguous single name match; anything doubtful returns a null id
   * with confidence 'low'/'none'.
   *
   * NOTE (dev): with 0 rows in ai_engine_configs the AI call fails fast with
   * AI_PROVIDER_002 — expected locally; the wiring/contract is still valid.
   */
  /**
   * HTTP entrypoint (async path). Validates the upload INLINE (the controller
   * owns the multer buffer, which never survives the queue boundary), stores
   * the original in S3 and enqueues a `receipt-scan` job with its key. Returns the job id
   * immediately (the controller responds 202); the heavy OCR + catalog matching
   * runs out-of-band in `ReceiptScanProcessor` → `scanReceiptFromImage`.
   *
   * The tenant context is snapshotted HERE (store/org/user/request-id) and
   * restored inside the worker so catalog matching stays tenant-scoped.
   */
  async enqueueReceiptScan(
    file?: Express.Multer.File,
  ): Promise<{ job_id: string }> {
    this.assertValidReceiptFile(file);

    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    // ia-cargas F5a: real type by signature, then the ORIGINAL upload goes to
    // S3 and the job carries only its key (Redis no longer holds the file).
    const document = await this.requireReceiptReader().stash(file!, {
      organizationId: context?.organization_id,
      storeId: store_id,
    });

    const payload: ReceiptScanJob = {
      ...document,
      context: {
        store_id,
        organization_id: context?.organization_id,
        user_id: context?.user_id,
        // Correlation id for replay-safe downstream logic; fall back to a
        // fresh uuid so retries of THIS job replay the same id.
        request_id: context?.request_id ?? `queue-${randomUUID()}`,
      },
    };

    try {
      const job = await this.receiptScanQueue.add('scan', withJobOrigin(payload, 'http:remisiones/escanear-recibo'), {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 50 },
      });
      this.logger.log(
        `[ReceiptScan] Enqueued job ${job.id} (store_id=${store_id}, size=${file!.size}B)`,
      );
      return { job_id: job.id! };
    } catch (err: any) {
      this.logger.error(`[ReceiptScan] Failed to enqueue: ${err?.message}`);
      // Nothing will read the S3 copy: drop it (best effort).
      await this.requireReceiptReader().discard(document);
      throw new VendixHttpException(ErrorCodes.AI_QUEUE_001);
    }
  }

  /**
   * Poll a queued receipt-scan job. Returns the BullMQ lifecycle `status`, plus
   * the terminal `result` (the UNCHANGED `ScanReceiptResult`, only when
   * completed) or the `error` string (only when failed). 404 (AI_QUEUE_002)
   * when the job id is unknown or already evicted from the retention window.
   */
  async getReceiptScanJobStatus(
    jobId: string,
  ): Promise<ReceiptScanJobStatusResult> {
    const job = await this.receiptScanQueue.getJob(jobId);
    // Cross-tenant IDOR guard: BullMQ job ids are GLOBAL sequential integers on
    // a queue shared by every store, so `getJob(id)` alone lets store A read
    // store B's OCR result (supplier, NIT, amounts, catalog matches). Validate
    // the job's captured tenant against the caller's store context and return
    // the SAME 404 as an unknown/evicted job so we never leak that another
    // tenant's job exists.
    const callerStoreId = RequestContextService.getContext()?.store_id;
    if (
      !job ||
      callerStoreId == null ||
      job.data?.context?.store_id !== callerStoreId
    ) {
      throw new VendixHttpException(ErrorCodes.AI_QUEUE_002);
    }
    const status = (await job.getState()) as ReceiptScanJobState;
    return {
      status,
      result: (job.returnvalue as ScanReceiptResult | undefined) ?? undefined,
      error: job.failedReason || undefined,
    };
  }

  /**
   * @deprecated Synchronous full path — kept for internal reuse / backward
   * compatibility only. The HTTP endpoint now enqueues (see
   * `enqueueReceiptScan`). Preprocesses the upload and delegates the heavy work
   * to `scanReceiptFromImage`.
   */
  async scanReceipt(file?: Express.Multer.File): Promise<ScanReceiptResult> {
    this.assertValidReceiptFile(file);
    return this.scanReceiptFromFile({
      buffer: file!.buffer,
      mimeType: file!.mimetype,
      originalName: file!.originalname,
    });
  }

  /**
   * Jobs queued before ia-cargas F5a carried a data URI (a JPEG prepared at
   * enqueue, or the raw PDF as base64). They still work: the bytes go through
   * the same page reader as a new job.
   */
  async scanReceiptFromImage(
    dataUri: string,
    mimeType: string,
  ): Promise<ScanReceiptResult> {
    const file = await this.requireReceiptReader().load({ dataUri, mimeType });
    return this.scanReceiptFromFile(file);
  }

  /**
   * Worker-side heavy lifting (ia-cargas F5a, #11): read the receipt through
   * the shared page reader (`ReceiptScanReaderService`: native PDF text first,
   * scans and photos as images, never the raw PDF; the `invoice_ocr` answer
   * checked with a schema and repaired once), normalize it defensively and
   * match supplier/items against the store catalog (tenant-scoped). Callable
   * from the BullMQ worker (context restored via `RequestContextService.run`)
   * OR synchronously. Returns the UNCHANGED `ScanReceiptResult` contract —
   * reading notices (pages not read) join `warnings`.
   */
  async scanReceiptFromFile(
    file: { buffer: Buffer; mimeType?: string | null; originalName?: string | null },
    options: { reportProgress?: (progress: AiJobProgress) => Promise<void> } = {},
  ): Promise<ScanReceiptResult> {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    const reading = await this.requireReceiptReader().read(file, options);
    if (reading.batches > 1) {
      this.logger.log(
        `[ReceiptScan] ${reading.pages} page(s) read in ${reading.batches} batches`,
      );
    }

    let normalized: RawReceiptScan;
    try {
      normalized = this.normalizeReceiptScan(reading.data);
    } catch (err: any) {
      if (err instanceof VendixHttpException) throw err;
      this.logger.error(`[ReceiptScan] Failed to normalize AI response (${err?.message}).`);
      throw new VendixHttpException(ErrorCodes.DISPATCH_RECEIPT_SCAN_PARSE_FAIL);
    }

    if (normalized.items.length === 0) {
      throw new VendixHttpException(ErrorCodes.DISPATCH_RECEIPT_SCAN_NO_ITEMS);
    }

    const warnings: string[] = [...reading.warnings];

    // ── Supplier matching (tenant-scoped; never invents an id) ──────────────
    const supplier_id = await this.matchReceiptSupplier(
      normalized.supplier,
      warnings,
    );

    // ── Item matching (SKU exact → unambiguous name; per-item best-effort) ──
    const items: ScannedReceiptItem[] = [];
    for (const raw of normalized.items) {
      items.push(await this.matchReceiptItem(raw, warnings));
    }

    return {
      supplier_name: normalized.supplier.name,
      supplier_id,
      currency: normalized.currency,
      items,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  private assertValidReceiptFile(file?: Express.Multer.File): void {
    if (!file) {
      throw new VendixHttpException(ErrorCodes.DISPATCH_RECEIPT_SCAN_NO_FILE);
    }
    if (
      !DispatchNotesService.RECEIPT_SCAN_ALLOWED_MIMETYPES.includes(
        file.mimetype,
      )
    ) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_RECEIPT_SCAN_INVALID_FILE,
      );
    }
  }

  private requireReceiptReader(): ReceiptScanReaderService {
    if (!this.receiptReader) {
      throw new VendixHttpException(
        ErrorCodes.AI_QUEUE_001,
        'El escáner de recibos no está disponible.',
      );
    }
    return this.receiptReader;
  }

  /**
   * Normalize the raw AI JSON into RawReceiptScan. Tolerates both invoice_ocr
   * shapes: items keyed as `line_items` (canonical) or `items`; per item,
   * `description`/`name`/`product_name`, `sku`/`sku_if_visible`, `quantity`,
   * `unit_price`. Supplier tax id accepted as `tax_id` or `nit`.
   */
  private normalizeReceiptScan(parsed: any): RawReceiptScan {
    if (!parsed || typeof parsed !== 'object') {
      throw new VendixHttpException(ErrorCodes.DISPATCH_RECEIPT_SCAN_PARSE_FAIL);
    }
    const rawItems: any[] = Array.isArray(parsed.line_items)
      ? parsed.line_items
      : Array.isArray(parsed.items)
        ? parsed.items
        : [];
    const items: RawReceiptItem[] = rawItems.map((it: any) => ({
      description:
        this.toNonEmptyString(it?.description) ??
        this.toNonEmptyString(it?.name) ??
        this.toNonEmptyString(it?.product_name),
      sku:
        this.toNonEmptyString(it?.sku) ??
        this.toNonEmptyString(it?.sku_if_visible),
      quantity: this.toFiniteNumberOrNull(it?.quantity),
      unit_price: this.toFiniteNumberOrNull(it?.unit_price),
    }));
    return {
      supplier: {
        name:
          this.toNonEmptyString(parsed?.supplier?.name) ??
          this.toNonEmptyString(parsed?.supplier_name),
        tax_id:
          this.toNonEmptyString(parsed?.supplier?.tax_id) ??
          this.toNonEmptyString(parsed?.supplier?.nit) ??
          this.toNonEmptyString(parsed?.supplier_tax_id),
      },
      currency: this.toNonEmptyString(parsed?.currency),
      items,
    };
  }

  private toNonEmptyString(v: any): string | null {
    if (v == null) return null;
    const s = String(v).trim();
    return s.length > 0 ? s : null;
  }

  private toFiniteNumberOrNull(v: any): number | null {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Match the extracted supplier against the store's suppliers (tenant-scoped).
   * Tier 1: exact tax_id/NIT (separator-tolerant, case-insensitive). Tier 2:
   * exact name (case-insensitive, unambiguous). Returns the id on a confident
   * match, else null (and pushes a warning). Never throws.
   */
  private async matchReceiptSupplier(
    supplier: RawReceiptScan['supplier'],
    warnings: string[],
  ): Promise<number | null> {
    try {
      // Excluye archivados en ambos tiers: resolver un proveedor archivado
      // ataría una remisión nueva a alguien ya sacado de circulación.
      if (supplier.tax_id) {
        const normalizedTax = supplier.tax_id.replace(/[\s\-.]/g, '');
        if (normalizedTax) {
          const byTax = await this.prisma.suppliers.findFirst({
            where: {
              tax_id: { equals: normalizedTax, mode: 'insensitive' },
              state: { not: 'archived' },
            },
            select: { id: true },
          });
          if (byTax) return byTax.id;
        }
      }
      if (supplier.name) {
        const byName = await this.prisma.suppliers.findMany({
          where: {
            name: { equals: supplier.name, mode: 'insensitive' },
            state: { not: 'archived' },
          },
          select: { id: true },
          take: 2,
        });
        if (byName.length === 1) return byName[0].id;
      }
    } catch (err: any) {
      this.logger.warn(
        `[ReceiptScan] Supplier matching failed: ${err?.message}`,
      );
    }
    if (supplier.name) {
      warnings.push(
        `Proveedor "${supplier.name}" no se pudo asociar automáticamente; selecciónalo o créalo manualmente.`,
      );
    }
    return null;
  }

  /**
   * Match one extracted item against the store catalog (tenant-scoped) without
   * ever inventing an id:
   *   1. SKU exact on a product_variant → matched_variant_id + parent product,
   *      confidence 'high'.
   *   2. SKU exact on a product → matched_product_id, confidence 'high'.
   *   3. Unambiguous single name match (contains, case-insensitive, non-archived)
   *      → matched_product_id, confidence 'high'.
   *   4. Ambiguous (multiple name matches) → null id, confidence 'low'.
   *   5. No match → null id, confidence 'none'.
   */
  private async matchReceiptItem(
    raw: RawReceiptItem,
    warnings: string[],
  ): Promise<ScannedReceiptItem> {
    const product_name = raw.description ?? '';
    const base: ScannedReceiptItem = {
      product_name,
      sku: raw.sku,
      quantity: raw.quantity ?? 0,
      unit_price: raw.unit_price,
      matched_product_id: null,
      matched_variant_id: null,
      match_confidence: 'none',
    };

    try {
      // 1 + 2 — SKU exact (variant first, then product).
      if (raw.sku) {
        const variant = await this.prisma.product_variants.findFirst({
          where: {
            sku: { equals: raw.sku, mode: 'insensitive' },
            products: { state: { not: 'archived' } },
          },
          select: { id: true, product_id: true },
        });
        if (variant) {
          return {
            ...base,
            matched_product_id: variant.product_id,
            matched_variant_id: variant.id,
            match_confidence: 'high',
          };
        }
        const product = await this.prisma.products.findFirst({
          where: {
            sku: { equals: raw.sku, mode: 'insensitive' },
            state: { not: 'archived' },
          },
          select: { id: true },
        });
        if (product) {
          return {
            ...base,
            matched_product_id: product.id,
            match_confidence: 'high',
          };
        }
      }

      // 3 + 4 — name contains (unambiguous → high, ambiguous → low).
      if (product_name.trim().length > 0) {
        const byName = await this.prisma.products.findMany({
          where: {
            name: { contains: product_name.trim(), mode: 'insensitive' },
            state: { not: 'archived' },
          },
          select: { id: true },
          take: 2,
        });
        if (byName.length === 1) {
          return {
            ...base,
            matched_product_id: byName[0].id,
            match_confidence: 'high',
          };
        }
        if (byName.length > 1) {
          warnings.push(
            `"${product_name}" coincide con varios productos; selecciónalo manualmente.`,
          );
          return { ...base, match_confidence: 'low' };
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `[ReceiptScan] Item matching failed for "${product_name}": ${err?.message}`,
      );
    }

    warnings.push(
      `"${product_name || 'Ítem sin nombre'}" sin coincidencias en el catálogo.`,
    );
    return base;
  }

  /**
   * Build the delivery-address snapshot persisted on `dispatch_notes.customer_address`
   * (JSON). The PDF reads this blob in cascade (see
   * `dispatch-note-pdf.service.formatJsonAddress`), so the keys MUST be the
   * `addresses` TABLE column names (`address_line1`, `state_province`,
   * `country_code`, ...), NOT the DTO vocabulary (address_line_1 / state / country).
   *
   * Priority:
   *   1. A `shipping_address_snapshot` JSON already captured on the order — reused
   *      verbatim (it is already in column-name shape from the order flow).
   *   2. The populated shipping-address relation row — projected to the snapshot
   *      shape.
   * Returns `null` when neither source carries a non-empty address line.
   */
  private buildCustomerAddressSnapshot(
    snapshot: Prisma.JsonValue | null | undefined,
    relation:
      | {
          address_line1?: string | null;
          address_line2?: string | null;
          city?: string | null;
          state_province?: string | null;
          country_code?: string | null;
          postal_code?: string | null;
          /**
           * GPS coordinates persisted on the `addresses` table. Captured by
           * the checkout map-picker; copied into the snapshot so the carrier
           * route-map can geolocate stops without a geocoding round-trip.
           * Optional because legacy addresses may have null coords.
           */
          latitude?: number | string | null;
          longitude?: number | string | null;
        }
      | null
      | undefined,
  ): Prisma.InputJsonValue | null {
    // (1) Prefer the order's own snapshot when it actually carries a line,
    // pero inyecta lat/lng si faltan (fallback a relation).
    if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
      const s = snapshot as Record<string, unknown>;
      const line1 = s.address_line1 ?? s.line1 ?? s.address;
      if (typeof line1 === 'string' && line1.trim().length > 0) {
        return this.withCoordsFallback(s, relation);
      }
    }

    // (2) Fall back to the relation row, projected to column-name keys. Lat/Lng
    // are projected when finite — we use a NUMBER not a string (Prisma returns
    // numerics as strings by default, but the frontend `DispatchDeliveryAddress`
    // type expects `number`).
    if (relation && relation.address_line1 && relation.address_line1.trim()) {
      const lat = this.toFiniteNumber(relation.latitude);
      const lng = this.toFiniteNumber(relation.longitude);
      return {
        address_line1: relation.address_line1,
        address_line2: relation.address_line2 ?? null,
        city: relation.city ?? null,
        state_province: relation.state_province ?? null,
        country_code: relation.country_code ?? null,
        postal_code: relation.postal_code ?? null,
        ...(lat !== null ? { latitude: lat } : {}),
        ...(lng !== null ? { longitude: lng } : {}),
      };
    }

    return null;
  }

  /**
   * Shallow-mergea lat/lng de `relation` en el snapshot dict `s` si el snapshot
   * no los trae pero relation sí. Preserva todas las claves originales del snapshot.
   */
  private withCoordsFallback(
    s: Record<string, unknown>,
    relation:
      | {
          latitude?: number | string | null;
          longitude?: number | string | null;
        }
      | null
      | undefined,
  ): Prisma.InputJsonValue {
    // Si el snapshot ya tiene coords finitas, devolver intacto.
    const hasLat = this.toFiniteNumber(s.latitude as any) !== null;
    const hasLng = this.toFiniteNumber(s.longitude as any) !== null;
    if (hasLat && hasLng) {
      return s as Prisma.InputJsonValue;
    }

    // Intentar inyectar coords de relation.
    const lat = this.toFiniteNumber(relation?.latitude);
    const lng = this.toFiniteNumber(relation?.longitude);
    return {
      ...s,
      ...(lat !== null ? { latitude: lat } : {}),
      ...(lng !== null ? { longitude: lng } : {}),
    } as Prisma.InputJsonValue;
  }

  /**
   * Coerce a Prisma numeric/string to a finite `number`, or `null` if not
   * representable. Used to project optional `addresses.latitude/longitude`
   * (Prisma returns `Decimal` as string) into the JSON snapshot the carrier
   * route-map reads.
   */
  private toFiniteNumber(
    value: number | string | null | undefined,
  ): number | null {
    if (value === null || value === undefined) return null;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Round a monetary value to 2 decimals — the PERSISTENCE edge for every
   * `Decimal(12,2)` money column.
   *
   * The input DTOs accept up to 4 decimals because their authoritative source
   * (`purchase_order_items.unit_cost` / `unit_price_net`) is `Decimal(12,4)`
   * and `PurchaseOrdersService.deriveLineTax` divides gross by `(1 + rate)`
   * without rounding. Postgres would round the extra digits away on insert
   * anyway, but doing it here keeps the derived totals (line `total_price`,
   * header `subtotal_amount` / `tax_amount` / `grand_total`) consistent with
   * the values actually stored, so the header can never drift from the sum of
   * its rounded lines.
   */
  private toMoney(value: unknown): number {
    const n = Number(value ?? 0);
    if (!Number.isFinite(n)) return 0;
    return Math.round(n * 100) / 100;
  }

  /**
   * {@link toMoney} preserving "absent" semantics: `null` / `undefined` stay
   * `null` instead of collapsing to `0`. Required for optional pricing
   * overrides (`new_base_price`, `new_profit_margin`) because the
   * `dispatch_note.received` listener uses `!= null` to decide whether to
   * forward an override — a `0` would be read as a deliberate price of zero.
   */
  private toMoneyOrNull(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.round(n * 100) / 100;
  }

  /** True when the order's snapshot JSON carries a usable address line. */
  private snapshotHasAddress(
    snapshot: Prisma.JsonValue | null | undefined,
  ): boolean {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      return false;
    }
    const s = snapshot as Record<string, unknown>;
    const line1 = s.address_line1 ?? s.line1 ?? s.address;
    return typeof line1 === 'string' && line1.trim().length > 0;
  }

  /**
   * Resolve the default dispatch location for an order: the location of an
   * ACTIVE stock reservation for the order, falling back to the store's
   * `default_location_id` (via the POS stock scope helper). Returns null when
   * neither is available (caller then keeps any per-item location_id as-is).
   *
   * Es la bodega a nivel ORDEN, usada solo como último recurso: la resolución
   * fina vive en {@link resolveItemDispatchLocation}, porque la primera reserva
   * de la orden puede pertenecer a otro producto guardado en otra bodega.
   */
  private async resolveDefaultDispatchLocation(
    store_id: number,
    order_id: number,
  ): Promise<number | null> {
    // stock_reservations is relationally scoped to the store via
    // inventory_locations.store_id, so this query is already store-safe.
    const reservation = await this.prisma.stock_reservations.findFirst({
      where: {
        reserved_for_type: 'order',
        reserved_for_id: order_id,
        status: 'active',
      },
      select: { location_id: true },
      orderBy: { id: 'asc' },
    });
    if (reservation?.location_id) return reservation.location_id;
    return this.resolveStoreDispatchLocation(store_id);
  }

  /** Bodega por defecto de la tienda, o `null` si no está configurada. */
  private async resolveStoreDispatchLocation(
    store_id: number,
  ): Promise<number | null> {
    // Fallback: the store's default location via the POS stock scope helper.
    // `stores` is NOT auto-scoped by StorePrismaService → filter store_id.
    const store = await this.prisma.stores.findFirst({
      where: { id: store_id },
      select: { default_location_id: true },
    });
    if (!store) return null;
    const settingsRow = await this.prisma.store_settings.findFirst({
      where: { store_id },
      select: { settings: true },
    });
    const settings = mergeStoreSettingsWithDefaults(settingsRow?.settings);
    const scope = resolvePosStockScope(store, settings);
    return scope.mainLocationId ?? null;
  }

  /**
   * Resolve the dispatch location for ONE line (QUI-557).
   *
   * `resolveDefaultDispatchLocation` toma la primera reserva activa de la orden
   * SIN mirar de qué producto es. En una orden multi-bodega eso asignaba a todas
   * las líneas la bodega del primer producto reservado, y las demás se validaban
   * (y se despachaban) contra un almacén donde no tienen existencias.
   *
   * Precedencia, de más específica a más genérica:
   *   1. reserva activa de ESTA identidad (`product_id` + `product_variant_id`)
   *      para ESTA orden — es literalmente el stock apartado para despachar;
   *   2. bodega con más disponible para esa identidad — mismo criterio que
   *      `StockLevelManager.getDefaultLocationForProduct`;
   *   3. la bodega por defecto de la orden/tienda.
   */
  private async resolveItemDispatchLocation(
    order_id: number,
    product_id: number,
    product_variant_id: number | null,
    order_default_location_id: number | null,
  ): Promise<number | null> {
    const reservation = await this.prisma.stock_reservations.findFirst({
      where: {
        reserved_for_type: 'order',
        reserved_for_id: order_id,
        status: 'active',
        product_id,
        product_variant_id: product_variant_id ?? null,
      },
      select: { location_id: true },
      orderBy: { id: 'asc' },
    });
    if (reservation?.location_id) return reservation.location_id;

    const stockLevel = await this.prisma.stock_levels.findFirst({
      where: {
        product_id,
        product_variant_id: product_variant_id ?? null,
        quantity_available: { gt: 0 },
      },
      select: { location_id: true },
      orderBy: { quantity_available: 'desc' },
    });
    if (stockLevel?.location_id) return stockLevel.location_id;

    return order_default_location_id;
  }

  /**
   * Validate that every dispatch item has enough stock at its resolved
   * location. A remisión dispatches what is ALREADY RESERVED for this order, so
   * the units reserved for THIS order count as available on top of the live
   * `quantity_available`. Only a real shortfall (available + reserved-for-order
   * < dispatched) raises `DISPATCH_NOTE_INSUFFICIENT_STOCK`.
   *
   * QUI-557 — el error dejó de ser un "sin stock" plano. Cada ítem bloqueado
   * reporta POR QUÉ lo está, porque son situaciones operativas distintas con
   * acciones distintas:
   *
   *   - `no_stock`            → no hay existencias: hay que comprar/producir.
   *   - `reserved_by_others`  → SÍ hay existencias, pero apartadas para otras
   *                             órdenes: hay que liberar o priorizar, no comprar.
   *   - `variant_required`    → la línea no trae variante y el inventario de ese
   *                             producto se lleva por variante: hay que corregir
   *                             la línea de la orden.
   *   - `location_unresolved` → no se pudo resolver bodega de despacho: hay que
   *                             configurar la bodega por defecto de la tienda.
   *
   * Colapsar los cuatro casos en "no hay stock suficiente" fue lo que convirtió
   * QUI-557 en bloqueante: mandaba al operador a revisar el lugar equivocado.
   *
   * `location_unresolved` además CIERRA un hueco: antes la función hacía
   * `continue` cuando la bodega venía en `null`, así que las tiendas sin
   * `default_location_id` confirmaban remisiones SIN ninguna validación de
   * existencias. Despachar a ciegas es peor que bloquear con un mensaje claro.
   */
  private async validateDispatchItemsStock(
    store_id: number,
    order_id: number,
    items: Array<{
      product_id: number;
      product_variant_id: number | null;
      location_id: number | null;
      dispatched_quantity: number;
    }>,
  ): Promise<void> {
    // A POS order may have reserved a negative available balance when the
    // store explicitly permits overselling. Dispatch must honor that same
    // server-side policy; otherwise the order can be paid but never shipped.
    // Structural errors (missing location / wrong variant) remain blocking.
    const { allowOversell } = await this.stockValidator.resolveInventoryPolicy(
      store_id,
    );
    type BlockedItem = {
      product_id: number;
      product_variant_id: number | null;
      product_name: string | null;
      location_id: number | null;
      location_name: string | null;
      requested: number;
      on_hand: number;
      reserved_for_this_order: number;
      reserved_by_others: number;
      available: number;
      reason: DispatchShortageReason;
    };
    const insufficient: BlockedItem[] = [];

    for (const item of items) {
      const qty = Number(item.dispatched_quantity || 0);
      if (qty <= 0) continue;

      // Skip products that do not track inventory.
      const tracks = await this.stockValidator.doesProductTrackInventory(
        item.product_id,
        item.product_variant_id ?? undefined,
      );
      if (!tracks) continue;

      const product = await this.prisma.products.findFirst({
        where: { id: item.product_id },
        select: { name: true },
      });

      // Sin bodega no hay nada contra qué validar. Antes esto era un `continue`
      // silencioso; ahora bloquea con causa explícita.
      if (item.location_id == null) {
        insufficient.push({
          product_id: item.product_id,
          product_variant_id: item.product_variant_id ?? null,
          product_name: product?.name ?? null,
          location_id: null,
          location_name: null,
          requested: qty,
          on_hand: 0,
          reserved_for_this_order: 0,
          reserved_by_others: 0,
          available: 0,
          reason: 'location_unresolved',
        });
        continue;
      }

      const [stockLevel, location] = await Promise.all([
        this.prisma.stock_levels.findFirst({
          where: {
            product_id: item.product_id,
            product_variant_id: item.product_variant_id ?? null,
            location_id: item.location_id,
          },
          select: { quantity_on_hand: true, quantity_reserved: true },
        }),
        this.prisma.inventory_locations.findFirst({
          where: { id: item.location_id },
          select: { name: true },
        }),
      ]);

      const availability = await this.stockValidator.validateAvailability(
        item.product_id,
        item.product_variant_id ?? undefined,
        qty,
        item.location_id,
      );

      // Reserved-for-THIS-order units count as dispatchable: the remisión
      // consumes the reservation, so they are not a real shortfall.
      const reserved = await this.prisma.stock_reservations.aggregate({
        where: {
          reserved_for_type: 'order',
          reserved_for_id: order_id,
          status: 'active',
          location_id: item.location_id,
          product_id: item.product_id,
          product_variant_id: item.product_variant_id ?? null,
        },
        _sum: { quantity: true },
      });
      const reservedForOrder = Number(reserved._sum.quantity || 0);
      const effectiveAvailable = availability.available + reservedForOrder;

      if (effectiveAvailable >= qty) continue;

      const onHand = Number(stockLevel?.quantity_on_hand ?? 0);
      const reservedTotal = Number(stockLevel?.quantity_reserved ?? 0);
      const reservedByOthers = Math.max(0, reservedTotal - reservedForOrder);

      // `variant_required`: la línea viene sin variante, la identidad base no
      // tiene unidades en esa bodega y el stock que el operador ve en pantalla
      // vive en las VARIANTES del producto. Una variante no es despachable como
      // producto base, así que el arreglo es corregir la línea de la orden, no
      // comprar ni liberar inventario. Sin este caso el mensaje diría "no hay
      // existencias" frente a un producto visiblemente abastecido.
      let variantsAvailable = 0;
      if (item.product_variant_id == null && onHand <= 0) {
        const variantStock = await this.prisma.stock_levels.aggregate({
          where: {
            product_id: item.product_id,
            product_variant_id: { not: null },
            location_id: item.location_id,
          },
          _sum: { quantity_available: true },
        });
        variantsAvailable = Number(variantStock._sum.quantity_available ?? 0);
      }

      const reason = dispatchShortage({
        requested: qty,
        available: effectiveAvailable,
        on_hand: onHand,
        reserved_total: reservedTotal,
        reserved_for_order: reservedForOrder,
        is_base_line: item.product_variant_id == null,
        variants_available: variantsAvailable,
        allow_oversell: allowOversell,
      });
      if (reason === null) continue;
      if (reason === 'oversold') {
        this.logger.warn(
          `Sobreventa permitida al despachar orden ${order_id}: producto ${item.product_id}, ` +
            `variante ${item.product_variant_id ?? 'base'}, requerido ${qty}, disponible ${effectiveAvailable}`,
        );
        continue;
      }

      insufficient.push({
        product_id: item.product_id,
        product_variant_id: item.product_variant_id ?? null,
        product_name: product?.name ?? null,
        location_id: item.location_id,
        location_name: location?.name ?? null,
        requested: qty,
        on_hand: onHand,
        reserved_for_this_order: reservedForOrder,
        reserved_by_others: reservedByOthers,
        available: effectiveAvailable,
        reason,
      });
    }

    if (insufficient.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_NOTE_INSUFFICIENT_STOCK,
        undefined,
        { items: insufficient },
      );
    }
  }

  /**
   * QUI-1412 — vista previa en lote de {@link validateDispatchItemsStock}: qué
   * órdenes rechazaría `createFromOrder` por existencias, y por qué. No escribe
   * nada y hace un número fijo de consultas, sin importar cuántas órdenes haya.
   *
   * Cada orden se mira por separado, igual que al guardar: confirmar la remisión
   * de una orden no aparta existencias nuevas.
   */
  async findStockBlockers(
    orders: ReadonlyArray<{
      id: number;
      lines: ReadonlyArray<{
        product_id: number;
        product_variant_id: number | null;
        quantity: number;
      }>;
    }>,
  ): Promise<Map<number, string>> {
    const blockers = new Map<number, string>();
    const lines = orders.flatMap((order) => order.lines);
    if (lines.length === 0) return blockers;
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    const product_ids = [...new Set(lines.map((line) => line.product_id))];
    const variant_ids = [
      ...new Set(lines.flatMap((line) => line.product_variant_id ?? [])),
    ];
    const [policy, store_location_id, products, variants, levels, reservations] =
      await Promise.all([
        this.stockValidator.resolveInventoryPolicy(store_id),
        this.resolveStoreDispatchLocation(store_id),
        this.prisma.products.findMany({
          where: { id: { in: product_ids } },
          select: { id: true, name: true, track_inventory: true },
        }) as Promise<
          Array<{ id: number; name: string; track_inventory: boolean }>
        >,
        this.prisma.product_variants.findMany({
          where: { id: { in: variant_ids } },
          select: { id: true, track_inventory_override: true },
        }) as Promise<
          Array<{ id: number; track_inventory_override: boolean | null }>
        >,
        this.prisma.stock_levels.findMany({
          where: { product_id: { in: product_ids } },
          select: {
            product_id: true,
            product_variant_id: true,
            location_id: true,
            quantity_on_hand: true,
            quantity_reserved: true,
            quantity_available: true,
          },
          orderBy: { quantity_available: 'desc' },
        }) as Promise<
          Array<{
            product_id: number;
            product_variant_id: number | null;
            location_id: number;
            quantity_on_hand: number;
            quantity_reserved: number;
            quantity_available: number;
          }>
        >,
        this.prisma.stock_reservations.findMany({
          where: {
            reserved_for_type: 'order',
            reserved_for_id: { in: orders.map((order) => order.id) },
            status: 'active',
          },
          select: {
            reserved_for_id: true,
            product_id: true,
            product_variant_id: true,
            location_id: true,
            quantity: true,
          },
          orderBy: { id: 'asc' },
        }) as Promise<
          Array<{
            reserved_for_id: number;
            product_id: number;
            product_variant_id: number | null;
            location_id: number;
            quantity: number;
          }>
        >,
      ]);

    const productById = new Map(products.map((row) => [row.id, row] as const));
    const variantById = new Map(variants.map((row) => [row.id, row] as const));
    const levelsByProduct = new Map<number, typeof levels>();
    for (const level of levels) {
      const rows = levelsByProduct.get(level.product_id);
      if (rows) rows.push(level);
      else levelsByProduct.set(level.product_id, [level]);
    }
    const reservedByOrder = new Map<number, typeof reservations>();
    for (const row of reservations) {
      const rows = reservedByOrder.get(row.reserved_for_id);
      if (rows) rows.push(row);
      else reservedByOrder.set(row.reserved_for_id, [row]);
    }

    for (const order of orders) {
      const orderReserved = reservedByOrder.get(order.id) ?? [];
      const reasons = new Set<string>();
      for (const line of order.lines) {
        const product = productById.get(line.product_id);
        const variant =
          line.product_variant_id == null
            ? undefined
            : variantById.get(line.product_variant_id);
        if (
          line.quantity <= 0 ||
          !product ||
          !this.stockValidator.resolveEffectiveTracking(product, variant)
        ) {
          continue;
        }
        const productLevels = levelsByProduct.get(line.product_id) ?? [];
        const sameItem = (row: { product_id: number; product_variant_id: number | null }) =>
          row.product_id === line.product_id &&
          row.product_variant_id === line.product_variant_id;
        const reserved = orderReserved.filter(sameItem);
        const own = productLevels.filter(sameItem);
        // Misma precedencia que `resolveItemDispatchLocation`.
        const location_id =
          reserved[0]?.location_id ??
          own.find((row) => row.quantity_available > 0)?.location_id ??
          orderReserved[0]?.location_id ??
          store_location_id;
        const report = (reason: DispatchShortageReason, available: number) =>
          reasons.add(
            describeDispatchShortage(reason, {
              product_name: product.name,
              requested: line.quantity,
              available,
            }),
          );
        if (location_id == null) {
          report('location_unresolved', 0);
          continue;
        }
        const level = own.find((row) => row.location_id === location_id);
        const reserved_for_order = reserved
          .filter((row) => row.location_id === location_id)
          .reduce((sum, row) => sum + Number(row.quantity), 0);
        const available = (level?.quantity_available ?? 0) + reserved_for_order;
        const reason = dispatchShortage({
          requested: line.quantity,
          available,
          on_hand: level?.quantity_on_hand ?? 0,
          reserved_total: level?.quantity_reserved ?? 0,
          reserved_for_order,
          is_base_line: line.product_variant_id == null,
          variants_available: productLevels
            .filter(
              (row) =>
                row.product_variant_id !== null &&
                row.location_id === location_id,
            )
            .reduce((sum, row) => sum + row.quantity_available, 0),
          allow_oversell: policy.allowOversell,
        });
        if (reason && reason !== 'oversold') report(reason, available);
      }
      if (reasons.size) {
        const [first] = reasons;
        const more = reasons.size - 1;
        blockers.set(
          order.id,
          more
            ? `${first}. Y ${more} ${more === 1 ? 'producto más' : 'productos más'} sin poder despachar`
            : first,
        );
      }
    }
    return blockers;
  }

  /**
   * Validate cross-field invariants that the DTO cannot enforce on its own
   * (per vendix-validation: cross-field invariants live in the service,
   * post-lookup). Checks subtype↔direction and reason↔subtype consistency.
   */
  private validateDirectionSubtypeInvariants(
    direction: dispatch_note_direction_enum,
    subtype: dispatch_note_subtype_enum,
    reason?: dispatch_note_reason_enum | null,
  ): void {
    const validSubtypes = VALID_SUBTYPES_BY_DIRECTION[direction];
    if (!validSubtypes || !validSubtypes.includes(subtype)) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_NOTE_INVALID_SUBTYPE_FOR_DIRECTION,
        undefined,
        { direction, subtype },
      );
    }
    if (reason) {
      const validReasons = VALID_REASONS_BY_SUBTYPE[subtype];
      if (validReasons && !validReasons.includes(reason)) {
        throw new VendixHttpException(
          ErrorCodes.DISPATCH_NOTE_INVALID_SUBTYPE_FOR_DIRECTION,
          `Reason '${reason}' is not valid for subtype '${subtype}'`,
          { direction, subtype, reason },
        );
      }
    }
  }

  async create(dto: CreateDispatchNoteDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    // ── Direction/subtype/reason resolution + invariant validation ──
    // Backward-compat: when dto.direction is undefined (legacy callers),
    // default to outbound + customer_delivery (the pre-bidirectional behavior).
    const direction: dispatch_note_direction_enum =
      dto.direction ?? dispatch_note_direction_enum.outbound;
    const subtype: dispatch_note_subtype_enum =
      dto.subtype ?? dispatch_note_subtype_enum.customer_delivery;
    const reason = (dto.reason as dispatch_note_reason_enum | undefined) ?? null;

    this.validateDirectionSubtypeInvariants(direction, subtype, reason);

    // Inbound customer_return requires related_dispatch_id
    if (
      direction === dispatch_note_direction_enum.inbound &&
      subtype === dispatch_note_subtype_enum.customer_return &&
      !dto.related_dispatch_id
    ) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_NOTE_RETURN_REQUIRES_RELATED,
      );
    }

    // Inbound purchase_receipt requires supplier_id
    if (
      direction === dispatch_note_direction_enum.inbound &&
      subtype === dispatch_note_subtype_enum.purchase_receipt &&
      !dto.supplier_id
    ) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_NOTE_RECEIPT_REQUIRES_SUPPLIER,
      );
    }

    // Validate related_dispatch_id belongs to same store when present
    if (dto.related_dispatch_id) {
      const related = await this.prisma.dispatch_notes.findFirst({
        where: { id: dto.related_dispatch_id, store_id },
        select: { id: true, direction: true, subtype: true },
      });
      if (!related) {
        throw new VendixHttpException(
          ErrorCodes.DISPATCH_NOTE_RETURN_REQUIRES_RELATED,
          'The related dispatch note was not found in this store',
          { related_dispatch_id: dto.related_dispatch_id },
        );
      }
    }

    // Denormalize customer data
    const customer = await this.prisma.users.findUnique({
      where: { id: dto.customer_id },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        legal_name: true,
        document_number: true,
      },
    });

    if (!customer) {
      throw new VendixHttpException(ErrorCodes.CUST_FIND_001);
    }

    const customer_name = customerDisplayName(customer);

    // S4: ubicación del cliente elegida; se valida con el cliente scoped y el
    // snapshot se guarda en `customer_address` (mismas claves que las demás vías).
    const locationSnapshot =
      dto.customer_address_id != null
        ? await resolveCustomerAddressSnapshot(
            this.prisma,
            dto.customer_id,
            dto.customer_address_id,
          )
        : null;

    // Calculate totals from items
    const items: any[] = dto.items || [];
    const subtotal = items.reduce(
      (sum, item) =>
        sum + Number(item.unit_price || 0) * item.dispatched_quantity,
      0,
    );
    const total_discount = items.reduce(
      (sum, item) => sum + Number(item.discount_amount || 0),
      0,
    );
    const total_tax = items.reduce(
      (sum, item) => sum + Number(item.tax_amount || 0),
      0,
    );
    const grand_total = subtotal - total_discount + total_tax;

    let retries = 3;
    while (retries > 0) {
      try {
        const dispatch_number =
          await this.dispatchNumberGenerator.generateNextNumber(store_id);

        const dispatch_note = await this.prisma.dispatch_notes.create({
          data: {
            store_id,
            dispatch_number,
            status: dispatch_note_status_enum.draft,
            direction,
            subtype,
            reason,
            customer_id: dto.customer_id,
            customer_name,
            customer_tax_id: customer.document_number || null,
            ...(locationSnapshot
              ? { customer_address: toAddressSnapshotJson(locationSnapshot) }
              : {}),
            sales_order_id: dto.sales_order_id,
            dispatch_location_id: dto.dispatch_location_id,
            supplier_id: dto.supplier_id ?? null,
            related_dispatch_id: dto.related_dispatch_id ?? null,
            from_location_id: dto.from_location_id ?? null,
            to_location_id: dto.to_location_id ?? null,
            emission_date: dto.emission_date
              ? new Date(dto.emission_date)
              : new Date(),
            agreed_delivery_date: dto.agreed_delivery_date
              ? new Date(dto.agreed_delivery_date)
              : null,
            subtotal_amount: subtotal,
            discount_amount: total_discount,
            tax_amount: total_tax,
            grand_total,
            currency: dto.currency || 'COP',
            notes: dto.notes,
            internal_notes: dto.internal_notes,
            created_by_user_id: context?.user_id,
            updated_at: new Date(),
            dispatch_note_items: {
              create: items.map((item) => ({
                product_id: item.product_id,
                product_variant_id: item.product_variant_id,
                location_id: item.location_id,
                ordered_quantity: item.ordered_quantity,
                dispatched_quantity: item.dispatched_quantity,
                unit_price: item.unit_price,
                discount_amount: item.discount_amount || 0,
                tax_amount: item.tax_amount || 0,
                total_price:
                  Number(item.unit_price || 0) * item.dispatched_quantity -
                  Number(item.discount_amount || 0) +
                  Number(item.tax_amount || 0),
                lot_serial: item.lot_serial,
                sales_order_item_id: item.sales_order_item_id,
              })),
            },
          },
          include: DISPATCH_NOTE_INCLUDE,
        });

        return dispatch_note;
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          const target = error.meta?.target as string[];
          if (Array.isArray(target) && target.includes('dispatch_number')) {
            retries--;
            if (retries === 0) {
              throw new ConflictException(
                'No se pudo generar un número de remisión único después de varios intentos',
              );
            }
            continue;
          }
        }
        throw error;
      }
    }
  }

  /**
   * Create a transfer dispatch note (outbound transfer_out or inbound
   * transfer_in). Cross-store transfers are blocked in STORE operating scope
   * (per vendix-operating-scope). The stock movement is deferred:
   *   - transfer_out: the `dispatch_note.delivered` event deducts stock from
   *     the origin location (movement_type stock_out via OrderStockCommitService).
   *   - transfer_in: the `dispatch_note.received` event adds stock at the
   *     destination location (movement_type transfer via StockLevelManager).
   *
   * Decision: EMIT-OWN. We create the dispatch_note here; the actual stock
   * movement happens at state transition (delivered/received). We do NOT
   * call StockLevelManager here — the listener handles it.
   */
  async createTransfer(dto: CreateTransferDispatchDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id ?? dto.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    // Validate direction↔subtype consistency
    this.validateDirectionSubtypeInvariants(
      dto.direction as dispatch_note_direction_enum,
      dto.subtype as dispatch_note_subtype_enum,
      (dto.reason as dispatch_note_reason_enum | undefined) ?? null,
    );

    // Cross-store scope guard: in STORE operating scope, from_location and
    // to_location must belong to the same store. We check by looking up both
    // locations and verifying their store_id matches the context store_id.
    const [fromLoc, toLoc] = await Promise.all([
      this.prisma.inventory_locations.findFirst({
        where: { id: dto.from_location_id },
        select: { id: true, store_id: true },
      }),
      this.prisma.inventory_locations.findFirst({
        where: { id: dto.to_location_id },
        select: { id: true, store_id: true },
      }),
    ]);

    if (!fromLoc || !toLoc) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_NOTE_CROSS_STORE_TRANSFER_BLOCKED,
        'One or both locations were not found',
        {
          from_location_id: dto.from_location_id,
          to_location_id: dto.to_location_id,
        },
      );
    }

    if (fromLoc.store_id !== store_id || toLoc.store_id !== store_id) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_NOTE_CROSS_STORE_TRANSFER_BLOCKED,
      );
    }

    // Calculate totals from items
    const items: any[] = dto.items || [];
    const subtotal = items.reduce(
      (sum, item) =>
        sum + Number(item.unit_price || 0) * item.dispatched_quantity,
      0,
    );
    const total_discount = items.reduce(
      (sum, item) => sum + Number(item.discount_amount || 0),
      0,
    );
    const total_tax = items.reduce(
      (sum, item) => sum + Number(item.tax_amount || 0),
      0,
    );
    const grand_total = subtotal - total_discount + total_tax;

    let retries = 3;
    while (retries > 0) {
      try {
        const dispatch_number =
          await this.dispatchNumberGenerator.generateNextNumber(store_id);

        const dispatch_note = await this.prisma.dispatch_notes.create({
          data: {
            store_id,
            dispatch_number,
            status: dispatch_note_status_enum.draft,
            direction: dto.direction as dispatch_note_direction_enum,
            subtype: dto.subtype as dispatch_note_subtype_enum,
            reason: (dto.reason as dispatch_note_reason_enum | undefined) ?? null,
            // Transfers have no customer — their party is the other location
            // (from_location_id / to_location_id). customer_id is nullable for
            // non-customer flows (migration 20260715214000); leaving it null
            // avoids contaminating the operator's record and blocking its
            // deletion via the dispatch_notes_customer Restrict FK.
            customer_id: null,
            customer_name: null,
            from_location_id: dto.from_location_id,
            to_location_id: dto.to_location_id,
            dispatch_location_id:
              dto.direction === 'outbound'
                ? dto.from_location_id
                : dto.to_location_id,
            emission_date: dto.emission_date ? new Date(dto.emission_date) : new Date(),
            subtotal_amount: subtotal,
            discount_amount: total_discount,
            tax_amount: total_tax,
            grand_total,
            currency: 'COP',
            notes: dto.notes,
            internal_notes: dto.internal_notes,
            created_by_user_id: context?.user_id,
            updated_at: new Date(),
            dispatch_note_items: {
              create: items.map((item) => ({
                product_id: item.product_id,
                product_variant_id: item.product_variant_id,
                location_id:
                  item.location_id ??
                  (dto.direction === 'outbound'
                    ? dto.from_location_id
                    : dto.to_location_id),
                ordered_quantity: item.ordered_quantity,
                dispatched_quantity: item.dispatched_quantity,
                unit_price: item.unit_price ?? 0,
                discount_amount: item.discount_amount || 0,
                tax_amount: item.tax_amount || 0,
                total_price:
                  Number(item.unit_price || 0) * item.dispatched_quantity -
                  Number(item.discount_amount || 0) +
                  Number(item.tax_amount || 0),
                lot_serial: item.lot_serial,
                sales_order_item_id: item.sales_order_item_id,
              })),
            },
          },
          include: DISPATCH_NOTE_INCLUDE,
        });

        return dispatch_note;
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          const target = error.meta?.target as string[];
          if (Array.isArray(target) && target.includes('dispatch_number')) {
            retries--;
            if (retries === 0) {
              throw new ConflictException(
                'No se pudo generar un número de remisión único después de varios intentos',
              );
            }
            continue;
          }
        }
        throw error;
      }
    }
  }

  /** Lo que las remisiones vigentes de la orden ya llevan de cada línea. */
  private async loadSentLineValues(
    order_id: number,
    order_item_ids: number[],
    except_note_id?: number,
    client: Pick<Prisma.TransactionClient, 'dispatch_notes'> = this.prisma,
  ): Promise<Map<number, SentLineValue>> {
    const notes = await client.dispatch_notes.findMany({
      where: {
        order_id,
        status: { not: 'voided' },
        ...(except_note_id != null ? { id: { not: except_note_id } } : {}),
      },
      select: {
        dispatch_note_items: {
          where: { sales_order_item_id: { in: order_item_ids } },
          select: {
            sales_order_item_id: true,
            dispatched_quantity: true,
            total_price: true,
            discount_amount: true,
            tax_amount: true,
          },
        },
      },
    });
    const sent = new Map<number, SentLineValue>();
    for (const note of notes ?? []) {
      for (const item of note.dispatch_note_items) {
        if (item.sales_order_item_id == null) continue;
        const line = sent.get(item.sales_order_item_id) ?? NOTHING_SENT;
        const discount = Number(item.discount_amount ?? 0);
        const tax = Number(item.tax_amount ?? 0);
        sent.set(item.sales_order_item_id, {
          units: line.units + Number(item.dispatched_quantity ?? 0),
          notes: line.notes + 1,
          base: line.base + Number(item.total_price ?? 0) + discount - tax,
          discount: line.discount + discount,
          tax: line.tax + tax,
        });
      }
    }
    return sent;
  }

  /**
   * Base de cada línea al editar un borrador: la de la orden cuando se vende por
   * peso, volumen o docena; en lo demás, `unit_price × cantidad`.
   */
  private async editedLineBases(
    note: {
      id: number;
      order_id?: number | null;
      dispatch_note_items?: ReadonlyArray<{
        product_id: number;
        product_variant_id?: number | null;
        sales_order_item_id?: number | null;
      }>;
    },
    items: NonNullable<UpdateDispatchNoteDto['items']>,
  ): Promise<number[]> {
    const plain = items.map(
      (item) => Number(item.unit_price || 0) * item.dispatched_quantity,
    );
    if (note.order_id == null) return plain;
    // El cliente puede no reenviar el vínculo: sirve el de la línea guardada.
    const line_ids = items.map((item) => {
      if (item.sales_order_item_id != null) return item.sales_order_item_id;
      const same = (note.dispatch_note_items ?? []).filter(
        (saved) =>
          saved.product_id === item.product_id &&
          (saved.product_variant_id ?? null) === (item.product_variant_id ?? null),
      );
      return same.length === 1 ? (same[0].sales_order_item_id ?? null) : null;
    });
    const ids = [...new Set(line_ids.filter((id): id is number => id != null))];
    if (ids.length === 0) return plain;

    const order_lines = await this.prisma.order_items.findMany({
      where: { order_id: note.order_id, id: { in: ids } },
      select: {
        id: true,
        quantity: true,
        unit_price: true,
        total_price: true,
        weight: true,
        price_unit_quantity: true,
        products: { select: { price_unit_quantity: true } },
      },
    });
    const scaled = new Map<
      number,
      { base: number; ordered: number; unit_price: number }
    >();
    for (const line of order_lines) {
      const base = scaledOrderLineBase(withPriceScale(line));
      if (base == null) continue;
      scaled.set(line.id, {
        base,
        ordered: Number(line.quantity),
        unit_price: Number(line.unit_price),
      });
    }
    if (scaled.size === 0) return plain;

    const sent = await this.loadSentLineValues(note.order_id, ids, note.id);
    return items.map((item, index) => {
      const line_id = line_ids[index];
      const line = line_id != null ? scaled.get(line_id) : undefined;
      if (line_id == null || !line) return plain[index];
      // Precio cambiado a mano: el nuevo, en la misma unidad de venta.
      if (Number(item.unit_price || 0) !== line.unit_price) {
        return roundMoney2(
          (plain[index] * line.base) / (line.unit_price * line.ordered),
        );
      }
      const before = sent.get(line_id) ?? NOTHING_SENT;
      const base = shareOfOrderLine(line.base, before.base, {
        units: item.dispatched_quantity,
        ordered: line.ordered,
        sent: before,
      });
      sent.set(line_id, {
        ...before,
        units: before.units + item.dispatched_quantity,
        notes: before.notes + 1,
        base: before.base + base,
      });
      return base;
    });
  }

  /**
   * Base de una línea que se devuelve a mano, leída de la remisión original:
   * `undefined` si allá vale `unit_price × cantidad`.
   */
  private returnedLineBase(
    item: {
      product_id: number;
      product_variant_id?: number | null;
      unit_price?: number | null;
      dispatched_quantity: number;
    },
    original_lines: ReadonlyArray<{
      product_id: number;
      product_variant_id: number | null;
      dispatched_quantity: number;
      unit_price: Prisma.Decimal | null;
      discount_amount: Prisma.Decimal | null;
      tax_amount: Prisma.Decimal | null;
      total_price: Prisma.Decimal | null;
    }>,
  ): number | undefined {
    for (const line of original_lines) {
      if (
        line.product_id !== item.product_id ||
        (line.product_variant_id ?? null) !== (item.product_variant_id ?? null)
      ) {
        continue;
      }
      const base = scaledNoteLineBase({
        ...line,
        quantity: line.dispatched_quantity,
      });
      const plain = Number(line.unit_price ?? 0) * line.dispatched_quantity;
      if (base == null || !(plain > 0)) return undefined;
      return roundMoney2(
        (Number(item.unit_price || 0) * item.dispatched_quantity * base) / plain,
      );
    }
    return undefined;
  }

  /**
   * Create a customer return dispatch note (inbound, subtype customer_return).
   *
   * Decision: EMIT-OWN for the dispatch_note creation. The financial refund
   * is NOT coupled here (v1 decoupling). The stock restock happens at the
   * `dispatch_note.received` event via the listener (movement_type 'return',
   * quantity_change +qty). If the user wants a refund, it is "Reembolsar"
   * from the order detail (QUI-893 B1: the only customer refund path).
   *
   * related_dispatch_id is required and validated to exist + belong to same store.
   */
  async createReturn(dto: CreateReturnDispatchDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    // Validate direction↔subtype↔reason consistency
    this.validateDirectionSubtypeInvariants(
      dto.direction as dispatch_note_direction_enum,
      dto.subtype as dispatch_note_subtype_enum,
      dto.reason as dispatch_note_reason_enum,
    );

    // Validate related_dispatch_id exists and belongs to same store
    const related = await this.prisma.dispatch_notes.findFirst({
      where: { id: dto.related_dispatch_id, store_id },
      include: {
        dispatch_note_items: {
          select: {
            id: true,
            product_id: true,
            product_variant_id: true,
            dispatched_quantity: true,
            unit_price: true,
            discount_amount: true,
            tax_amount: true,
            total_price: true,
            location_id: true,
          },
        },
        customer: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            legal_name: true,
            document_number: true,
          },
        },
      },
    });
    if (!related) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_NOTE_RETURN_REQUIRES_RELATED,
        'The related dispatch note was not found in this store',
        { related_dispatch_id: dto.related_dispatch_id },
      );
    }

    // Denormalize customer data from the original dispatch
    const customer = related.customer;
    const customer_name = customerDisplayName(customer);

    const items: any[] = (dto.items || []).map((item) => ({
      ...item,
      line_base: this.returnedLineBase(item, related.dispatch_note_items),
    }));

    // Resolve the restock location: explicit to_location_id, or the original
    // dispatch's dispatch_location_id, or the first item's location.
    const restock_location_id =
      dto.to_location_id ??
      related.dispatch_location_id ??
      related.dispatch_note_items[0]?.location_id ??
      null;

    let retries = 3;
    while (retries > 0) {
      try {
        const dispatch_number =
          await this.dispatchNumberGenerator.generateNextNumber(store_id);

        const dispatch_note = await this.prisma.dispatch_notes.create({
          data: buildCustomerReturnNoteData({
            store_id,
            dispatch_number,
            status: dispatch_note_status_enum.draft,
            reason: dto.reason as dispatch_note_reason_enum,
            customer_id: dto.customer_id,
            customer_name,
            customer_tax_id: customer?.document_number || null,
            related_dispatch_id: dto.related_dispatch_id,
            restock_location_id,
            emission_date: dto.emission_date
              ? new Date(dto.emission_date)
              : new Date(),
            notes: dto.notes,
            internal_notes: dto.internal_notes,
            created_by_user_id: context?.user_id,
            lines: items,
          }),
          include: DISPATCH_NOTE_INCLUDE,
        });

        return dispatch_note;
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          const target = error.meta?.target as string[];
          if (Array.isArray(target) && target.includes('dispatch_number')) {
            retries--;
            if (retries === 0) {
              throw new ConflictException(
                'No se pudo generar un número de remisión único después de varios intentos',
              );
            }
            continue;
          }
        }
        throw error;
      }
    }
  }

  /**
   * Create a purchase receipt dispatch note (inbound, subtype purchase_receipt).
   *
   * Decision: DELEGATE to PurchaseOrdersService.receive when purchase_order_id
   * is present — that service handles reception records, stock-in, cost layers,
   * IVA lifecycle, and purchase order status updates. When purchase_order_id
   * is absent, EMIT-OWN: create the dispatch_note here; the `received` event
   * fires stockLevelManager.updateStock({movement_type:'stock_in', ...}).
   *
   * supplier_id is required (DTO enforces it).
   */
  async createPurchaseReceipt(dto: CreatePurchaseReceiptDispatchDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    // Validate direction↔subtype↔reason consistency
    this.validateDirectionSubtypeInvariants(
      dto.direction as dispatch_note_direction_enum,
      dto.subtype as dispatch_note_subtype_enum,
      dto.reason as dispatch_note_reason_enum,
    );

    // Order-first bridge: when purchase_order_id is present we CREATE the
    // remisión as the DOCUMENT (draft, inbound, purchase_receipt) with the PO
    // linked. We do NOT do any stock-in here — the canonical stock-in / FIFO /
    // UoM / IVA / accounting all run later, ONCE, when the remisión is received:
    // the `dispatch_note.received` listener delegates to
    // PurchaseOrdersService.receive() (the canonical engine). This keeps the PO
    // reception path as the single source of truth for stock and avoids the
    // double stock-in that a here-and-now delegation would have caused.
    let purchase_order_id: number | null = null;
    let resolved_supplier_id = dto.supplier_id;
    let po_location_id: number | null = null;
    if (dto.purchase_order_id) {
      // Validate the PO exists and is visible in this store (relationally
      // scoped through location.store_id). Pull its lines so we can validate
      // that every received line maps to a real PO line, and default the
      // destination location + supplier from the PO (the PO is authoritative).
      const purchase_order = await this.prisma.purchase_orders.findFirst({
        where: { id: dto.purchase_order_id },
        include: { purchase_order_items: true },
      });
      if (!purchase_order) {
        throw new NotFoundException(
          `Orden de compra #${dto.purchase_order_id} no encontrada`,
        );
      }

      // Validate each received line maps to a PO line — by explicit
      // purchase_order_item_id when provided, else by product_id (+ variant).
      // The received-side re-derivation (in the listener) uses the same match.
      for (const item of dto.items) {
        const poLine = item.purchase_order_item_id
          ? purchase_order.purchase_order_items.find(
              (p) => p.id === item.purchase_order_item_id,
            )
          : purchase_order.purchase_order_items.find(
              (p) =>
                p.product_id === item.product_id &&
                (p.product_variant_id ?? null) ===
                  (item.product_variant_id ?? null),
            );
        if (!poLine) {
          throw new BadRequestException(
            `El producto #${item.product_id} no pertenece a la orden de compra #${dto.purchase_order_id}`,
          );
        }
      }

      purchase_order_id = purchase_order.id;
      resolved_supplier_id = purchase_order.supplier_id ?? dto.supplier_id;
      po_location_id = purchase_order.location_id ?? null;
    }

    // Both paths create the dispatch_note here. The `received` event decides the
    // stock path (EMIT-OWN stock_in when purchase_order_id is null vs. PO.receive
    // delegation when it is set) — see dispatch-note-events.listener.ts.
    const items: any[] = dto.items || [];
    // The header money columns are `Decimal(12,2)` and are read back as the
    // document total, so they must equal the sum of the ROUNDED lines. Round
    // every contribution with the same helper the lines use (toMoney) instead
    // of accumulating the raw 4-decimal DTO values — otherwise the header
    // drifts from the sum of its own items.
    const subtotal = this.toMoney(
      items.reduce(
        (sum, item) =>
          sum + this.toMoney(item.unit_price) * item.dispatched_quantity,
        0,
      ),
    );
    const total_tax = this.toMoney(
      items.reduce((sum, item) => sum + this.toMoney(item.tax_amount), 0),
    );
    const grand_total = this.toMoney(subtotal + total_tax);

    // Resolve the receipt location. For the order-first path the PO's own
    // location is the canonical stock-in destination (PurchaseOrdersService.receive
    // uses purchaseOrder.location_id), so fall back to it for display consistency.
    const receipt_location_id =
      dto.to_location_id ??
      items[0]?.location_id ??
      po_location_id ??
      null;

    let retries = 3;
    while (retries > 0) {
      try {
        const dispatch_number =
          await this.dispatchNumberGenerator.generateNextNumber(store_id);

        const dispatch_note = await this.prisma.dispatch_notes.create({
          data: {
            store_id,
            dispatch_number,
            status: dispatch_note_status_enum.draft,
            direction: dispatch_note_direction_enum.inbound,
            subtype: dispatch_note_subtype_enum.purchase_receipt,
            reason: dto.reason as dispatch_note_reason_enum,
            // Purchase receipts have no customer — their party is the supplier
            // (supplier_id). customer_id is nullable for non-customer flows
            // (migration 20260715214000); leaving it null avoids contaminating
            // the operator's record and blocking its deletion via the
            // dispatch_notes_customer Restrict FK.
            customer_id: null,
            customer_name: null,
            supplier_id: resolved_supplier_id,
            purchase_order_id: purchase_order_id ?? undefined,
            related_dispatch_id: dto.related_dispatch_id ?? null,
            to_location_id: receipt_location_id ?? undefined,
            dispatch_location_id: receipt_location_id ?? undefined,
            emission_date: dto.emission_date ? new Date(dto.emission_date) : new Date(),
            subtotal_amount: subtotal,
            discount_amount: 0,
            tax_amount: total_tax,
            grand_total,
            currency: dto.currency ?? 'COP',
            notes: dto.notes,
            internal_notes: dto.internal_notes,
            created_by_user_id: context?.user_id,
            updated_at: new Date(),
            dispatch_note_items: {
              create: items.map((item) => ({
                product_id: item.product_id,
                product_variant_id: item.product_variant_id,
                location_id: item.location_id ?? receipt_location_id ?? undefined,
                ordered_quantity: item.ordered_quantity,
                dispatched_quantity: item.dispatched_quantity,
                // PERSISTENCE edge: the DTO accepts up to 4 decimals (its
                // source `purchase_order_items.unit_cost` is Decimal(12,4)),
                // these columns are Decimal(12,2). Round explicitly so the
                // derived total_price and the header aggregates agree with what
                // is actually stored.
                unit_price: this.toMoney(item.unit_price),
                discount_amount: this.toMoney(item.discount_amount),
                tax_amount: this.toMoney(item.tax_amount),
                total_price: this.toMoney(
                  this.toMoney(item.unit_price) * item.dispatched_quantity -
                    this.toMoney(item.discount_amount) +
                    this.toMoney(item.tax_amount),
                ),
                lot_serial: item.lot_serial,
                // Exact PO line this receipt line settles. Persisting it lets
                // `delegatePurchaseReceiptToPurchaseOrder` resolve the line
                // directly instead of re-deriving it from product + variant
                // (which cannot disambiguate two PO lines of the same product).
                // Null for non-PO receipts.
                purchase_order_item_id: item.purchase_order_item_id ?? null,
                // QUI-425 — carry the operator's per-line price/margin override
                // onto the dispatch_note_item so the `received` listener can
                // forward it to PurchaseOrdersService.receive() (PO-linked
                // receipts). Null when no override was captured — toMoneyOrNull
                // keeps the absent case as null (the listener checks `!= null`),
                // it must NOT become 0.
                new_base_price: this.toMoneyOrNull(item.new_base_price),
                new_profit_margin: this.toMoneyOrNull(item.new_profit_margin),
              })),
            },
          },
          include: DISPATCH_NOTE_INCLUDE,
        });

        return dispatch_note;
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          const target = error.meta?.target as string[];
          if (Array.isArray(target) && target.includes('dispatch_number')) {
            retries--;
            if (retries === 0) {
              throw new ConflictException(
                'No se pudo generar un número de remisión único después de varios intentos',
              );
            }
            continue;
          }
        }
        throw error;
      }
    }
  }

  /**
   * Contexto de `create_dispatch_note`: orden + renglones para replicar en el
   * preview las precondiciones de `createFromOrder` (estado, entrega
   * inmediata, dirección). Devuelve `null` en vez de lanzar para que la tool
   * conteste `{error, next_step}`. Misma proyección que la tool leía directa
   * (paso 15). Lectura pura, scopeada por tienda.
   */
  async findOrderForDispatchPlanForAgent(orderId: number): Promise<any> {
    return this.prisma.orders.findFirst({
      where: { id: orderId },
      select: {
        id: true,
        order_number: true,
        state: true,
        delivery_type: true,
        shipping_address_snapshot: true,
        shipping_address_id: true,
        order_items: {
          select: {
            id: true,
            product_id: true,
            product_name: true,
            quantity: true,
            cancelled_at: true,
          },
        },
      },
    });
  }

  /**
   * Create a dispatch note (remisión) straight from an order, optionally
   * confirming it and/or attaching it to a route — all in ONE atomic
   * transaction. This is the "atajo de despacho COD" shortcut: a single call
   * can create the remisión, leave it confirmed, and either drop it on an
   * existing hot route or spin up a brand-new route with driver/vehicle/
   * assistants and the remisión as its first stop.
   *
   * Atomicity: the remisión and the route/stop writes share one `$transaction`,
   * so a failure on the route side rolls back the remisión too. Side effects
   * that must run AFTER the data is durable (the `dispatch_note.confirmed`
   * event that reserves stock) are emitted post-commit.
   */
  async createFromOrder(
    order_id: number,
    dto: CreateFromOrderDto,
    options: CreateFromOrderOptions = {},
  ) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const user_id = context?.user_id;

    // Resolve and validate the target status up front so we fail fast with the
    // correct code before touching the DB.
    const target_status: 'draft' | 'confirmed' = options.deliver
      ? 'confirmed'
      : (dto.target_status ?? 'draft');
    if (target_status !== 'draft' && target_status !== 'confirmed') {
      throw new VendixHttpException(ErrorCodes.DSP_ORDER_TARGET_STATUS_001);
    }

    // Validate the route_assignment shape (DTO already guards required fields
    // per mode, but we re-assert here to throw the domain code, not a 422).
    const assignment_mode = dto.route_assignment?.mode ?? 'none';
    if (assignment_mode === 'existing' && !dto.route_assignment?.route_id) {
      throw new VendixHttpException(ErrorCodes.DSP_ROUTE_ASSIGN_001);
    }
    if (assignment_mode === 'new' && !dto.route_assignment?.new_route) {
      throw new VendixHttpException(ErrorCodes.DSP_ROUTE_ASSIGN_001);
    }

    // QUI-1460 — última remisión ANTES de leer la orden: dentro de la
    // transacción, otra más nueva significa que alguien despachó a la vez.
    const last_note = await this.prisma.dispatch_notes.findFirst({
      where: { order_id },
      orderBy: { id: 'desc' },
      select: { id: true },
    });

    // Fetch the order with items (store-scoped via StorePrismaService).
    // Includes the shipping address (snapshot JSON + populated relation) so we
    // can validate it exists and snapshot it on the remisión.
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      include: {
        // H3 fix: the kitchen hand-off guard below needs to know whether
        // THIS store is currently a restaurant before requiring a
        // never-fired prepared line to reach the kitchen.
        stores: { select: { industries: true } },
        order_items: {
          include: {
            products: { select: { product_type: true, price_unit_quantity: true } },
            kitchen_ticket_items: {
              select: { status: true }, orderBy: { id: 'desc' }, take: 1,
            },
            // Tarifa y cuota de la línea: el descuento de la orden se reparte
            // con ellas (QUI-1376).
            order_item_taxes: true,
          },
        },
        users: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            legal_name: true,
            document_number: true,
          },
        },
        addresses_orders_shipping_address_idToaddresses: {
          select: {
            address_line1: true,
            address_line2: true,
            city: true,
            state_province: true,
            country_code: true,
            postal_code: true,
            // Captured by the checkout map-picker; copied into the snapshot
            // so the carrier route-map can geolocate stops without a
            // geocoding round-trip. See `buildCustomerAddressSnapshot`.
            latitude: true,
            longitude: true,
          },
        },
      },
    });

    if (!order) {
      throw new VendixHttpException(ErrorCodes.DSP_ORDER_FIND_001);
    }

    // Explicit partial dispatch may contain only ordinary direct-delivery
    // lines while a dish is still in KDS. The quick-accept/full-order path
    // must wait for every prepared line's kitchen hand-off. Never let a
    // retail line in a mixed order turn the implicit ALL into a KDS bypass.
    const requestedItemIds = Array.isArray(dto.items) && dto.items.length > 0
      ? new Set(dto.items.map((item) => item.order_item_id))
      : null;
    const kitchenCandidates = requestedItemIds
      ? order.order_items.filter((item) => requestedItemIds.has(item.id))
      : order.order_items;
    // H3 fix: only require the kitchen hand-off when the store is CURRENTLY
    // a restaurant — a store that dropped the industry but kept legacy
    // prepared/skip_kds:false catalog rows must still be able to remisionar
    // those orders. A line with a real (fired) ticket keeps blocking
    // regardless of the flag; a `cancelled` ticket blocks with its own
    // explanatory message instead of the generic one.
    //
    // Despacho rápido: el camino «Despachar» (`deliver_dishes`) entrega él mismo
    // los platos que permita el ajuste de la tienda. Aquí se avisa temprano; la
    // transacción lo vuelve a comprobar con las filas bloqueadas.
    const isRestaurant = storeIsRestaurant((order as any).stores?.industries);
    const dishes_policy: DeliverDishesPolicy =
      options.deliver_dishes &&
      kitchenCandidates.some((item) => item.kitchen_ticket_items?.length > 0)
        ? await loadDeliverDishesPolicy(this.prisma, store_id)
        : 'off';
    const kitchenBlocker = kitchenDispatchBlocker(kitchenCandidates, {
      isRestaurant,
      deliverDishes: dishes_policy,
    });
    if (kitchenBlocker) throw kitchenDispatchError(kitchenBlocker, dishes_policy);

    // A dispatch note (remisión) only makes sense for orders that are being
    // fulfilled. `processing` is the canonical state (stock reserved, goods
    // ready to leave). `pending_payment` is admitted for the COD shortcut: the
    // courier collects on delivery, so the order may not be paid yet.
    if (order.state !== 'processing' && order.state !== 'pending_payment') {
      throw new VendixHttpException(
        ErrorCodes.DSP_ORDER_STATE_001,
        `La orden #${order_id} está en estado "${order.state}". Para generar la remisión debe estar en "processing" o "pending_payment". Revise el estado de la orden antes de despacharla.`,
      );
    }

    // Direct-delivery orders hand the goods over immediately at the counter;
    // they do not go through the remisión + recaudo cycle.
    if (order.delivery_type === 'direct_delivery') {
      throw new VendixHttpException(
        ErrorCodes.DSP_ORDER_DELIVERY_001,
        `La orden #${order_id} tiene tipo de entrega "${order.delivery_type}", que se entrega en el acto y no requiere remisión. Si necesita envío, corrija el tipo de entrega antes de despacharla.`,
      );
    }

    // Envío por asignar (checkout por WhatsApp sin ubicación): sin método no
    // hay con qué despachar ni qué cobrar de envío. Primero se asigna.
    if (order.delivery_type === 'other' && order.shipping_method_id == null) {
      throw new VendixHttpException(ErrorCodes.ORD_SHIP_REQUIRED_001);
    }

    // Delivery address gate: a remisión needs a place to deliver. The address
    // comes from the order's snapshot JSON or its populated shipping-address
    // relation. Without either we cannot generate the remisión.
    const orderShippingRelation =
      order.addresses_orders_shipping_address_idToaddresses;
    const customer_address_snapshot = this.buildCustomerAddressSnapshot(
      order.shipping_address_snapshot,
      orderShippingRelation,
    );
    // Excepción pickup (recogida en tienda): no hay dirección de entrega porque
    // el cliente retira el pedido en el mostrador. La remisión documenta el
    // handover + el registro de seriales, así que NO exigimos dirección. En ese
    // caso customer_address_snapshot queda null y más abajo se persiste como
    // Prisma.JsonNull. Para cualquier otro delivery_type (p.ej. home_delivery)
    // la dirección sigue siendo obligatoria.
    if (
      order.delivery_type !== 'pickup' &&
      !this.snapshotHasAddress(order.shipping_address_snapshot) &&
      !customer_address_snapshot
    ) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_NOTE_NO_SHIPPING_ADDRESS,
      );
    }

    const customer_name = order.users
      ? customerDisplayName(order.users)
      : order.customer_alias?.trim() || '';

    // Resolve the default dispatch location: the active reservation's location
    // for this order, falling back to the store default. Used when an item
    // omits its own location_id.
    const default_location_id = await this.resolveDefaultDispatchLocation(
      store_id,
      order_id,
    );

    // Resolve which lines to dispatch. Two contracts:
    //  - EXPLICIT: `dto.items` provided → dispatch exactly those lines (unchanged).
    //  - QUICK-ACCEPT: `dto.items` omitted/empty → dispatch ALL pending units
    //    of the lines that are not cancelled (`pendingOrderLines`).
    //    Per order line the pending = units not refunded − Σ dispatched_quantity
    //    over the NON-VOIDED remisiones matched by `sales_order_item_id` (same
    //    accounting as getByOrder() and recomputeOrderFulfillment). Lines with
    //    pending ≤ 0 are skipped. If nothing is pending (order fully dispatched)
    //    we raise DSP_ORDER_STATE_001 (400) — the batch caller turns this into a
    //    per-order 'failed' result instead of a 500.
    const hasExplicitItems =
      Array.isArray(dto.items) && dto.items.length > 0;

    let effective_items: CreateFromOrderItemDto[];
    if (hasExplicitItems) {
      effective_items = dto.items;
    } else {
      const existingNotes = await this.prisma.dispatch_notes.findMany({
        where: { order_id, status: { not: 'voided' } },
        select: {
          id: true,
          status: true,
          direction: true,
          dispatch_note_items: {
            select: {
              sales_order_item_id: true,
              dispatched_quantity: true,
            },
          },
        },
      });
      effective_items = pendingOrderLines(
        order.order_items,
        dispatchedUnitsByLine(
          await withReturnedUnits(this.prisma, order_id, existingNotes),
        ),
      ).map(
        (line) =>
          ({
            order_item_id: line.id,
            dispatched_quantity: line.pending,
          }) as CreateFromOrderItemDto,
      );
      if (effective_items.length === 0) {
        // Nothing left to dispatch — every line cancelled or already remitida.
        throw new VendixHttpException(
          ErrorCodes.DSP_ORDER_STATE_001,
          isEveryLineCancelled(order.order_items)
            ? `La orden #${order_id} no se puede remitir. ${EVERY_LINE_CANCELLED_MESSAGE}.`
            : hasOnlyFreeItems(order.order_items)
              ? `La orden #${order_id} no se puede remitir. ${FREE_ITEMS_ONLY_MESSAGE}.`
              : `La orden #${order_id} no tiene unidades pendientes por remitir. Revise las remisiones existentes antes de intentar crear otra.`,
        );
      }
    }

    // QUI-1376 — el descuento de la orden viaja en la remisión, repartido entre
    // sus líneas como en la factura: sin él, el conductor veía por cobrar más de
    // lo que debe el cliente y una devolución descontaba el precio sin rebaja.
    // Si no se puede repartir, la remisión sale como siempre.
    const order_lines = order.order_items.map((oi) => withPriceScale(oi));
    const sold_lines = order_lines.filter((oi: any) => !oi.cancelled_at);
    const discounted =
      Number(order.discount_amount || 0) > 0
        ? projectOrderInvoiceLines(sold_lines, order.discount_amount)
        : null;
    const line_values = new Map<number, { discount: number; tax: number }>();
    if (discounted && !discounted.error) {
      sold_lines.forEach((oi: any, index: number) => {
        const line = discounted.lines[index];
        line_values.set(oi.id, {
          discount: Number(line.discount),
          tax: Number(line.tax_total),
        });
      });
    }

    // Lo ya remitido de cada línea: la última remisión toma el resto del valor,
    // del descuento y del impuesto, así juntas valen lo mismo que la orden.
    const sent = await this.loadSentLineValues(
      order_id,
      effective_items.map((item) => item.order_item_id),
    );

    // Build items from order items
    const dispatch_items: any[] = [];
    let subtotal = 0;
    for (const dto_item of effective_items) {
      const order_item = order_lines.find(
        (oi: any) => oi.id === dto_item.order_item_id,
      );

      if (!order_item) {
        throw new VendixHttpException(ErrorCodes.DSP_ORDER_ITEM_001);
      }
      if (order_item.product_id === null) {
        throw new VendixHttpException(
          ErrorCodes.DSP_ORDER_ITEM_001,
          `«${order_item.product_name}» es un ítem libre y no va en una remisión. Quítalo y vuelve a despachar.`,
        );
      }

      // Bodega POR LÍNEA (QUI-557): la reserva de ESTE producto manda sobre la
      // bodega genérica de la orden, que en órdenes multi-bodega apuntaba al
      // almacén del primer producto reservado y hacía fallar a los demás.
      const resolved_location_id =
        dto_item.location_id ??
        (await this.resolveItemDispatchLocation(
          order_id,
          order_item.product_id,
          order_item.product_variant_id ?? null,
          default_location_id,
        ));

      // Impuesto de LÍNEA prorrateado (hallazgo 1a, CP-post-QUI-832):
      // `tax_amount_item` es por unidad (ADR-10) y persistirlo tal cual
      // subdeclara el impuesto cuando la cantidad despachada supera 1. Se lee
      // el impuesto de la línea COMPLETA con el helper canónico y se prorratea
      // por lo despachado frente a lo ordenado.
      const lineValue = line_values.get(order_item.id);
      const lineTaxTotal =
        lineValue?.tax ?? resolveOrderLineTaxTotal(order_item);
      const orderQuantity = Number(order_item.quantity) || 0;
      const dispatchedQuantity = Number(dto_item.dispatched_quantity) || 0;
      // Guarda de división por cero: si la cantidad ordenada es 0 o inválida,
      // se toma el impuesto de línea completo (factor completo).
      const before = sent.get(order_item.id) ?? NOTHING_SENT;
      const share = (line_total: number, already: number): number =>
        shareOfOrderLine(line_total, already, {
          units: dispatchedQuantity,
          ordered: orderQuantity,
          sent: before,
        });
      const proratedTax =
        orderQuantity > 0
          ? share(lineTaxTotal, before.tax)
          : roundMoney2(lineTaxTotal);
      const lineDiscount =
        lineValue && orderQuantity > 0 ? share(lineValue.discount, before.discount) : 0;
      // Por peso, volumen o docena el precio no es el de la unidad despachada:
      // la línea vale su parte de la orden.
      const scaledBase = scaledOrderLineBase(order_item);
      const lineBase =
        scaledBase != null
          ? share(scaledBase, before.base)
          : Number(order_item.unit_price || 0) * dto_item.dispatched_quantity;
      subtotal += lineBase;
      sent.set(order_item.id, {
        units: before.units + dispatchedQuantity,
        notes: before.notes + 1,
        base: before.base + lineBase,
        discount: before.discount + lineDiscount,
        tax: before.tax + proratedTax,
      });

      dispatch_items.push({
        product_id: order_item.product_id,
        product_variant_id: order_item.product_variant_id,
        // Linkage exacto al renglón de la orden (ref 2026-06-25). Lo persiste
        // también el create standalone; aquí faltaba y rompía el cálculo de
        // "cantidad pendiente" por ítem en getByOrder() (riesgo de doble
        // despacho silencioso). La columna sales_order_item_id ya existe.
        sales_order_item_id: order_item.id,
        location_id: resolved_location_id,
        ordered_quantity: order_item.quantity,
        dispatched_quantity: dto_item.dispatched_quantity,
        unit_price: order_item.unit_price,
        discount_amount: lineDiscount,
        tax_amount: proratedTax,
        total_price: roundMoney2(lineBase - lineDiscount + proratedTax),
        lot_serial: dto_item.lot_serial,
      });
    }

    // Stock gate only for lines whose inventory is still pending. An item
    // delivered individually already consumed its reservation and marked
    // `inventory_committed`; a prepared dish consumed its ingredients when it
    // was fired. Revalidating either against TODAY's availability falsely
    // blocks the remisión after a legitimate handoff (especially when the
    // store explicitly allowed overselling), even though the delivery commit
    // below is claim-once and will not consume those lines again.
    // Una línea que otra remisión sacó solo en parte sí descuenta lo que falta.
    const committed_lines = order.order_items
      .filter(
        (line) =>
          line.inventory_committed &&
          !line.inventory_consumed_at_fire &&
          dispatch_items.some((item) => item.sales_order_item_id === line.id),
      )
      .map((line) => line.id);
    const partly_out =
      committed_lines.length > 0
        ? await partiallyDispatchedLines(this.prisma.withoutScope(), {
            order_id,
            line_ids: committed_lines,
          })
        : new Map<number, PartlyOut>();
    const stockPendingItems = dispatch_items.filter((item) => {
      const source = order.order_items.find(
        (line) => line.id === item.sales_order_item_id,
      );
      return (
        !source?.inventory_consumed_at_fire &&
        (!source?.inventory_committed || partly_out.has(source.id))
      );
    });
    await this.validateDispatchItemsStock(store_id, order_id, stockPendingItems);

    const total_discount = dispatch_items.reduce(
      (sum, item) => sum + Number(item.discount_amount || 0),
      0,
    );
    const total_tax = dispatch_items.reduce(
      (sum, item) => sum + Number(item.tax_amount || 0),
      0,
    );
    // Flete que paga el cliente en la orden. Debe sumarse al grand_total para
    // que el recaudo COD de la ruta cobre el total real (mercancía + flete);
    // sin él el repartidor recaudaba `orden - flete`.
    const shipping_cost = Number(order.shipping_cost || 0);
    const grand_total = subtotal - total_discount + total_tax + shipping_cost;

    // Pending balance on the order means the courier must collect on delivery.
    const needs_collection = Number(order.remaining_balance) > 0;

    // When target_status === 'confirmed' we create the note already in the
    // `confirmed` state (the valid draft -> confirmed transition) and stamp the
    // confirmation audit fields, so the result mirrors what the flow service
    // would produce — without a second round-trip outside the transaction.
    const is_confirmed = target_status === 'confirmed';

    // Everything below is one all-or-nothing transaction.
    // QUI-660 r4: route row updated by `attachToExistingRoute`, kept to notify
    // its carrier only AFTER the commit (a rolled-back tx emits nothing).
    let attached_route = null as AttachedRouteRow | null;
    let kitchen_ticket_ids: number[] = [];
    const dispatch_note = await this.prisma.$transaction(async (tx) => {
      await this.assertNotDispatchedMeanwhile(tx, {
        order_id,
        store_id,
        last_note_id: options.last_note_id ?? last_note?.id ?? 0,
      });
      await this.assertWithinPending(tx, order, effective_items);
      // Un borrador no toca la cocina: sus platos se entregan al confirmarlo.
      const units = new Map<number, number>();
      for (const { order_item_id: id, dispatched_quantity } of effective_items) {
        units.set(id, (units.get(id) ?? 0) + Number(dispatched_quantity));
      }
      if (options.with_order_locked) {
        kitchen_ticket_ids = await options.with_order_locked(tx, units);
      } else if (is_confirmed && dishes_policy !== 'off') {
        kitchen_ticket_ids = await deliverDishesInTx(
          tx,
          {
            order_id,
            store_id,
            organization_id: context?.organization_id ?? null,
            user_id: user_id ?? null,
            units,
            isRestaurant,
            policy: dishes_policy,
          },
          this.orderHistory,
        );
      }
      const dispatch_number =
        await this.dispatchNumberGenerator.generateNextNumber(store_id);

      const created_note = await tx.dispatch_notes.create({
        data: {
          store_id,
          dispatch_number,
          status: options.deliver
            ? dispatch_note_status_enum.delivered
            : is_confirmed
              ? dispatch_note_status_enum.confirmed
              : dispatch_note_status_enum.draft,
          // Bidirectional fields — default to outbound/customer_delivery for
          // backward compat (createFromOrder is the COD shortcut, always outbound).
          direction: (dto.direction as dispatch_note_direction_enum | undefined) ??
            dispatch_note_direction_enum.outbound,
          subtype: (dto.subtype as dispatch_note_subtype_enum | undefined) ??
            dispatch_note_subtype_enum.customer_delivery,
          reason: (dto.reason as dispatch_note_reason_enum | undefined) ?? null,
          customer_id: order.customer_id,
          customer_name,
          customer_tax_id: order.users?.document_number || null,
          // Delivery-address snapshot read by the remisión PDF in cascade.
          customer_address: customer_address_snapshot ?? Prisma.JsonNull,
          order_id,
          needs_collection,
          supplier_id: dto.supplier_id ?? null,
          related_dispatch_id: dto.related_dispatch_id ?? null,
          from_location_id: dto.from_location_id ?? null,
          to_location_id: dto.to_location_id ?? null,
          // Surface the resolved warehouse on the remisión so the frontend can
          // display it (reservation location → store default fallback).
          dispatch_location_id: dto.dispatch_location_id ?? default_location_id,
          emission_date: new Date(),
          agreed_delivery_date: dto.agreed_delivery_date
            ? new Date(dto.agreed_delivery_date)
            : null,
          subtotal_amount: subtotal,
          discount_amount: total_discount,
          tax_amount: total_tax,
          shipping_cost,
          grand_total,
          currency: order.currency || 'COP',
          notes: dto.notes,
          created_by_user_id: user_id,
          ...(is_confirmed && {
            confirmed_by_user_id: user_id,
            confirmed_at: new Date(),
          }),
          // Mismos campos que sella `DispatchNoteFlowService.deliver`.
          ...(options.deliver && {
            delivered_by_user_id: user_id,
            delivered_at: new Date(),
            actual_delivery_date: new Date(),
            courier_name: cleanCourierName(options.deliver.courier_name) || null,
          }),
          updated_at: new Date(),
          dispatch_note_items: {
            create: dispatch_items,
          },
        },
        include: DISPATCH_NOTE_INCLUDE,
      });

      // ── Route assignment (optional) ──────────────────────────────────────
      if (assignment_mode === 'existing') {
        attached_route = await this.attachToExistingRoute(
          tx,
          store_id,
          dto.route_assignment!.route_id!,
          created_note.id,
        );
      } else if (assignment_mode === 'new') {
        await this.createRouteWithFirstStop(
          tx,
          store_id,
          user_id,
          dto.route_assignment!.new_route!,
          created_note.id,
        );
      }

      return created_note;
    });

    // QUI-660 r4: a stop added to an existing panel route reaches its carrier
    // (same notice as DispatchRoutesService.addStops). The helper skips pool
    // routes, routes without an internal driver and the driver acting himself.
    if (attached_route) {
      emitCarrierRouteUpdated(
        this.eventEmitter,
        store_id,
        attached_route,
        'stops_added',
      );
    }

    // POST-COMMIT side effects. The confirmed event triggers the stock
    // listener; its double-stock guard keys off `order_id`, so order-linked
    // notes (like this one) do NOT re-reserve stock.
    if (is_confirmed) {
      this.eventEmitter.emit('dispatch_note.confirmed', {
        dispatch_note_id: dispatch_note.id,
        dispatch_number: dispatch_note.dispatch_number,
        store_id: dispatch_note.store_id,
        sales_order_id: dispatch_note.sales_order_id,
        order_id: dispatch_note.order_id,
      });
    }
    if (options.deliver) {
      this.emitDelivered(dispatch_note);
      await this.couriers?.recordUse(store_id, options.deliver.courier_name);
    }
    // Nunca lanza: el tablero abierto se pone al día.
    for (const ticket_id of kitchen_ticket_ids) {
      await this.kitchenFire?.emitTicketUpdatedEvent(ticket_id);
    }

    // Bug C — recompute orders.dispatch_fulfillment inline. The DEFAULT 'draft'
    // path emits NO event, yet its non-voided draft note already counts in the
    // rollup (status <> 'voided'), so the column must be refreshed here or the
    // order keeps showing as despachable. Awaited so the value is fresh the
    // moment this call returns (the confirmed path also fires the event listener
    // — the recompute is idempotent, so the overlap is harmless). Isolated: a
    // failure must not fail an already-committed remisión.
    if (dispatch_note.order_id) {
      try {
        await this.dispatchFulfillment.recomputeOrderFulfillment(
          dispatch_note.order_id,
          dispatch_note.store_id,
        );
      } catch (err: any) {
        this.logger.error(
          `[createFromOrder] Failed to recompute dispatch_fulfillment for order #${dispatch_note.order_id}: ${err?.message}`,
        );
      }
    }

    // La misma regla que al confirmar un borrador: enviada solo si con ella sale
    // todo lo que faltaba. Entregada, su propio evento pone la orden al día.
    // En una ruta que ya salió no hay a quién esperar: su salida ya pasó.
    const on_road =
      attached_route?.status === 'dispatched' || attached_route?.status === 'in_transit';
    if (is_confirmed && !options.deliver && (!options.awaiting_carrier || on_road)) {
      await this.noteFlow?.shipOrderSentInFull(dispatch_note);
    }

    return dispatch_note;
  }

  /**
   * «Entrega completa» en una sola operación: entrega los platos, crea la
   * remisión con todo lo pendiente y la deja entregada. Todo o nada.
   *
   * Repetir la llamada (doble clic, respuesta perdida) devuelve la remisión que
   * ya quedó, con `already_dispatched: true`, y no crea otra.
   */
  async deliverFromOrder(order_id: number, dto: DeliverFromOrderDto) {
    try {
      const note = await this.createFromOrder(
        order_id,
        { route_assignment: { mode: 'none' }, items: [] },
        { deliver_dishes: true, deliver: { courier_name: dto.courier_name } },
      );
      return { ...note, already_dispatched: false };
    } catch (error) {
      if (
        !(error instanceof VendixHttpException) ||
        !ALREADY_DISPATCHED_CODES.has(error.errorCode)
      ) {
        throw error;
      }
      const done = await this.findCompletedDelivery(order_id);
      if (!done) throw error;
      return { ...done, already_dispatched: true };
    }
  }

  /**
   * Última remisión entregada de una orden a la que ya no le falta nada. Con todo
   * remitido pero alguna remisión sin entregar, la mercancía sigue en la tienda:
   * se dice cuál en vez de dar la orden por entregada.
   */
  private async findCompletedDelivery(order_id: number) {
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      select: {
        state: true,
        order_items: {
          select: {
            id: true,
            product_id: true,
            quantity: true,
            refunded_qty: true,
            cancelled_at: true,
          },
        },
      },
    });
    if (!order || order.state === 'cancelled' || order.state === 'refunded') return null;
    const notes = await this.prisma.dispatch_notes.findMany({
      where: {
        order_id,
        status: { not: 'voided' },
        direction: 'outbound',
        ...NOT_ANNEXED_REPLACEMENT_WHERE,
      },
      include: DISPATCH_NOTE_INCLUDE,
      orderBy: { id: 'desc' },
    });
    const [last] = notes;
    if (!last) return null;
    const current = await withReturnedUnits(this.prisma, order_id, notes);
    if (pendingOrderLines(order.order_items, dispatchedUnitsByLine(current)).length > 0) {
      return null;
    }
    const waiting = notes.filter(
      (note) => note.status !== 'delivered' && note.status !== 'invoiced',
    );
    if (waiting.length > 0) {
      const numbers = waiting.map((note) => note.dispatch_number).join(', ');
      throw new VendixHttpException(
        ErrorCodes.DSP_ORDER_STATE_001,
        waiting.length === 1
          ? `Tiene una remisión sin entregar: ${numbers}. Entrégala o anúlala.`
          : `Tiene remisiones sin entregar: ${numbers}. Entrégalas o anúlalas.`,
        { order_id, dispatch_note_ids: waiting.map((note) => note.id) },
      );
    }
    // La remisión se guardó pero sus efectos (inventario, costo, estado de la
    // orden) corren después, por evento. Si la orden no avanzó pasado un rato,
    // el servidor se detuvo en medio: se repite el aviso. `replayed` hace que
    // no se descuente dos veces. La espera evita correr a la par del original
    // en un doble clic.
    const stuck =
      last.status === 'delivered' &&
      (order.state === 'processing' || order.state === 'pending_payment') &&
      last.delivered_at != null &&
      Date.now() - last.delivered_at.getTime() > REPLAY_AFTER_MS;
    if (stuck) this.emitDelivered(last, true);
    return last;
  }

  private emitDelivered(
    note: Pick<
      DispatchNoteDeliveredEvent,
      'dispatch_number' | 'store_id' | 'sales_order_id' | 'order_id'
    > & { id: number },
    replayed = false,
  ): void {
    const event: DispatchNoteDeliveredEvent = {
      dispatch_note_id: note.id,
      dispatch_number: note.dispatch_number,
      store_id: note.store_id,
      sales_order_id: note.sales_order_id,
      order_id: note.order_id,
      origin: 'dispatch_note_flow',
      ...(replayed && { replayed }),
    };
    this.eventEmitter.emit('dispatch_note.delivered', event);
  }

  /**
   * QUI-1460 — doble toque o dos personas a la vez: una sola remisión. Las
   * validaciones de `createFromOrder` leen fuera de la transacción; aquí se
   * bloquea la orden y se comprueba que nadie la despachó mientras tanto. Un
   * segundo despacho hecho DESPUÉS (entrega parcial) no se toca.
   */
  private async assertNotDispatchedMeanwhile(
    tx: Prisma.TransactionClient,
    scope: { order_id: number; store_id: number; last_note_id: number },
  ): Promise<void> {
    const { order_id, store_id, last_note_id } = scope;
    const [order] = await tx.$queryRaw<Array<{ state: string }>>`
      SELECT state::text AS state FROM orders
      WHERE id = ${order_id} AND store_id = ${store_id}
      FOR UPDATE
    `;
    const newer = await tx.dispatch_notes.findFirst({
      where: { order_id, id: { gt: last_note_id }, status: { not: 'voided' } },
      select: { id: true },
    });
    if (newer || (order?.state !== 'processing' && order?.state !== 'pending_payment')) {
      throw new VendixHttpException(ErrorCodes.DSP_ORDER_CONCURRENT_001);
    }
  }

  /**
   * QUI-1460 — con la orden ya bloqueada, ninguna línea sale por más de lo que
   * le falta: una ventana abierta antes de que otra persona despachara todavía
   * trae las cantidades viejas y haría cobrar dos veces el mismo pedido.
   */
  private async assertWithinPending(
    tx: Prisma.TransactionClient,
    order: {
      id: number;
      order_items: ReadonlyArray<{
        id: number;
        quantity: unknown;
        refunded_qty: unknown;
        product_name: string;
      }>;
    },
    items: ReadonlyArray<CreateFromOrderItemDto>,
  ): Promise<void> {
    // La misma línea puede venir repartida en varios lotes o bodegas.
    const requested = new Map<number, number>();
    for (const item of items) {
      requested.set(
        item.order_item_id,
        (requested.get(item.order_item_id) ?? 0) + Number(item.dispatched_quantity),
      );
    }
    const sent = await this.loadSentLineValues(
      order.id,
      [...requested.keys()],
      undefined,
      tx,
    );
    // Lo devuelto ya no está remitido: se puede volver a enviar lo que falta.
    const back = await returnedUnitsByLine(tx, order.id, [...sent.keys()]);
    for (const line of order.order_items) {
      const units = requested.get(line.id);
      if (units === undefined || !(Number(line.quantity) > 0)) continue;
      const sent_units = (sent.get(line.id)?.units ?? 0) - (back.get(line.id) ?? 0);
      const pending = Math.max(0, keptUnits(line) - sent_units);
      if (units <= pending) continue;
      throw new VendixHttpException(
        ErrorCodes.DSP_VALIDATE_005,
        pending === 0
          ? keptUnits(line) <= 0
            ? `«${line.product_name}» ya se reembolsó completo: no hay nada que despachar.`
            : `«${line.product_name}» ya está completo en otra remisión de esta orden. Revísala antes de crear otra.`
          : `De «${line.product_name}» solo quedan ${pending} por despachar y se pidieron ${units}. Ajusta la cantidad.`,
        { order_item_id: line.id, pending_quantity: pending, requested_quantity: units },
      );
    }
  }

  /**
   * Plan Despacho Economía — FASE 7 paso 23.
   * Crea remisiones en lote a partir de múltiples órdenes con resultado
   * parcial por orden.
   *
   * - `atomic=false` (default): cada orden se procesa independientemente;
   *   las válidas se crean y las inválidas se reportan con código.
   * - `atomic=true`: rollback total si cualquier orden falla.
   * - Idempotencia: `batch_key` deduplica reintentos (búsqueda por notes JSON
   *   que contiene el batch_key; sin tabla adicional en v1).
   */
  async createFromOrdersBatch(
    dto: CreateFromOrdersBatchDto,
    options: Pick<CreateFromOrderOptions, 'awaiting_carrier'> = {},
  ): Promise<{
    results: Array<
      | { status: 'created'; order_id: number; dispatch_note_id: number; dispatch_number: string }
      | { status: 'failed'; order_id: number; error_code: string; message: string }
      | { status: 'skipped'; order_id: number; reason: string }
    >;
    route_id?: number | null;
    partial: boolean;
  }> {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    if (!dto.orders || dto.orders.length === 0) {
      throw new BadRequestException('DSP_BATCH_EMPTY_001: orders[] no puede estar vacío');
    }
    if (dto.orders.length > 100) {
      throw new BadRequestException('DSP_BATCH_TOO_LARGE_001: máximo 100 órdenes por batch');
    }

    const atomic = dto.atomic ?? false;
    const batch_key = dto.batch_key ?? null;
    const results: Array<any> = [];

    if (batch_key) {
      const existing = await this.prisma.dispatch_notes.findFirst({
        where: {
          store_id,
          notes: { contains: `"batch_key":"${batch_key}"` },
        },
        select: { id: true, dispatch_number: true, order_id: true },
      });
      if (existing) {
        return {
          results: dto.orders.map((oid) => ({
            status: 'skipped' as const,
            order_id: oid,
            reason: `batch_key ya aplicado (note #${existing.id})`,
          })),
          route_id: null,
          partial: false,
        };
      }
    }

    if (atomic) {
      try {
        await this.prisma.$transaction(async () => {
          for (const oid of dto.orders) {
            try {
              const note = await this.createFromOrder(
                oid,
                {
                  target_status: dto.target_status ?? 'confirmed',
                  items: dto.items_by_order?.[oid],
                  route_assignment: dto.route_assignment,
                } as any,
                { ...options, deliver_dishes: true },
              );
              results.push({
                status: 'created',
                order_id: oid,
                dispatch_note_id: note.id,
                dispatch_number: note.dispatch_number,
              });
            } catch (e: any) {
              throw new BadRequestException(
                `atomic-batch abort en orden ${oid}: ${e?.message ?? e}`,
              );
            }
          }
        });
        return { results, route_id: null, partial: false };
      } catch (err: any) {
        throw new BadRequestException(
          `atomic-batch failed: ${err?.message ?? err}`,
        );
      }
    }

    let partial = false;
    for (const oid of dto.orders) {
      try {
        const note = await this.createFromOrder(
          oid,
          {
            target_status: dto.target_status ?? 'confirmed',
            items: dto.items_by_order?.[oid],
            route_assignment: dto.route_assignment,
          } as any,
          { ...options, deliver_dishes: true },
        );
        results.push({
          status: 'created',
          order_id: oid,
          dispatch_note_id: note.id,
          dispatch_number: note.dispatch_number,
        });
      } catch (e: any) {
        partial = true;
        results.push({
          status: 'failed',
          order_id: oid,
          error_code: e?.code ?? 'DSP_BATCH_ORDER_FAIL',
          message: e?.message ?? String(e),
        });
      }
    }

    return { results, route_id: null, partial };
  }

  /**
   * Validación en lote (sin crear): agrega stock disponible vs pendiente
   * por SKU en 2 consultas agregadas (no N×M).
   * Plan Despacho Economía — FASE 7 paso 23.
   */
  async validateFromOrdersBatch(order_ids: number[]): Promise<{
    ok: boolean;
    issues: Array<{
      order_id: number;
      product_id: number;
      missing_units: number;
      reason: 'no_stock' | 'no_location';
    }>;
  }> {
    const orders = await this.prisma.orders.findMany({
      where: { id: { in: order_ids } },
      select: {
        id: true,
        order_items: {
          // Lo cancelado no se despacha: tampoco pide existencias.
          where: { cancelled_at: null },
          select: { product_id: true, quantity: true },
        },
      },
    });

    // 2 agregaciones totales por SKU: sum(stock) - sum(reserved)
    const all_product_ids = Array.from(
      new Set(
        orders.flatMap((o) =>
          (o.order_items ?? []).map((l) => l.product_id),
        ),
      ),
    );

    const stock_aggregate =
      all_product_ids.length === 0
        ? []
        : await this.prisma.stock_levels.groupBy({
            by: ['product_id'],
            where: { product_id: { in: all_product_ids } },
            _sum: { quantity: true, reserved_quantity: true },
          });
    const available_by_product = new Map<number, number>();
    for (const row of stock_aggregate) {
      const q = Number(row._sum.quantity || 0);
      const r = Number(row._sum.reserved_quantity || 0);
      available_by_product.set(Number(row.product_id), q - r);
    }

    const issues: Array<any> = [];
    for (const o of orders) {
      for (const line of o.order_items ?? []) {
        const available = available_by_product.get(Number(line.product_id)) ?? 0;
        const need = Number(line.quantity);
        if (available < need) {
          issues.push({
            order_id: o.id,
            product_id: Number(line.product_id),
            missing_units: need - available,
            reason: 'no_stock' as const,
          });
        }
      }
    }
    return { ok: issues.length === 0, issues };
  }

  /**
   * Normalize a Prisma dispatch-note row into the pure calculator input shape.
   * `grand_total` is a Prisma `Decimal`; the calculators expect
   * number/string/null, so we coerce it to a number here.
   */
  private toRouteStopNoteInput(row: {
    id: number;
    order_id?: number | null;
    grand_total: Prisma.Decimal | number | string | null;
    needs_collection: boolean | null;
    invoice?: { payment_date: Date | null } | null;
    order?: { remaining_balance: Prisma.Decimal | number | string | null } | null;
  }): RouteStopNoteInput {
    return {
      id: row.id,
      order_id: row.order_id,
      grand_total: row.grand_total == null ? null : Number(row.grand_total),
      needs_collection: row.needs_collection,
      invoice: row.invoice ?? null,
      // Live payment state of a regular order → DERIVED prepaid resolution.
      order:
        row.order == null
          ? null
          : {
              remaining_balance:
                row.order.remaining_balance == null
                  ? null
                  : Number(row.order.remaining_balance),
            },
    };
  }

  /**
   * Attach a freshly created dispatch note as a new stop on an EXISTING route,
   * inside the caller's transaction. Validates the route is store-scoped and in
   * an editable state, that the note is not already on a route, appends the
   * stop at `max(stop_sequence) + 1`, and recomputes the route totals over the
   * complete set of stops using the pure route-stop calculators.
   */
  private async attachToExistingRoute(
    tx: Prisma.TransactionClient,
    store_id: number,
    route_id: number,
    dispatch_note_id: number,
  ): Promise<AttachedRouteRow> {
    // dispatch_routes is NOT auto-scoped by StorePrismaService, so we filter
    // store_id explicitly (mirrors DispatchRoutesService.findOne).
    const route = await tx.dispatch_routes.findFirst({
      where: { id: route_id, store_id },
      include: {
        stops: { select: ROUTE_TOTALS_STOP_SELECT },
      },
    });
    if (!route) {
      throw new VendixHttpException(ErrorCodes.DSP_ROUTE_NOT_EDITABLE_001);
    }

    // State gate: only "hot" routes (draft / dispatched) accept new stops.
    // Vendix Repartos (B7): las rutas CARRIER admiten además `in_transit`
    // (tomar-en-recorrido: el repartidor reclama otra orden mientras ya está en
    // ruta). Las rutas admin conservan el gate original (draft/dispatched).
    const EDITABLE_STATES: dispatch_route_status_enum[] = route.is_carrier_route
      ? ['draft', 'dispatched', 'in_transit']
      : ['draft', 'dispatched'];
    if (!EDITABLE_STATES.includes(route.status)) {
      throw new VendixHttpException(ErrorCodes.DSP_ROUTE_NOT_EDITABLE_001);
    }

    // The note was just created so it cannot be on a route yet, but the global
    // unique on dispatch_note_id makes this explicit and future-proof.
    const already_on_route = await tx.dispatch_route_stops.findFirst({
      where: { dispatch_note_id },
      select: { id: true },
    });
    if (already_on_route) {
      throw new VendixHttpException(ErrorCodes.DSP_ROUTE_STOP_CONFLICT_001);
    }

    // Load the new note with the SAME select shape the calculators expect.
    // invoice.payment_date + order.remaining_balance feed the DERIVED prepaid.
    const new_note = await tx.dispatch_notes.findFirst({
      where: { id: dispatch_note_id, store_id },
      select: {
        id: true,
        // order_id → para sacar la orden del pool de carriers al asignarla.
        order_id: true,
        grand_total: true,
        needs_collection: true,
        invoice: { select: { payment_date: true } },
        order: { select: { remaining_balance: true } },
      },
    });
    if (!new_note) {
      throw new VendixHttpException(ErrorCodes.DSP_ROUTE_STOP_CONFLICT_001);
    }

    const next_sequence =
      route.stops.reduce((max, s) => Math.max(max, s.stop_sequence ?? 0), 0) + 1;

    const new_stop_input: RouteStopSequenceInput = {
      dispatch_note_id,
      stop_sequence: next_sequence,
    };
    const new_note_input = this.toRouteStopNoteInput(new_note);
    const new_notes_by_id: ReadonlyMap<number, RouteStopNoteInput> = new Map([
      [new_note_input.id, new_note_input],
    ]);
    const [new_stop_data] = buildStopsData([new_stop_input], new_notes_by_id);

    // Recompute totals over the COMPLETE set (existing + new). is_prepaid is
    // DERIVED from each note's live payment state, not the frozen persisted
    // stop boolean — consistent with the read-path derivation.
    const existing_note_ids = route.stops.map((s) => s.dispatch_note_id);
    const existing_notes_full = await tx.dispatch_notes.findMany({
      where: { id: { in: existing_note_ids }, store_id },
      select: {
        id: true,
        order_id: true,
        grand_total: true,
        needs_collection: true,
        invoice: { select: { payment_date: true } },
        order: { select: { remaining_balance: true } },
      },
    });
    const all_notes_by_id = new Map<number, RouteStopNoteInput>([
      [new_note_input.id, new_note_input],
    ]);
    for (const n of existing_notes_full)
      all_notes_by_id.set(n.id, this.toRouteStopNoteInput(n));

    const { total_to_collect, total_prepaid } = computeRouteTotals(
      [new_stop_data],
      all_notes_by_id,
      route.stops,
    );

    await tx.dispatch_route_stops.create({
      data: { ...new_stop_data, route_id },
    });
    const updated_route = await tx.dispatch_routes.update({
      where: { id: route_id },
      data: { total_to_collect, total_prepaid, updated_at: new Date() },
      select: {
        id: true,
        status: true,
        route_number: true,
        is_carrier_route: true,
        driver_user_id: true,
        is_primary_driver_external: true,
      },
    });

    // Al asignar la remisión a una ruta, la orden sale del pool de carriers
    // (misma tx). Limpiamos `dispatch_pool_at` y el claim para que no siga
    // apareciendo como disponible en los streams SSE de repartidores.
    // QUI-1127 fase 2: an annexed $0 replacement leaves the order untouched.
    if (
      new_note.order_id != null &&
      !(await isAnnexedReplacementNote(tx, new_note.id))
    ) {
      await tx.orders.updateMany({
        where: { id: new_note.order_id, store_id },
        data: { dispatch_pool_at: null, claimed_by_carrier_user_id: null },
      });
    }

    return updated_route;
  }

  /**
   * Create a brand-new route (planilla) inside the caller's transaction, with
   * the freshly created dispatch note as its FIRST stop. Mirrors
   * DispatchRoutesService.create(): generates the route number with the shared
   * generator (retrying on the unique collision), maps `assistant_ids` to the
   * JSON `assistants` shape, and computes totals via the pure calculators.
   */
  private async createRouteWithFirstStop(
    tx: Prisma.TransactionClient,
    store_id: number,
    user_id: number | undefined,
    new_route: NonNullable<CreateFromOrderDto['route_assignment']>['new_route'],
    dispatch_note_id: number,
  ): Promise<void> {
    if (!new_route) {
      throw new VendixHttpException(ErrorCodes.DSP_ROUTE_ASSIGN_001);
    }

    // Validate vehicle belongs to the store, when provided.
    if (new_route.vehicle_id) {
      const vehicle = await tx.vehicles.findFirst({
        where: { id: new_route.vehicle_id, store_id },
        select: { id: true },
      });
      if (!vehicle) {
        throw new VendixHttpException(ErrorCodes.DSP_ROUTE_ASSIGN_001);
      }
    }

    // Map the flat assistant_ids into the JSON `assistants` shape the table
    // stores ({ user_id }[]), matching DispatchRoutesService.create().
    const assistants = (new_route.assistant_ids ?? []).map((id) => ({
      user_id: id,
    }));

    // Load the note for prepaid/total resolution (calculator input shape).
    // invoice.payment_date + order.remaining_balance feed the DERIVED prepaid.
    const note = await tx.dispatch_notes.findFirst({
      where: { id: dispatch_note_id, store_id },
      select: {
        id: true,
        grand_total: true,
        needs_collection: true,
        invoice: { select: { payment_date: true } },
        order: { select: { remaining_balance: true } },
      },
    });
    if (!note) {
      throw new VendixHttpException(ErrorCodes.DSP_ROUTE_STOP_CONFLICT_001);
    }

    const note_input = this.toRouteStopNoteInput(note);
    const notes_by_id: ReadonlyMap<number, RouteStopNoteInput> = new Map([
      [note_input.id, note_input],
    ]);
    const stops_data = buildStopsData(
      [{ dispatch_note_id, stop_sequence: 1 }],
      notes_by_id,
    );
    const { total_to_collect, total_prepaid } = computeRouteTotals(
      stops_data,
      notes_by_id,
    );

    let attempts = 0;
    while (true) {
      try {
        const route_number =
          await this.routeNumberGenerator.generateNextNumber(store_id);
        await tx.dispatch_routes.create({
          data: {
            store_id,
            route_number,
            route_code: new_route.route_code,
            status: 'draft',
            vehicle_id: new_route.vehicle_id,
            driver_user_id: new_route.driver_user_id,
            external_driver_name: new_route.external_driver_name,
            external_driver_id_number: new_route.external_driver_id_number,
            is_primary_driver_external:
              new_route.is_primary_driver_external ?? false,
            assistants: assistants as Prisma.InputJsonValue,
            origin_location_id: new_route.origin_location_id,
            planned_date: new Date(new_route.planned_date),
            currency: new_route.currency || 'COP',
            notes: new_route.notes,
            total_to_collect,
            total_prepaid,
            created_by_user_id: user_id,
            updated_at: new Date(),
            stops: {
              create: stops_data,
            },
          },
        });
        return;
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002' &&
          (error.meta?.target as string[])?.includes('route_number')
        ) {
          attempts++;
          if (attempts >= 3) {
            throw new ConflictException(
              'No se pudo generar un número de ruta único',
            );
          }
          continue;
        }
        throw error;
      }
    }
  }

  async findAll(query: DispatchNoteQueryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      status,
      customer_id,
      sales_order_id,
      date_from,
      date_to,
      sort_by,
      sort_order,
      direction,
      subtype,
      reason,
      supplier_id,
    } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.dispatch_notesWhereInput = {
      ...(search && {
        OR: [
          { dispatch_number: { contains: search, mode: 'insensitive' as any } },
          { customer_name: { contains: search, mode: 'insensitive' as any } },
        ],
      }),
      ...(status && { status }),
      ...(customer_id && { customer_id }),
      ...(sales_order_id && { sales_order_id }),
      ...(direction && { direction }),
      ...(subtype && { subtype }),
      ...(reason && { reason }),
      ...(supplier_id && { supplier_id }),
      ...(date_from &&
        date_to && {
          created_at: {
            gte: new Date(date_from),
            lte: new Date(date_to),
          },
        }),
    };

    const orderBy: any = {};
    if (sort_by) {
      orderBy[sort_by] = sort_order === 'desc' ? 'desc' : 'asc';
    } else {
      orderBy.created_at = 'desc';
    }

    const [data, total] = await Promise.all([
      this.prisma.dispatch_notes.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          dispatch_note_items: {
            select: {
              id: true,
              product_id: true,
              dispatched_quantity: true,
            },
          },
          customer: {
            select: {
              id: true,
              first_name: true,
              last_name: true,
              legal_name: true,
              email: true,
            },
          },
          // QUI-1023: the list decides if «Entregar» asks for the courier.
          // «Cobrar y cerrar»: saldo contra entrega pendiente (solo lectura).
          order: {
            select: {
              id: true,
              delivery_type: true,
              ...COD_PENDING_COLLECTION_ORDER_SELECT,
            },
          },
          // Reverse relation so the list view can show which planilla
          // the remisión is currently assigned to (or '—' if unassigned).
          dispatch_route_stops: {
            orderBy: { id: 'desc' as const },
            select: {
              id: true,
              route_id: true,
              stop_sequence: true,
              status: true,
              result: true,
              route: {
                select: {
                  id: true,
                  route_number: true,
                  route_code: true,
                  status: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.dispatch_notes.count({ where }),
    ]);

    const card_due = await this.loadCardTerminalDue(data);
    return {
      data: data.map((note) => ({
        ...note,
        card_due_amount: card_due.get(note.id) ?? 0,
        customer_name: resolveCustomerSnapshotName(
          note.customer_name,
          note.customer,
        ),
        pending_collection_amount: resolveCodPendingCollection(note),
      })),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * «Por cobrar con datáfono» por remisión de venta. Lee los pagos de las
   * órdenes aparte para no tocar el select que alimenta «Cobrar y cerrar»
   * (contra entrega), que solo mira la presencia de sus propios pagos.
   */
  private async loadCardTerminalDue(
    notes: ReadonlyArray<{
      id: number;
      order_id: number | null;
      direction: string;
      status: string;
      grand_total: unknown;
      order?: { remaining_balance: unknown } | null;
    }>,
  ): Promise<Map<number, number>> {
    const candidates = notes.filter(
      (note) =>
        note.order_id != null &&
        note.order != null &&
        note.direction === 'outbound' &&
        note.status !== 'voided' &&
        Number(note.order.remaining_balance) <= 0.01,
    );
    if (candidates.length === 0) return new Map();
    const orders = await this.prisma.orders.findMany({
      where: { id: { in: [...new Set(candidates.map((n) => n.order_id as number))] } },
      select: { id: true, ...CARD_TERMINAL_DUE_ORDER_SELECT },
    });
    const order_by_id = new Map<number, CardTerminalDueOrder>(
      orders.map((order) => [order.id, order]),
    );
    return new Map(
      candidates.map((note) => [
        note.id,
        resolveNoteCardTerminalDue({
          id: note.id,
          grand_total: note.grand_total,
          order: order_by_id.get(note.order_id as number),
        }),
      ]),
    );
  }

  async findOne(id: number) {
    const dispatch_note = await this.prisma.dispatch_notes.findFirst({
      where: { id },
      include: DISPATCH_NOTE_INCLUDE,
    });

    if (!dispatch_note) {
      throw new NotFoundException('Remisión no encontrada');
    }

    const card_due = await this.loadCardTerminalDue([dispatch_note]);
    return {
      ...dispatch_note,
      dispatch_note_items: await this.withSerialUnits(dispatch_note),
      card_due_amount: card_due.get(dispatch_note.id) ?? 0,
      customer_name: resolveCustomerSnapshotName(
        dispatch_note.customer_name,
        dispatch_note.customer,
      ),
      pending_collection_amount: resolveCodPendingCollection(dispatch_note),
    };
  }

  /**
   * QUI-1424 — una compra sin confirmar dice cuántos números de serie lleva cada
   * línea (`serial_units`): 1 docena recibida son 12. Las demás no cambian.
   */
  private async withSerialUnits<
    T extends {
      id: number;
      product_id: number;
      dispatched_quantity: number;
      product?: { requires_serial_numbers?: boolean | null } | null;
    },
  >(dispatch_note: {
    status: string;
    subtype: string;
    purchase_order_id: number | null;
    dispatch_note_items: T[];
  }): Promise<Array<T & { serial_units?: number }>> {
    const items = dispatch_note.dispatch_note_items;
    if (
      dispatch_note.status !== dispatch_note_status_enum.draft ||
      dispatch_note.subtype !== dispatch_note_subtype_enum.purchase_receipt ||
      dispatch_note.purchase_order_id == null
    ) {
      return items;
    }
    const serialized = items.filter(
      (item) => item.product?.requires_serial_numbers,
    );
    if (serialized.length === 0) return items;
    const units = await receiptStockUnits(
      this.prisma,
      dispatch_note.purchase_order_id,
      serialized,
    );
    return items.map((item) =>
      units.has(item.id) ? { ...item, serial_units: units.get(item.id) } : item,
    );
  }

  /**
   * ADR-15 §4 — la tienda DUEÑA de la remisión, para que el gateway de
   * impresión resuelva el formato correcto.
   *
   * No sale del `RequestContext`: ahí el `store_id` puede venir vacío (un
   * usuario de alcance ORGANIZACIÓN corre con `store_id: null`, ver
   * `tenant-context-runner.service.ts`) y, peor, puede apuntar a OTRA tienda
   * que la que emitió la remisión — el papel saldría con el formato de la
   * tienda del contexto en vez del de la tienda del documento. El riel viejo
   * (`DispatchNotePdfService.generatePdf`) nunca miró el contexto para esto,
   * así que tomarlo de ahí habría sido una regresión doble: un 403 nuevo y un
   * formato ajeno.
   *
   * El `findFirst` va por el cliente con alcance, igual que `findOne`: quien
   * no pueda ver la remisión sigue sin poder imprimirla. `select` mínimo
   * porque el renderizador vuelve a cargar el documento completo.
   */
  async resolveStoreIdForPrint(id: number): Promise<number> {
    const dispatch_note = await this.prisma.dispatch_notes.findFirst({
      where: { id },
      select: { store_id: true },
    });

    if (!dispatch_note?.store_id) {
      throw new NotFoundException('Remisión no encontrada');
    }

    return dispatch_note.store_id;
  }

  async update(id: number, dto: UpdateDispatchNoteDto) {
    const dispatch_note = await this.findOne(id);

    if (dispatch_note.status !== dispatch_note_status_enum.draft) {
      throw new BadRequestException(
        'Solo se pueden editar remisiones en estado borrador',
      );
    }

    // QUI-1127 fase 2 — the replacement of a partial-delivery return ships
    // goods the customer already paid: its lines stay at $0, and its link to
    // the return (and to the order it is annexed to) cannot be edited — that
    // link is what keeps it free of charge and unique per return.
    if (
      dispatch_note.reason === dispatch_note_reason_enum.replacement_shipment &&
      dispatch_note.related_dispatch_id
    ) {
      const related = await this.prisma.dispatch_notes.findFirst({
        where: { id: dispatch_note.related_dispatch_id },
        select: { subtype: true },
      });
      if (related?.subtype === dispatch_note_subtype_enum.customer_return) {
        if (dto.items && replacementLinesChargeMoney(dto.items)) {
          throw new VendixHttpException(
            ErrorCodes.DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED,
            'La reposición de una devolución se envía sin cobrar: sus productos van en $0.',
          );
        }
        const patch = dto as Record<string, unknown>;
        const locked = (
          ['reason', 'subtype', 'related_dispatch_id', 'order_id'] as const
        ).filter(
          (field) =>
            patch[field] !== undefined &&
            patch[field] !== (dispatch_note as Record<string, unknown>)[field],
        );
        if (locked.length > 0) {
          throw new VendixHttpException(
            ErrorCodes.DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED,
            'La reposición de una devolución no puede cambiar su motivo, tipo, devolución ni orden.',
          );
        }
      }
    }

    // If items are provided, delete and recreate
    if (dto.items) {
      const bases = await this.editedLineBases(dispatch_note, dto.items);
      return this.prisma.$transaction(async (tx) => {
        await tx.dispatch_note_items.deleteMany({
          where: { dispatch_note_id: id },
        });

        const items = dto.items!;
        const subtotal = bases.reduce((sum, base) => sum + base, 0);
        const total_discount = items.reduce(
          (sum, item) => sum + Number(item.discount_amount || 0),
          0,
        );
        const total_tax = items.reduce(
          (sum, item) => sum + Number(item.tax_amount || 0),
          0,
        );
        // Preserva el flete ya persistido en la remisión al recomponer un
        // borrador; NO se recalcula desde la orden aquí para no botarlo en
        // ediciones de ítems.
        const shipping_cost = Number(dispatch_note.shipping_cost || 0);
        const grand_total =
          subtotal - total_discount + total_tax + shipping_cost;

        // Denormalize customer if changed
        let customer_data: any = {};
        if (dto.customer_id && dto.customer_id !== dispatch_note.customer_id) {
          const customer = await tx.users.findUnique({
            where: { id: dto.customer_id },
            select: {
              first_name: true,
              last_name: true,
              legal_name: true,
              document_number: true,
            },
          });
          if (customer) {
            customer_data = {
              customer_name: customerDisplayName(customer),
              customer_tax_id: customer.document_number || null,
            };
          }
        }

        return tx.dispatch_notes.update({
          where: { id },
          data: {
            customer_id: dto.customer_id ?? dispatch_note.customer_id,
            sales_order_id: dto.sales_order_id ?? dispatch_note.sales_order_id,
            dispatch_location_id:
              dto.dispatch_location_id ?? dispatch_note.dispatch_location_id,
            emission_date: dto.emission_date
              ? new Date(dto.emission_date)
              : dispatch_note.emission_date,
            agreed_delivery_date: dto.agreed_delivery_date
              ? new Date(dto.agreed_delivery_date)
              : dispatch_note.agreed_delivery_date,
            notes: dto.notes ?? dispatch_note.notes,
            internal_notes: dto.internal_notes ?? dispatch_note.internal_notes,
            currency: dto.currency ?? dispatch_note.currency,
            subtotal_amount: subtotal,
            discount_amount: total_discount,
            tax_amount: total_tax,
            shipping_cost,
            grand_total,
            ...customer_data,
            updated_at: new Date(),
            dispatch_note_items: {
              create: items.map((item, index) => ({
                product_id: item.product_id,
                product_variant_id: item.product_variant_id,
                location_id: item.location_id,
                ordered_quantity: item.ordered_quantity,
                dispatched_quantity: item.dispatched_quantity,
                unit_price: item.unit_price,
                discount_amount: item.discount_amount || 0,
                tax_amount: item.tax_amount || 0,
                total_price:
                  bases[index] -
                  Number(item.discount_amount || 0) +
                  Number(item.tax_amount || 0),
                lot_serial: item.lot_serial,
                sales_order_item_id: item.sales_order_item_id,
              })),
            },
          },
          include: DISPATCH_NOTE_INCLUDE,
        });
      });
    }

    // Update without items
    const { items: _items, ...update_data } = dto as any;

    // Denormalize customer if changed
    let customer_data: any = {};
    if (dto.customer_id && dto.customer_id !== dispatch_note.customer_id) {
      const customer = await this.prisma.users.findUnique({
        where: { id: dto.customer_id },
        select: {
          first_name: true,
          last_name: true,
          legal_name: true,
          document_number: true,
        },
      });
      if (customer) {
        customer_data = {
          customer_name: customerDisplayName(customer),
          customer_tax_id: customer.document_number || null,
        };
      }
    }

    return this.prisma.dispatch_notes.update({
      where: { id },
      data: {
        ...update_data,
        ...customer_data,
        emission_date: update_data.emission_date
          ? new Date(update_data.emission_date)
          : undefined,
        agreed_delivery_date: update_data.agreed_delivery_date
          ? new Date(update_data.agreed_delivery_date)
          : undefined,
        updated_at: new Date(),
      },
      include: DISPATCH_NOTE_INCLUDE,
    });
  }

  /**
   * Re-snapshotea la dirección de entrega de una remisión.
   *
   * Independiente del status: `customer_address` es solo display+mapa, no
   * afecta inventario ni contabilidad. El snapshot se construye con las
   * mismas claves que usa `buildCustomerAddressSnapshot` (columnas de la
   * tabla `addresses`), mapeando `address_line_1` (DTO) → `address_line1`
   * (snapshot). Las coords opcionales se persisten como números.
   */
  async updateCustomerAddressSnapshot(
    id: number,
    dto: UpdateDispatchNoteAddressDto,
  ) {
    // Verifica existencia; lanza NotFoundException si no existe (patrón findOne).
    await this.findOne(id);

    const snapshot: Prisma.InputJsonValue = {
      address_line1: dto.address_line_1,
      address_line2: dto.address_line_2 ?? null,
      city: dto.city,
      state_province: dto.state_province ?? null,
      country_code: dto.country_code ?? null,
      postal_code: dto.postal_code ?? null,
      phone_number: dto.phone_number ?? null,
      ...(dto.latitude !== undefined ? { latitude: dto.latitude } : {}),
      ...(dto.longitude !== undefined ? { longitude: dto.longitude } : {}),
    };

    return this.prisma.dispatch_notes.update({
      where: { id },
      data: {
        customer_address: snapshot,
        updated_at: new Date(),
      },
      include: DISPATCH_NOTE_INCLUDE,
    });
  }

  /**
   * QUI-1023 — corrige el domiciliario de una remisión que ya salió.
   * Solo `delivered` e `invoiced`: el nombre es dato operativo (no fiscal),
   * así que una remisión ya facturada también se puede corregir. En
   * borrador/confirmada se registra al entregar; anulada o recibida no aplica.
   * No cambia el status ni dispara eventos (inventario/contabilidad intactos).
   */
  async updateCourierName(id: number, dto: UpdateDispatchNoteCourierDto) {
    const dispatch_note = await this.findOne(id);

    const editable: dispatch_note_status_enum[] = [
      dispatch_note_status_enum.delivered,
      dispatch_note_status_enum.invoiced,
    ];
    if (!editable.includes(dispatch_note.status)) {
      throw new BadRequestException(
        dispatch_note.status === dispatch_note_status_enum.voided
          ? 'No se puede cambiar el domiciliario de una remisión anulada'
          : 'Solo se puede corregir el domiciliario de una remisión entregada; regístralo al entregarla',
      );
    }

    // QUI-1023 (34B): el domiciliario solo aplica a remisiones de envío.
    if (!isShippingDispatchNote(dispatch_note)) {
      throw new BadRequestException(
        'Esta remisión no es de envío (el cliente la recoge o no tiene dirección de entrega): no lleva domiciliario',
      );
    }

    const courier_name =
      typeof dto.courier_name === 'string' && dto.courier_name.trim()
        ? dto.courier_name.trim()
        : null;

    return this.prisma.dispatch_notes.update({
      where: { id },
      data: { courier_name, updated_at: new Date() },
      include: DISPATCH_NOTE_INCLUDE,
    });
  }

  async remove(id: number) {
    const dispatch_note = await this.findOne(id);

    if (dispatch_note.status !== dispatch_note_status_enum.draft) {
      throw new BadRequestException(
        'Solo se pueden eliminar remisiones en estado borrador',
      );
    }

    const removed = await this.prisma.dispatch_notes.delete({ where: { id } });
    // Sin ese borrador puede que ya no falte nada por salir: la orden se pone al día.
    await this.noteFlow?.shipOrderSentInFull(removed);
    return removed;
  }

  async getStats() {
    const [
      total,
      draft,
      confirmed,
      delivered,
      received,
      invoiced,
      voided,
      total_value,
      outboundCount,
      inboundCount,
      bySubtypeAgg,
    ] = await Promise.all([
      this.prisma.dispatch_notes.count(),
      this.prisma.dispatch_notes.count({ where: { status: 'draft' } }),
      this.prisma.dispatch_notes.count({ where: { status: 'confirmed' } }),
      this.prisma.dispatch_notes.count({ where: { status: 'delivered' } }),
      this.prisma.dispatch_notes.count({ where: { status: 'received' } }),
      this.prisma.dispatch_notes.count({ where: { status: 'invoiced' } }),
      this.prisma.dispatch_notes.count({ where: { status: 'voided' } }),
      this.prisma.dispatch_notes.aggregate({
        _sum: { grand_total: true },
        where: { status: { not: 'voided' } },
      }),
      this.prisma.dispatch_notes.count({ where: { direction: 'outbound' } }),
      this.prisma.dispatch_notes.count({ where: { direction: 'inbound' } }),
      this.prisma.dispatch_notes.groupBy({
        by: ['subtype'],
        _count: { id: true },
      }),
    ]);

    const pending_invoicing = delivered;
    const average_value =
      total > 0 ? Number(total_value._sum.grand_total || 0) / total : 0;

    // Build by_subtype map from the groupBy result.
    const by_subtype: Record<string, number> = {};
    for (const group of bySubtypeAgg) {
      by_subtype[group.subtype] = group._count.id;
    }

    return {
      total,
      draft,
      confirmed,
      delivered,
      received,
      invoiced,
      voided,
      pending_invoicing,
      average_value: Math.round(average_value * 100) / 100,
      by_direction: {
        outbound: outboundCount,
        inbound: inboundCount,
      },
      by_subtype,
    };
  }

  /**
   * Vendix Repartos — Fase B5. Publica una orden al pool de repartidores.
   *
   * Valida la orden (store-scoped) y la marca como disponible poniendo
   * `dispatch_pool_at = now()` de forma IDEMPOTENTE: si ya estaba en el pool
   * devuelve el estado actual (`already_pooled: true`) sin error, sin revalidar
   * y sin re-notificar. En la transición real emite `order.awaiting_carrier`
   * ({ order_id, store_id }) para que el listener notifique a los carriers.
   *
   * Reglas de dominio (reusan los códigos DSP_ORDER_* del flujo createFromOrder),
   * evaluadas SÓLO cuando la orden aún no está pooleada:
   * - state ∈ {@link POOL_PUBLISHABLE_ORDER_STATES}
   * - delivery_type != 'direct_delivery'
   * - lo que ninguna remisión lleva se remite y los borradores se confirman.
   * - debe quedar al menos una remisión viva SIN parada de ruta activa (algo que
   *   el repartidor pueda tomar).
   *
   * IMPORTANTE: la orden queda con `dispatch_fulfillment = 'full'` (la remisión
   * cubre todo lo pendiente). Eso es lo ESPERADO para una orden pooleada, y por
   * eso la visibilidad del pool NO puede filtrar por ese rollup — ver
   * `carrier/carrier-pool.contract.ts`.
   */
  async sendToDispatchPool(order_id: number) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    // orders es auto-scoped por StorePrismaService → findFirst basta.
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      select: {
        id: true,
        state: true,
        delivery_type: true,
        shipping_method_id: true,
        dispatch_pool_at: true,
        order_items: {
          select: LEFT_TO_DISPATCH_LINE_SELECT,
          orderBy: { id: 'asc' },
        },
      },
    });

    if (!order) {
      throw new VendixHttpException(ErrorCodes.DSP_ORDER_FIND_001);
    }

    // ATAJO IDEMPOTENTE — va PRIMERO, antes de cualquier validación de entrada.
    //
    // Si la orden ya está pooleada, publicar de nuevo es un no-op y debe
    // responder el estado actual, no un 400. Esta guarda estaba al FINAL (en el
    // `updateMany` con `dispatch_pool_at: null`), así que las validaciones de
    // arriba se evaluaban igual sobre una orden ya publicada: como este mismo
    // método deja `dispatch_fulfillment = 'full'` al crear la remisión, el
    // segundo click devolvía DSP_ORDER_STATE_001 y el operador leía "la orden no
    // está en un estado que permita despachar" sobre una orden perfectamente
    // pooleada. Validar DESPUÉS de resolver la idempotencia es la regla (mismo
    // patrón que el candado de cierre de caja).
    if (order.dispatch_pool_at) {
      return {
        order_id,
        pooled_at: order.dispatch_pool_at.toISOString(),
        already_pooled: true,
        confirmed_dispatch_notes: await this.pooledNotes(order_id),
      };
    }

    // Sólo órdenes en curso de fulfillment pueden ir al pool. `processing`
    // (stock reservado) y `pending_payment` (COD, se cobra al entregar).
    if (
      !(POOL_PUBLISHABLE_ORDER_STATES as readonly string[]).includes(order.state)
    ) {
      throw new VendixHttpException(
        ErrorCodes.DSP_ORDER_STATE_001,
        `La orden #${order_id} está en estado "${order.state}". Para publicarla en el pool de despacho debe estar en "processing" o "pending_payment". Revise el estado de la orden.`,
      );
    }

    // Envío directo se entrega en el mostrador; no pasa por el ciclo remisión.
    if (order.delivery_type === 'direct_delivery') {
      throw new VendixHttpException(
        ErrorCodes.DSP_ORDER_DELIVERY_001,
        `La orden #${order_id} tiene tipo de entrega "${order.delivery_type}", que se entrega en el acto y no va al pool de despacho. Si necesita envío, corrija el tipo de entrega antes de publicarla.`,
      );
    }

    if (order.delivery_type === 'other' && order.shipping_method_id == null) {
      throw new VendixHttpException(ErrorCodes.ORD_SHIP_REQUIRED_001);
    }

    // Antes de leer las remisiones: dentro de la transacción, otra más nueva
    // significa que alguien despachó a la vez.
    const last_note = await this.prisma.dispatch_notes.findFirst({
      where: { order_id },
      orderBy: { id: 'desc' },
      select: { id: true },
    });
    // Sale TODO lo que falta: los borradores se confirman y lo que ninguna
    // remisión lleva se remite. Lo ya entregado o en una ruta no se toca. Si no
    // queda ninguna remisión que el repartidor pueda tomar, no se publica: la
    // orden aparecería en su lista y al tomarla fallaría o iría incompleta.
    const notes = await this.prisma.dispatch_notes.findMany({
      where: {
        order_id,
        status: { not: 'voided' },
        // QUI-1127 fase 2: an annexed $0 replacement is not the order's.
        ...NOT_ANNEXED_REPLACEMENT_WHERE,
      },
      select: {
        ...LEFT_TO_DISPATCH_NOTE_SELECT,
        dispatch_route_stops: { where: activeStopWhere(), select: { id: true } },
      },
      orderBy: { id: 'asc' },
    });
    const takeable = notes.filter(
      (note) =>
        note.direction !== 'inbound' &&
        (note.status === 'draft' || note.status === 'confirmed') &&
        note.dispatch_route_stops.length === 0,
    );
    const left = unitsWithoutNote(
      order.order_items,
      await withReturnedUnits(this.prisma, order_id, notes),
      order.delivery_type,
    );
    if (notes.length > 0 && takeable.length === 0 && left.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.DSP_ORDER_STATE_001,
        `La orden #${order_id} ya está remitida por completo y no tiene remisiones disponibles para el repartidor. Revise sus remisiones y paradas de ruta antes de publicarla.`,
        {
          order_id,
          reason: 'order_fully_dispatched_nothing_takeable',
        },
      );
    }

    // Todo o nada: publicar, confirmar los borradores y remitir lo que falta. Un
    // borrador que no puede salir no deja otra remisión hecha ni platos entregados.
    const flow = this.noteFlow!;
    const pooled_at = new Date();
    let drafts: Awaited<ReturnType<DispatchNoteFlowService['confirmOrderDraftsInTx']>> = {
      confirmed: [],
      kitchen_ticket_ids: [],
    };
    const publish = async (
      tx: Prisma.TransactionClient,
      units?: ReadonlyMap<number, number>,
    ): Promise<number[]> => {
      const { count } = await tx.orders.updateMany({
        where: { id: order_id, store_id, dispatch_pool_at: null },
        data: { dispatch_pool_at: pooled_at },
      });
      if (count === 0) throw new VendixHttpException(ErrorCodes.DSP_ORDER_CONCURRENT_001);
      drafts = await flow.confirmOrderDraftsInTx(
        tx,
        {
          order_id,
          store_id,
          draft_ids: takeable.filter((note) => note.status === 'draft').map((note) => note.id),
        },
        units,
      );
      return drafts.kitchen_ticket_ids;
    };

    const confirmed_dispatch_notes: Array<{ id: number; order_id: number }> = [];
    const last_note_id = last_note?.id ?? 0;
    try {
      if (notes.length === 0 || left.length > 0) {
        // Sin remisiones, `items: []` = todo lo pendiente (y su propio aviso si no
        // hay nada). `route_assignment.mode: 'none'` → sin parada de ruta.
        // Es uno de los métodos de «Despachar»: entrega los platos igual.
        const note = await this.createFromOrder(
          order_id,
          {
            target_status: 'confirmed',
            route_assignment: { mode: 'none' },
            items:
              notes.length === 0
                ? []
                : left.map(({ line, units }) => ({
                    order_item_id: line.id,
                    dispatched_quantity: units,
                  })),
          },
          {
            deliver_dishes: true,
            awaiting_carrier: true,
            with_order_locked: publish,
            last_note_id,
          },
        );
        confirmed_dispatch_notes.push({ id: note.id, order_id });
      } else {
        await this.prisma.$transaction(async (tx) => {
          await this.assertNotDispatchedMeanwhile(tx, { order_id, store_id, last_note_id });
          await publish(tx);
        });
        await flow.announceKitchen(drafts.kitchen_ticket_ids);
      }
    } catch (err) {
      // Dos publicaciones a la vez: quien pierde recibe la que quedó y no avisa
      // otra vez a los repartidores.
      const current = await this.prisma.orders.findFirst({
        where: { id: order_id },
        select: { dispatch_pool_at: true },
      });
      if (current?.dispatch_pool_at) {
        return {
          order_id,
          pooled_at: current.dispatch_pool_at.toISOString(),
          already_pooled: true,
        };
      }
      // QUI-557: un fallo tipado (p.ej. DISPATCH_NOTE_INSUFFICIENT_STOCK o
      // DISPATCH_NOTE_NO_SHIPPING_ADDRESS) ya trae código, mensaje y `details`
      // accionables. Reetiquetarlo mandaba al operador a revisar el estado de la
      // orden cuando el problema era de inventario o de dirección.
      if (err instanceof VendixHttpException) throw err;

      // Solo los errores NO tipados se envuelven: ahí sí no hay contrato que
      // preservar y el contexto del pool es lo único útil que podemos dar.
      throw new VendixHttpException(
        ErrorCodes.DSP_ORDER_STATE_001,
        `No se pudo crear la remisión de la orden #${order_id} para el pool de despacho. Revise la orden e intente publicarla de nuevo.`,
        {
          order_id,
          reason: 'send_to_pool_create_note_failed',
          cause: err instanceof Error ? err.message : String(err),
        },
      );
    }

    for (const payload of drafts.confirmed) {
      this.eventEmitter.emit('dispatch_note.confirmed', payload);
      confirmed_dispatch_notes.push({ id: payload.dispatch_note_id, order_id });
    }
    this.eventEmitter.emit('order.awaiting_carrier', { order_id, store_id });

    // Las que confirmó esta llamada: la pantalla imprime su tiquete.
    return {
      order_id,
      pooled_at: pooled_at.toISOString(),
      already_pooled: false,
      confirmed_dispatch_notes,
    };
  }

  /**
   * Remisiones confirmadas que siguen esperando repartidor. Si la respuesta de la
   * publicación se perdió, el reintento las devuelve y su tiquete puede salir.
   */
  private async pooledNotes(order_id: number): Promise<Array<{ id: number; order_id: number }>> {
    const notes = await this.prisma.dispatch_notes.findMany({
      where: {
        order_id,
        status: 'confirmed',
        direction: 'outbound',
        dispatch_route_stops: { none: activeStopWhere() },
        ...NOT_ANNEXED_REPLACEMENT_WHERE,
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return notes.map(({ id }) => ({ id, order_id }));
  }

  async getByOrder(order_id: number) {
    const dispatch_notes = await this.prisma.dispatch_notes.findMany({
      // Excluye remisiones anuladas: no consumen el pendiente por ítem
      // (ref 2026-06-25, cálculo de cantidad pendiente en el wizard).
      where: { order_id, status: { not: 'voided' } },
      orderBy: { created_at: 'desc' },
      include: {
        dispatch_note_items: {
          select: {
            id: true,
            product_id: true,
            product_variant_id: true,
            // Enlace exacto al renglón de la orden — necesario para descontar
            // el pendiente por ítem en order-items-step (ref 2026-06-25).
            sales_order_item_id: true,
            dispatched_quantity: true,
          },
        },
      },
    });

    // Con lo que ya volvió de cada una: las ventanas calculan ahí lo pendiente.
    return withReturnedUnits(this.prisma, order_id, dispatch_notes);
  }

  async getPendingInvoicing(query: DispatchNoteQueryDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;

    const where: any = {
      store_id,
      status: 'delivered',
    };

    if (query.customer_id) where.customer_id = Number(query.customer_id);
    if (query.date_from)
      where.emission_date = {
        ...(where.emission_date || {}),
        gte: new Date(query.date_from),
      };
    if (query.date_to)
      where.emission_date = {
        ...(where.emission_date || {}),
        lte: new Date(query.date_to),
      };

    const page = Number(query.page || 1);
    const limit = Number(query.limit || 20);

    const [data, total] = await Promise.all([
      this.prisma.dispatch_notes.findMany({
        where,
        include: {
          customer: {
            select: { id: true, first_name: true, last_name: true, legal_name: true },
          },
          dispatch_note_items: true,
        },
        orderBy: { emission_date: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.dispatch_notes.count({ where }),
    ]);

    return {
      data,
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async getByCustomerReport(query: DispatchNoteQueryDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;

    const where: any = { store_id };

    if (query.customer_id) where.customer_id = Number(query.customer_id);
    if (query.status) where.status = query.status;
    if (query.date_from)
      where.emission_date = {
        ...(where.emission_date || {}),
        gte: new Date(query.date_from),
      };
    if (query.date_to)
      where.emission_date = {
        ...(where.emission_date || {}),
        lte: new Date(query.date_to),
      };
    if (query.search) {
      where.OR = [
        { dispatch_number: { contains: query.search, mode: 'insensitive' } },
        { customer_name: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const page = Number(query.page || 1);
    const limit = Number(query.limit || 20);

    const [data, total] = await Promise.all([
      this.prisma.dispatch_notes.findMany({
        where,
        include: {
          customer: {
            select: { id: true, first_name: true, last_name: true, legal_name: true },
          },
          dispatch_note_items: {
            include: {
              product: { select: { id: true, name: true, sku: true } },
            },
          },
        },
        orderBy: { emission_date: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.dispatch_notes.count({ where }),
    ]);

    return {
      data,
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async getProfitabilityReport(query: DispatchNoteQueryDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;

    const where: any = {
      store_id,
      status: { in: ['delivered', 'invoiced'] },
    };

    if (query.customer_id) where.customer_id = Number(query.customer_id);
    if (query.date_from)
      where.emission_date = {
        ...(where.emission_date || {}),
        gte: new Date(query.date_from),
      };
    if (query.date_to)
      where.emission_date = {
        ...(where.emission_date || {}),
        lte: new Date(query.date_to),
      };

    const dispatch_notes = await this.prisma.dispatch_notes.findMany({
      where,
      include: {
        dispatch_note_items: true,
        invoice: {
          select: {
            id: true,
            invoice_number: true,
            total_amount: true,
            status: true,
          },
        },
      },
      orderBy: { emission_date: 'desc' },
    });

    const summary = {
      total_dispatched: dispatch_notes.reduce(
        (sum, dn) => sum + Number(dn.grand_total),
        0,
      ),
      total_invoiced: dispatch_notes
        .filter((dn) => dn.invoice)
        .reduce((sum, dn) => sum + Number(dn.invoice?.total_amount || 0), 0),
      gap: 0,
      dispatch_notes_count: dispatch_notes.length,
      invoiced_count: dispatch_notes.filter((dn) => dn.status === 'invoiced')
        .length,
      pending_count: dispatch_notes.filter((dn) => dn.status === 'delivered')
        .length,
    };
    summary.gap = summary.total_dispatched - summary.total_invoiced;

    return { summary, dispatch_notes };
  }
}
