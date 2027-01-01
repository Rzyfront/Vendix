import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { Order, OrderItem, Product } from '../../orders/interfaces/order.interface';
import {
  CreateDispatchFromOrderNewRouteDto,
  CreateDispatchFromOrderRouteAssignmentDto,
  DispatchNoteDirection,
  DispatchNoteSubtype,
  DispatchNoteReason,
  DISPATCH_SUBTYPE_BY_DIRECTION,
  DISPATCH_REASON_BY_SUBTYPE,
} from '../interfaces/dispatch-note.interface';
import {
  dispatchLineValue,
  dispatchPriceRatio,
  weighedLineTax,
} from '../../orders/utils/dispatch-line-value.util';
import type { DispatchNoteExcelUpload } from '../utils/dispatch-note-bulk-upload.util';
import { UNNAMED_CUSTOMER_LABEL } from '../../../../../shared/utils/customer-display-name.util';
import { documentLineKey, type MixedCost } from '../../settings/imports/services/document-lines.api';

// ============================================================================
// INTERFACES — order-first wizard (ref 2026-06-25)
// ============================================================================

export interface WizardCustomer {
  id: number;
  first_name: string;
  last_name: string;
  legal_name?: string | null;
  phone?: string;
  email?: string;
  document_number?: string;
}

export interface WizardItem {
  /** Order line id when the item comes from a sales order (order-first flow).
   *  Undefined for free-picker flows (transfer / purchase-receipt / return). */
  order_item_id?: number;
  product_id: number;
  product_name: string;
  product_sku?: string;
  product_image_url?: string;
  product_variant_id?: number;
  variant_name?: string;
  requires_serial_numbers: boolean;
  unit_price: number;
  /**
   * Unidades de precio por unidad despachada, solo en ítems de una orden que se
   * venden por peso, volumen o docena (`dispatchPriceRatio`). Ausente = 1.
   */
  price_ratio?: number;
  ordered_quantity: number;
  pending_quantity: number;
  dispatched_quantity: number;
  /**
   * Impuesto POR UNIDAD de precio, igual que `order_items.tax_amount_item`
   * (ADR-10) y que `discount_amount` de acá abajo. El total de la línea es
   * `tax_amount_unit × dispatched_quantity` y lo compone `totals`.
   *
   * NO es el `tax_amount` del DTO de creación, que es de LÍNEA: este campo
   * nunca viaja al backend — ningún payload del wizard lo envía (el carril de
   * orden va por `createFromOrder`, que recalcula el impuesto en el servidor).
   * Es un acumulador de pantalla. El nombre lleva el sufijo `_unit` justamente
   * para que no se lo confunda con el campo del DTO.
   */
  tax_amount_unit: number;
  /**
   * Impuesto de la línea COMPLETA de la orden, solo en productos pesados al
   * vender (`weighedLineTax`): reemplaza a `tax_amount_unit` y se reparte por
   * cantidad.
   */
  line_tax_total?: number;
  /** Descuento POR UNIDAD: `totals` lo multiplica por la cantidad despachada. */
  discount_amount: number;
  location_id?: number;
}

export interface WizardDetails {
  agreed_delivery_date?: string;
  dispatch_location_id?: number;
  dispatch_location_name?: string;
  notes?: string;
  internal_notes?: string;
  currency: string;
}

export type WizardRouteMode = 'none' | 'existing' | 'new';
export type WizardTerminalAction = 'draft' | 'confirm_route' | 'deliver' | 'confirm' | 'receive';

export interface WizardTotals {
  subtotal: number;
  discount: number;
  tax: number;
  grandTotal: number;
}

// ============================================================================
// SERVICE
// ============================================================================

/**
 * Bidirectional remisión wizard service (ref plan Remisiones Bidireccionales).
 *
 * customer_delivery (5): Tipo → Orden → Ítems y bodega → Ruta → Revisión.
 * inbound subtypes  (4): Tipo → Party → Ítems y bodega → Revisión.
 *
 * `@Injectable()` (not providedIn:'root') so each modal mount gets a
 * fresh instance.
 */
@Injectable()
export class DispatchNoteWizardService {
  /** Vive lo que el asistente, no lo que cada paso (se destruyen al navegar). */
  readonly destroyRef = inject(DestroyRef);

  // --- Bidirectional state (step 0) ---
  readonly direction = signal<DispatchNoteDirection>('outbound');
  readonly subtype = signal<DispatchNoteSubtype>('customer_delivery');
  readonly reason = signal<DispatchNoteReason | null>(null);

  readonly currentStep = signal<number>(0);
  readonly selectedOrder = signal<Order | null>(null);
  readonly customer = signal<WizardCustomer | null>(null);
  readonly items = signal<WizardItem[]>([]);

  /**
   * u5-20 — importación cuyas líneas ya están en `items`. `null` mientras no
   * se tomen y cada vez que los ítems se vacían (cambio de tipo, cierre).
   */
  readonly placedImport = signal<string | null>(null);
  /** u5-20 — avisos de esa importación ya cerrados, por línea (`documentLineDismissal`). */
  readonly dismissedImportNotices = signal<ReadonlySet<string>>(new Set());
  /**
   * u5-28 — por `documentLineKey`, unidades que venían sin costo y tomaron el
   * de otras del mismo producto.
   */
  readonly mixedImportCosts = signal<ReadonlyMap<string, MixedCost>>(new Map());
  /**
   * Productos de esa importación (id → qué buscar) que siguen sin su marca de
   * seriales ni su imagen: al volver al paso se piden solo estos.
   */
  readonly pendingImportMarks = signal<ReadonlyMap<number, string>>(new Map());
  /**
   * Importación cuyas marcas se están consultando: volver al paso no abre otra
   * consulta, y la de una importación que ya se dejó no frena la de la siguiente.
   */
  readonly importMarksLoading = signal<string | null>(null);

  // ── Verificación humana de los ítems precargados por IA (paso 2) ──────────
  // El bloque de verificación vive en el item-picker-step, pero el botón
  // "Siguiente" vive en el componente wizard. El estado va acá porque es el
  // único punto que ambos comparten.

  /** True cuando el escaneo de recibo con IA precargó ítems. */
  readonly aiPrefilled = signal(false);

  /** Verificación humana de esos ítems. */
  readonly aiAck = signal(false);

  /**
   * Contador que el paso observa para resaltar su bloque de verificación.
   * Es un contador y no un booleano a propósito: cada pulsación de "Siguiente"
   * debe volver a resaltar, y un booleano ya en `true` no emitiría cambio.
   */
  readonly aiAckAttention = signal(0);

  /**
   * QUI-1004 — Excel files imported into this note (purchase receipt). Each
   * one is registered in the bulk upload log once the note is created; a
   * list so two files loaded into the same note are both recorded.
   */
  readonly excelUploads = signal<DispatchNoteExcelUpload[]>([]);

  addExcelUpload(upload: DispatchNoteExcelUpload): void {
    this.excelUploads.update((list) => [...list, upload]);
  }
  readonly details = signal<WizardDetails>({ currency: 'COP' });

  readonly routeMode = signal<WizardRouteMode>('none');
  readonly selectedRouteId = signal<number | null>(null);
  /** Human label of the picked existing route (route_number · route_code) for the review step. */
  readonly selectedRouteLabel = signal<string | null>(null);
  readonly newRouteDraft = signal<CreateDispatchFromOrderNewRouteDto | null>(null);

  // Plan Despacho Economía — FASE 7 paso 20.
  // Modo dual quick-accept: si está activo (default), `dispatched_quantity`
  // se autocompleta con `pending_quantity` en cada nuevo ítem / nueva orden.
  // El usuario puede editar manualmente y el modo se preserva (no se revierte
  // al cambiar una línea individual).
  readonly quickAcceptEnabled = signal<boolean>(true);
  // --- Party signals (step 1 for non-customer_delivery subtypes) ---
  // transfer_out/in: from_location_id / to_location_id
  readonly fromLocationId = signal<number | null>(null);
  readonly toLocationId = signal<number | null>(null);
  // purchase_receipt: supplier + optional PO
  readonly supplierId = signal<number | null>(null);
  readonly supplierName = signal<string | null>(null);
  readonly purchaseOrderId = signal<number | null>(null);
  // customer_return: customer + related dispatch
  readonly customerId = signal<number | null>(null);
  readonly customerName = signal<string | null>(null);
  readonly relatedDispatchId = signal<number | null>(null);

  // --- Step labels derived from subtype (ref R4a) ---
  // 'Items' + 'Detalles' se fusionan en 'Ítems y bodega' (bodega origen = ítems).
  // customer_delivery  (5 pasos): [Tipo, Orden, Ítems y bodega, Ruta, Revisión]
  // transfer_out/in    (4 pasos): [Tipo, Origen/Destino, Ítems y bodega, Revisión]
  // purchase_receipt   (4 pasos): [Tipo, Proveedor, Ítems y bodega, Revisión]
  // customer_return    (4 pasos): [Tipo, Cliente+Remisión, Ítems y bodega, Revisión]
  readonly stepLabels = computed<string[]>(() => {
    switch (this.subtype()) {
      case 'customer_delivery':
        return ['Tipo', 'Orden', 'Ítems y bodega', 'Ruta', 'Revisión'];
      case 'transfer_out':
      case 'transfer_in':
        return ['Tipo', 'Origen/Destino', 'Ítems y bodega', 'Revisión'];
      case 'purchase_receipt':
        return ['Tipo', 'Proveedor', 'Ítems y bodega', 'Revisión'];
      case 'customer_return':
        return ['Tipo', 'Cliente y Remisión', 'Ítems y bodega', 'Revisión'];
      default:
        return ['Tipo', 'Orden', 'Ítems y bodega', 'Ruta', 'Revisión'];
    }
  });

  readonly totalSteps = computed<number>(() => this.stepLabels().length);

  readonly lastStepIndex = computed<number>(() => this.totalSteps() - 1);

  readonly totals = computed<WizardTotals>(() => {
    let subtotal = 0;
    let discount = 0;
    let tax = 0;
    for (const item of this.items()) {
      subtotal += this.lineValue(item);
      discount += item.discount_amount * item.dispatched_quantity;
      // `tax_amount_unit` es POR UNIDAD: el impuesto de la línea se compone acá
      // multiplicando por la cantidad despachada, igual que subtotal y
      // descuento. Así el pie sigue vivo cuando el usuario edita la cantidad
      // (`updateItemQuantity`, `acceptAllPending` y `clearAll` sólo tocan
      // `dispatched_quantity`; si el impuesto se guardara ya compuesto quedaría
      // congelado en el valor de la semilla).
      tax += this.lineTax(item);
    }
    return { subtotal, discount, tax, grandTotal: subtotal - discount + tax };
  });

  /** Valor de la línea por lo que se despacha, sin impuesto. */
  lineValue(item: WizardItem): number {
    return dispatchLineValue(item.unit_price, item.dispatched_quantity, item.price_ratio);
  }

  /** Impuesto de la línea por lo que se despacha. */
  private lineTax(item: WizardItem): number {
    if (item.line_tax_total != null && item.ordered_quantity > 0) {
      // Misma cuenta y redondeo del servidor al guardar (`shareOfOrderLine`).
      const share = (item.line_tax_total * item.dispatched_quantity) / item.ordered_quantity;
      return Math.round(share * 100) / 100;
    }
    return dispatchLineValue(item.tax_amount_unit, item.dispatched_quantity, item.price_ratio);
  }

  // canProceed por índice (customer_delivery: 5 pasos; inbound: 4 pasos):
  // 0 Tipo · 1 Party · 2 Ítems y bodega · 3 Ruta|Revisión · 4 Revisión (solo customer_delivery)
  readonly canProceed = computed<boolean>(() => {
    const step = this.currentStep();
    const sub = this.subtype();

    switch (step) {
      case 0: {
        // Tipo — direction/subtype always have valid defaults.
        return true;
      }
      case 1: {
        // Party step — varies by subtype.
        switch (sub) {
          case 'customer_delivery': {
            const order = this.selectedOrder();
            return !!order && (order.order_items?.length ?? 0) > 0;
          }
          case 'transfer_out':
            return !!this.fromLocationId() && !!this.toLocationId();
          case 'transfer_in':
            return !!this.fromLocationId() && !!this.toLocationId();
          case 'purchase_receipt':
            return !!this.supplierId();
          case 'customer_return':
            return !!this.customerId();
          default:
            return false;
        }
      }
      case 2: {
        // Ítems y bodega — ítems válidos Y bodega de origen elegida (fusión).
        const its = this.items();
        if (its.length === 0) return false;
        // order-first: clamp to pending_quantity; free-picker: just > 0.
        const itemsValid =
          sub === 'customer_delivery'
            ? its.every(
                (i) => i.dispatched_quantity > 0 && i.dispatched_quantity <= i.pending_quantity,
              )
            : its.every((i) => i.dispatched_quantity > 0);
        return itemsValid && !!this.details().dispatch_location_id;
      }
      case 3: {
        // customer_delivery: Ruta; inbound subtypes: Revisión (index 3).
        if (sub === 'customer_delivery') {
          const mode = this.routeMode();
          if (mode === 'none') return true;
          if (mode === 'existing') return !!this.selectedRouteId();
          if (mode === 'new') {
            const draft = this.newRouteDraft();
            return !!draft && !!draft.driver_user_id && !!draft.planned_date;
          }
          return false;
        }
        return true;
      }
      case 4:
        // Revisión (customer_delivery only — 5-step flow).
        return true;
      default:
        return false;
    }
  });

  readonly stepsConfig = computed(() =>
    this.stepLabels().map((label, i) => ({
      label,
      completed: i < this.currentStep(),
    })),
  );

  readonly hasSerializedItems = computed<boolean>(() =>
    this.items().some((i) => i.requires_serial_numbers),
  );

  // --- Bidirectional setters (step 0) ---

  setDirection(d: DispatchNoteDirection): void {
    this.direction.set(d);
    // Reset subtype to the first valid one for the new direction, and
    // clear reason since it may not be valid for the new subtype.
    const validSubtypes = DISPATCH_SUBTYPE_BY_DIRECTION[d];
    if (!validSubtypes.includes(this.subtype())) {
      this.subtype.set(validSubtypes[0]);
    }
    this.reason.set(null);
    // Reset party + order state — the party step changes shape per subtype.
    this._resetParty();
    this.clearSelectedOrder();
  }

  setSubtype(s: DispatchNoteSubtype): void {
    // Validate that s is valid for the current direction.
    const valid = DISPATCH_SUBTYPE_BY_DIRECTION[this.direction()];
    if (!valid.includes(s)) return;
    this.subtype.set(s);
    // Clear reason if the new subtype has no reason catalog or the
    // current reason is not in the new subtype's catalog.
    const reasons = DISPATCH_REASON_BY_SUBTYPE[s];
    if (!reasons || (this.reason() && !reasons.includes(this.reason()!))) {
      this.reason.set(null);
    }
    // Reset party + order state — party step changes shape per subtype.
    this._resetParty();
    this.clearSelectedOrder();
  }

  setReason(r: DispatchNoteReason | null): void {
    if (r === null) {
      this.reason.set(null);
      return;
    }
    // Validate that r is valid for the current subtype.
    const reasons = DISPATCH_REASON_BY_SUBTYPE[this.subtype()];
    if (!reasons || !reasons.includes(r)) return;
    this.reason.set(r);
  }

  // --- Free item picker (inbound / standalone flows) ---

  addItem(item: WizardItem): void {
    this.items.update((current) => [...current, item]);
  }

  removeItem(index: number): void {
    const removed = this.items()[index];
    this.items.update((current) => current.filter((_, i) => i !== index));
    if (!removed) return;
    // El aviso de costo era de ese ítem: uno agregado después no lo hereda.
    const key = documentLineKey(removed.product_id, removed.product_variant_id);
    if (!this.mixedImportCosts().has(key)) return;
    this.mixedImportCosts.update((mixed) => new Map([...mixed].filter(([line]) => line !== key)));
  }

  updateFreeItemQuantity(index: number, dispatchedQuantity: number): void {
    this.items.update((current) =>
      current.map((item, i) => {
        if (i !== index) return item;
        const clamped = Math.max(0, dispatchedQuantity);
        return { ...item, dispatched_quantity: clamped, ordered_quantity: clamped };
      }),
    );
  }

  updateFreeItemPrice(index: number, unitPrice: number): void {
    this.items.update((current) =>
      current.map((item, i) =>
        i === index ? { ...item, unit_price: Math.max(0, unitPrice) } : item,
      ),
    );
  }

  // --- Party setters (step 1 for non-customer_delivery subtypes) ---

  setFromLocationId(id: number | null): void {
    this.fromLocationId.set(id);
  }

  setToLocationId(id: number | null): void {
    this.toLocationId.set(id);
  }

  setSupplier(id: number | null, name?: string): void {
    this.supplierId.set(id);
    this.supplierName.set(name ?? null);
    // Reset PO when supplier changes.
    this.purchaseOrderId.set(null);
  }

  setPurchaseOrderId(id: number | null): void {
    this.purchaseOrderId.set(id);
  }

  setCustomerParty(id: number | null, name?: string): void {
    this.customerId.set(id);
    this.customerName.set(name ?? null);
    // Reset related dispatch when customer changes.
    this.relatedDispatchId.set(null);
  }

  setRelatedDispatchId(id: number | null): void {
    this.relatedDispatchId.set(id);
  }

  private _resetParty(): void {
    this.fromLocationId.set(null);
    this.toLocationId.set(null);
    this.supplierId.set(null);
    this.supplierName.set(null);
    this.purchaseOrderId.set(null);
    this.customerId.set(null);
    this.customerName.set(null);
    this.relatedDispatchId.set(null);
  }

  // --- Navigation ---
  nextStep(): void {
    const c = this.currentStep();
    if (c < this.lastStepIndex() && this.canProceed()) {
      this.currentStep.set(c + 1);
    }
  }
  previousStep(): void {
    const c = this.currentStep();
    if (c > 0) this.currentStep.set(c - 1);
  }
  goToStep(step: number): void {
    if (step >= 0 && step < this.totalSteps()) {
      this.currentStep.set(step);
    }
  }

  // --- Order selection (step 0) ---
  setSelectedOrder(
    order: Order,
    existingDispatchedByItem: Map<number, number> = new Map(),
  ): void {
    this.selectedOrder.set(order);

    const user = (order as any).users;
    if (user) {
      this.customer.set({
        id: user.id,
        first_name: user.first_name,
        last_name: user.last_name,
        legal_name: user.legal_name,
        phone: user.phone,
        email: user.email,
        document_number: user.document_number,
      });
    } else if (order.customer_id) {
      this.customer.set({
        id: order.customer_id,
        first_name: '',
        last_name: UNNAMED_CUSTOMER_LABEL,
      });
    }

    const newItems: WizardItem[] = (order.order_items ?? [])
      // Un ítem libre no tiene producto y no cabe en una remisión.
      .filter((oi: OrderItem) => oi.product_id !== null)
      .map((oi: OrderItem) => {
      const product: Product | undefined = oi.products;
      const already = existingDispatchedByItem.get(oi.id) ?? 0;
      // Lo reembolsado ya no se debe: la misma cuenta del servidor.
      const pending = Math.max(0, oi.quantity - Number(oi.refunded_qty ?? 0) - already);
      // Plan Despacho Economía — FASE 7 paso 20. Quick-accept:
      // si el modo está activo, autocompletamos dispatched_quantity con
      // pending; el usuario puede editar después sin perder el modo.
      const dispatched = this.quickAcceptEnabled() ? pending : 0;
      return {
        order_item_id: oi.id,
        product_id: oi.product_id,
        product_name: oi.product_name,
        product_sku: product?.sku,
        product_image_url: product?.image_url,
        product_variant_id: oi.product_variant_id,
        variant_name: oi.variant_attributes,
        requires_serial_numbers: !!product?.requires_serial_numbers,
        unit_price: oi.unit_price,
        price_ratio: dispatchPriceRatio(oi),
        ordered_quantity: oi.quantity,
        pending_quantity: pending,
        dispatched_quantity: dispatched,
        // `order_items.tax_amount_item` ya es POR UNIDAD (ADR-10) y este campo
        // también, así que se copia sin escalar: prorratearlo acá lo dividía
        // entre la cantidad una vez de más y el pie mostraba el impuesto de UNA
        // unidad para toda la línea.
        tax_amount_unit: oi.tax_amount_item ?? 0,
        line_tax_total: weighedLineTax(oi),
        discount_amount: 0,
      };
    });
    this.items.set(newItems);

    this.details.update((d) => ({
      ...d,
      agreed_delivery_date: (order as any).agreed_delivery_date ?? d.agreed_delivery_date,
    }));

    this.routeMode.set('none');
    this.selectedRouteId.set(null);
    this.selectedRouteLabel.set(null);
    this.newRouteDraft.set(null);
  }

  clearSelectedOrder(): void {
    this.selectedOrder.set(null);
    this.customer.set(null);
    this.items.set([]);
    this.placedImport.set(null);
    this.dismissedImportNotices.set(new Set());
    this.mixedImportCosts.set(new Map());
    this.pendingImportMarks.set(new Map());
    this.importMarksLoading.set(null);
  }

  updateItemQuantity(orderItemId: number, dispatchedQuantity: number): number {
    let clamped = dispatchedQuantity;
    this.items.update((current) =>
      current.map((item) => {
        if (item.order_item_id !== orderItemId) return item;
        const max = item.pending_quantity;
        clamped = Math.max(0, Math.min(max, dispatchedQuantity));
        return { ...item, dispatched_quantity: clamped };
      }),
    );
    return clamped;
  }

  /**
   * Plan Despacho Economía — FASE 7 paso 20. Quick-accept masivo:
   * pone `dispatched_quantity = pending_quantity` en todas las líneas
   * (excepto las que ya tienen `pending = 0`, que se mantienen en 0).
   */
  quickAcceptAll(): void {
    this.items.update((current) =>
      current.map((item) => ({
        ...item,
        dispatched_quantity: Math.max(0, item.pending_quantity ?? 0),
      })),
    );
  }

  /**
   * Limpia todas las cantidades (modo granular). Complementa
   * `quickAcceptEnabled=false` para que el usuario pueda resetear.
   */
  clearQuantities(): void {
    this.items.update((current) =>
      current.map((item) => ({ ...item, dispatched_quantity: 0 })),
    );
  }
  setDetails(partial: Partial<WizardDetails>): void {
    this.details.update((d) => ({ ...d, ...partial }));
  }

  setRouteMode(mode: WizardRouteMode): void {
    this.routeMode.set(mode);
    if (mode === 'none') {
      this.selectedRouteId.set(null);
      this.selectedRouteLabel.set(null);
      this.newRouteDraft.set(null);
    } else if (mode === 'existing') {
      this.newRouteDraft.set(null);
    } else if (mode === 'new') {
      this.selectedRouteId.set(null);
      this.selectedRouteLabel.set(null);
    }
  }

  setSelectedRouteId(routeId: number | null, label: string | null = null): void {
    this.selectedRouteId.set(routeId);
    this.selectedRouteLabel.set(routeId == null ? null : label);
  }

  setNewRouteDraft(draft: CreateDispatchFromOrderNewRouteDto | null): void {
    this.newRouteDraft.set(draft);
  }

  buildRouteAssignment(): CreateDispatchFromOrderRouteAssignmentDto | undefined {
    const mode = this.routeMode();
    if (mode === 'none') return undefined;
    if (mode === 'existing') {
      const id = this.selectedRouteId();
      if (!id) return undefined;
      return { mode: 'existing', route_id: id };
    }
    const draft = this.newRouteDraft();
    if (!draft) return undefined;
    return { mode: 'new', new_route: draft };
  }

  /**
   * Codifica la regla de negocio: con ruta → 'confirmed'; sin ruta → 'draft'.
   * El estado destino de la remisión se deriva del modo de ruta elegido.
   */
  deriveTargetStatus(): 'draft' | 'confirmed' {
    return this.routeMode() !== 'none' ? 'confirmed' : 'draft';
  }

  /**
   * True si el paso actual muestra datos precargados por IA que el usuario
   * todavía no verificó. Deliberadamente NO forma parte de `canProceed()`: el
   * botón debe seguir habilitado para que el clic pueda llevar al usuario a la
   * casilla en vez de quedar inerte.
   */
  readonly needsAiAck = computed<boolean>(
    () => this.currentStep() === 2 && this.aiPrefilled() && !this.aiAck(),
  );

  /** Pide al paso que resalte y enfoque su bloque de verificación. */
  requestAiAckAttention(): void {
    this.aiAckAttention.update((n) => n + 1);
  }

  reset(): void {
    this.currentStep.set(0);
    this.aiPrefilled.set(false);
    this.aiAck.set(false);
    this.excelUploads.set([]);
    this.direction.set('outbound');
    this.subtype.set('customer_delivery');
    this.reason.set(null);
    this.selectedOrder.set(null);
    this.customer.set(null);
    this.items.set([]);
    this.placedImport.set(null);
    this.dismissedImportNotices.set(new Set());
    this.mixedImportCosts.set(new Map());
    this.pendingImportMarks.set(new Map());
    this.importMarksLoading.set(null);
    this.details.set({ currency: 'COP' });
    this.routeMode.set('none');
    this.selectedRouteId.set(null);
    this.selectedRouteLabel.set(null);
    this.newRouteDraft.set(null);
    this._resetParty();
  }
}
