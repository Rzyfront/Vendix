import { Injectable, Logger } from '@nestjs/common';
import { print_format_type_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../common/services/s3.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { customerDisplayName } from '../../../../common/helpers/customer-display-name.helper';
import { IDocumentDataProvider } from '../interfaces/document-data-provider.interface';
import { RecentDocumentSummary } from '../interfaces/document-index.interface';
import {
  StandardPrintDataModel,
  StandardPrintItem,
} from '../interfaces/standard-print-data.model';
import { PrintTokenDefinition } from '../interfaces/print-format.interface';
import { stripBookingMarker } from '../../../../common/utils/booking-note-marker.util';
import { printedVariantAttributes } from '../lib/printed-variant-attributes';
import { formatTicketLineAddOns } from './pos-sale-ticket.provider';
import {
  formatTicketDispatchPackage,
  formatTicketLineQuantity,
  formatTicketPortionQuantity,
  hasPartialCountUnit,
  withCurrentSaleUnit,
  type UnitCatalog,
} from './ticket-line-quantity.util';
import { signStoreLogoUrl } from '../lib/print-logo.util';
import {
  DEFAULT_STORE_TIMEZONE,
  formatStoreDate,
  formatStoreTime,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import {
  DISPATCH_TRANSPORTER_STOPS_SELECT,
  resolveDispatchTransporter,
} from '../../dispatch-notes/utils/dispatch-transporter.util';

/**
 * CP-DTLP-20260827 — Tiquete de Despacho (dispatch_ticket).
 *
 * Lector de la orden de venta para emitir el undécimo formato del Hub
 * enriquecido. NO es fiscal: contiene cliente, dirección de envío y
 * productos por línea con cantidad pedida y cantidad despachada, sin
 * totales ni CUFE/QR. El compositor (print-layout-composer.service.ts)
 * es el que pinta el HTML térmico 80mm a partir de este modelo.
 *
 * Por qué `as print_format_type_enum`: schema.prisma no lista
 * `dispatch_ticket` todavía; el valor entra al enum de Postgres con la
 * migración 20260827120000_add_dispatch_ticket_to_enum. `prisma generate`
 * se correrá más tarde y regenerará el cliente con el valor ya tipado;
 * mientras tanto, el cast mantiene tsc en verde.
 */
@Injectable()
export class DispatchTicketDataProvider implements IDocumentDataProvider {
  readonly formatType: print_format_type_enum =
    'dispatch_ticket' as unknown as print_format_type_enum;

  private readonly logger = new Logger(DispatchTicketDataProvider.name);

  // `s3Service` opcional en la firma: los specs de este provider lo
  // instancian con un solo argumento (`new DispatchTicketDataProvider(prisma)`)
  // y en runtime Nest siempre lo inyecta (`print-formats.module.ts` importa
  // `S3Module`).
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3Service?: S3Service,
  ) {}

  async fetchDocumentData(
    storeId: number,
    documentId: number | string,
  ): Promise<StandardPrintDataModel> {
    const id = Number(documentId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_DOCUMENT_NOT_FOUND_001,
        `Invalid document id: ${documentId}`,
      );
    }

    const order = await this.prisma.orders.findFirst({
      where: { id, store_id: storeId },
      include: {
        order_items: {
          // Lo cancelado no se entrega (contrato de `order_items.cancelled_at`).
          where: { cancelled_at: null },
          include: {
            // Unidad de lo que se pesa y contenido de la caja (mismos datos que el recibo).
            products: {
              select: { stock_uom: { select: { code: true, dimension: true } } },
            },
            // Mesas y cotizaciones no copian la variante a la línea.
            product_variants: { select: { name: true, attributes: true } },
            order_item_options: {
              select: { option_name: true, note: true },
              orderBy: { id: 'asc' },
            },
          },
        },
        users: true,
        addresses_orders_shipping_address_idToaddresses: true,
        stores: {
          include: {
            addresses: { take: 1 },
            organizations: true,
          },
        },
        // Cantidades despachadas por línea vienen del último despacho
        // (status NOT IN {draft, voided}) del que esta orden es origen.
        // Si la orden aún no se ha despachado, dispatched_qty queda en 0
        // y el tiquete imprime "0 / N pedida" — el operador de bodega lo
        // sabe leer.
        dispatch_notes: {
          where: { status: { notIn: ['draft', 'voided'] } },
          // QUI-889 (rev 868) — la "última" es por instante real de despacho
          // (`confirmed_at`, nulos al final) y luego creación. `emission_date`
          // NO sirve: el formulario la guarda como solo-fecha (medianoche
          // UTC) e imprimiría el día anterior 7 p. m. en Bogotá.
          orderBy: [
            { confirmed_at: { sort: 'desc', nulls: 'last' } },
            { created_at: 'desc' },
          ],
          take: 1,
          include: {
            dispatch_note_items: true,
            // QUI-1022 — misma fuente del transportador que la remisión.
            dispatch_route_stops: DISPATCH_TRANSPORTER_STOPS_SELECT,
          },
        },
      },
    });

    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_DOCUMENT_NOT_FOUND_001,
        `Order ${id} not found in store ${storeId}`,
      );
    }

    // Firmado acá (única llamada async del flujo) — `mapOrderToDispatchTicket`
    // es un mapeador puro y síncrono, no puede tener un `await` adentro.
    const signedLogoUrl = await signStoreLogoUrl(this.s3Service, order.stores?.logo_url, this.logger);
    // B17 — fecha/hora del documento en la zona de la tienda, no la del contenedor.
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const units = await this.loadUnits(order.order_items);
    return this.mapOrderToDispatchTicket(order, signedLogoUrl, tz, units);
  }

  /** Catálogo global de unidades; solo se lee si alguna línea anotó la suya. */
  private async loadUnits(
    lines: ReadonlyArray<{ sale_unit_code_snapshot?: string | null }> = [],
  ): Promise<UnitCatalog> {
    if (!lines.some((line) => line.sale_unit_code_snapshot)) return new Map();
    const rows = await this.prisma.units_of_measure.findMany({
      select: { code: true, factor_to_base: true, dimension: true },
    });
    return new Map(
      rows.map((unit) => [
        unit.code.toLowerCase(),
        { factor: Number(unit.factor_to_base), isCount: unit.dimension === 'count' },
      ]),
    );
  }

  async getSampleData(_storeId?: number): Promise<StandardPrintDataModel> {
    return {
      store: {
        name: 'Tienda de Despacho Demo',
        legal_name: 'Comercializadora Vendix S.A.S.',
        tax_id: '900.123.456-7',
        phone: '+57 601 555 1234',
        email: 'despachos@vendix-demo.co',
        address: 'Calle 100 #15-20',
        city: 'Bogotá D.C.',
      },
      customer: {
        name: 'Cliente Demo Despacho',
        tax_id: '79.123.456-7',
        phone: '+57 311 555 9988',
        email: 'compras@cliente-demo.co',
        address: 'Calle 50 #10-20, Apto 301, Bogotá D.C.',
        address_line1: 'Calle 50 #10-20',
        address_line2: 'Apto 301',
        city: 'Bogotá D.C.',
      },
      document: {
        id: 1,
        number: 'DISP-2026-0001',
        date: new Date().toISOString(),
        date_formatted: new Date().toLocaleDateString('es-CO'),
        time: '10:30',
        state: 'preparing',
        state_label: 'En preparación',
        notes: 'Verificar empaque antes de despacho. Frágil.',
      },
      // C.2 (ADR-12, G-09) — irrelevante en la práctica: `unit_price` es
      // siempre 0 en este formato, así que la magnitud declarada no cambia
      // lo que se pinta. `taxable_base`/`false` por default de R-2: no hay
      // settings de tienda/organización en memoria (C.1 no las incluyó
      // aquí) para resolver el gate fiscal real.
      money_basis: 'taxable_base',
      prints_vat_breakdown: false,
      items: [
        {
          index: 1,
          product_name: 'Producto A — Camiseta Polo Azul',
          variant_sku: 'SKU-001',
          variant_attributes: 'Talla: M',
          addons: [{ name: 'Estampado', note: 'en la espalda' }],
          notes: 'Empacar para regalo',
          quantity: 2,
          dispatched_qty: 0,
          unit_price: 0,
          unit_price_formatted: '',
          total_price: 0,
          total_price_formatted: '',
        },
        {
          index: 2,
          product_name: 'Producto B — Pantalón Jean Slim',
          variant_sku: 'SKU-002',
          quantity: 1,
          dispatched_qty: 1,
          unit_price: 0,
          unit_price_formatted: '',
          total_price: 0,
          total_price_formatted: '',
        },
        {
          index: 3,
          product_name: 'Producto C — Gorra Bordada (parcial)',
          variant_sku: 'SKU-003',
          quantity: 3,
          dispatched_qty: 2,
          unit_price: 0,
          unit_price_formatted: '',
          total_price: 0,
          total_price_formatted: '',
        },
        {
          index: 4,
          product_name: 'Producto D — Gaseosa',
          variant_sku: 'SKU-004',
          package_label: '2 cajas ×6 (12 unidades)',
          quantity: 2,
          dispatched_qty: 2,
          unit_price: 0,
          unit_price_formatted: '',
          total_price: 0,
          total_price_formatted: '',
        },
        {
          index: 5,
          product_name: 'Producto E — Queso',
          variant_sku: 'SKU-005',
          quantity: 750,
          quantity_formatted: '750 g',
          dispatched_qty: 750,
          dispatched_qty_formatted: '750 g',
          unit_price: 0,
          unit_price_formatted: '',
          total_price: 0,
          total_price_formatted: '',
        },
      ],
      taxes: [],
      totals: {
        subtotal: 0,
        subtotal_formatted: '',
        discount_total: 0,
        discount_total_formatted: '',
        shipping_total: 0,
        shipping_total_formatted: '',
        tax_total: 0,
        tax_total_formatted: '',
        grand_total: 0,
        grand_total_formatted: '',
      },
      custom_variables: {
        // [print-editor-dsk P1.5] Antes P1.5 el sample publicaba dos mapas por
        // SKU (`ordered_qty_by_sku` y `dispatched_qty_by_sku`) aquí para que
        // el compositor los resolviera. Pero las columnas del seed (P1.5)
        // apuntan directamente a `items[].variant_sku`, `items[].quantity` y
        // `items[].dispatched_qty` — los campos reales del StandardPrintItem
        // que el propio sample ya rellena. Mantener los mapas en paralelo era
        // dos copias de la misma verdad que se desincronizan fácil.
        ordered_qty_by_sku: {
          'SKU-001': 2,
          'SKU-002': 1,
          'SKU-003': 3,
          'SKU-004': 2,
          'SKU-005': 750,
        },
        // QUI-1022 — transportador de ejemplo para la vista previa del editor.
        courier_name: 'Carlos Gómez',
        driver_name: 'Carlos Gómez',
        route_number: 'RUT-0001',
        vehicle_plate: 'ABC123',
      },
    } as unknown as StandardPrintDataModel;
  }

  getAvailableTokens(): PrintTokenDefinition[] {
    return [
      { token: '{{document.number}}', path: 'document.number', description: 'Número de la orden / tiquete', example: 'DISP-2026-0001' },
      { token: '{{customer.name}}', path: 'customer.name', description: 'Nombre del cliente', example: 'Juan Pérez' },
      { token: '{{customer.address}}', path: 'customer.address', description: 'Dirección completa de entrega', example: 'Calle 50 #10-20, Apto 301, Bogotá' },
      { token: '{{items[].variant_sku}}', path: 'items[].variant_sku', description: 'SKU del producto despachado', example: 'SKU-001', insert: '{{#each items}}{{variant_sku}}{{/each}}' },
      { token: '{{items[].product_name}}', path: 'items[].product_name', description: 'Nombre del producto despachado', example: 'Camiseta Polo Azul', insert: '{{#each items}}{{product_name}}{{/each}}' },
      { token: '{{items[].quantity}}', path: 'items[].quantity', description: 'Cantidad pedida (de la orden)', example: '3', insert: '{{#each items}}{{quantity}}{{/each}}' },
      { token: '{{items[].dispatched_qty}}', path: 'items[].dispatched_qty', description: 'Cantidad despachada (del último despacho)', example: '2', insert: '{{#each items}}{{dispatched_qty}}{{/each}}' },
      { token: '{{items[].quantity_formatted}}', path: 'items[].quantity_formatted', description: 'Cantidad pedida con su unidad', example: '750 g', insert: '{{#each items}}{{quantity_formatted}}{{/each}}' },
      { token: '{{items[].dispatched_qty_formatted}}', path: 'items[].dispatched_qty_formatted', description: 'Cantidad despachada con su unidad', example: '750 g', insert: '{{#each items}}{{dispatched_qty_formatted}}{{/each}}' },
      { token: '{{items[].package_label}}', path: 'items[].package_label', description: 'Cajas y su contenido', example: '2 cajas ×6 (12 unidades)', insert: '{{#each items}}{{package_label}}{{/each}}' },
      { token: '{{items[].variant_attributes}}', path: 'items[].variant_attributes', description: 'Variante del producto', example: 'Talla: M', insert: '{{#each items}}{{variant_attributes}}{{/each}}' },
      { token: '{{items[].notes}}', path: 'items[].notes', description: 'Nota de la línea', example: 'Sin cebolla', insert: '{{#each items}}{{notes}}{{/each}}' },
      { token: '{{custom_variables.courier_name}}', path: 'custom_variables.courier_name', description: 'Quien lleva el pedido: conductor de la ruta o, sin ruta, domiciliario de la entrega rápida', example: 'Juan Pérez' },
      { token: '{{custom_variables.driver_name}}', path: 'custom_variables.driver_name', description: 'Conductor de la ruta (interno o externo), igual que la remisión', example: 'Carlos Gómez' },
      { token: '{{custom_variables.route_number}}', path: 'custom_variables.route_number', description: 'Número de la ruta de despacho', example: 'RUT-0001' },
      { token: '{{custom_variables.vehicle_plate}}', path: 'custom_variables.vehicle_plate', description: 'Placa del vehículo de la ruta', example: 'ABC123' },
      { token: '{{store.name}}', path: 'store.name', description: 'Nombre comercial de la tienda', example: 'Tienda Principal' },
    ];
  }

  /**
   * [print-editor-dsk P3.1] — Tiquete de despacho sin totales (es logística,
   * no factura): el picker sólo necesita el número de orden y la fecha. Sin
   * `total_formatted` a propósito para no inducir al usuario a esperar un
   * cobro en la comanda.
   */
  async listRecent(
    storeId: number,
    limit: number,
  ): Promise<RecentDocumentSummary[]> {
    const rows = await this.prisma.orders.findMany({
      where: { store_id: storeId },
      orderBy: { created_at: 'desc' },
      take: limit,
      select: {
        id: true,
        order_number: true,
        created_at: true,
      },
    });
    const fmt = new Intl.DateTimeFormat('es-CO', {
      dateStyle: 'short',
      timeStyle: 'short',
    });
    return rows.map((r) => ({
      id: r.id,
      number: String(r.order_number),
      date_formatted: r.created_at ? fmt.format(new Date(r.created_at)) : '',
    }));
  }

  // ============================================================
  // Mapeo interno
  // ============================================================

  /**
   * QUI-889 (rev 868) — instante real del despacho de una remisión:
   * `confirmed_at`, luego su `created_at`. `null` = sin instante usable.
   * NUNCA `emission_date`: el formulario la guarda como solo-fecha.
   */
  private dispatchInstant(note: any | undefined): Date | null {
    if (!note) return null;
    const raw = note.confirmed_at ?? note.created_at;
    if (!raw) return null;
    const at = new Date(raw);
    return Number.isNaN(at.getTime()) ? null : at;
  }

  private mapOrderToDispatchTicket(
    order: any,
    signedLogoUrl?: string,
    tz: string = DEFAULT_STORE_TIMEZONE,
    units: UnitCatalog = new Map(),
  ): StandardPrintDataModel {
    const store = order.stores || {};
    const org = store.organizations || {};
    const storeAddr = store.addresses?.[0] || {};
    const customer = order.users || {};

    // Construir un índice sku -> dispatched_qty a partir del último despacho
    // no anulado, para mezclarlo en cada item de la orden.
    const latestDispatch = (order.dispatch_notes || [])[0] as any | undefined;

    // QUI-1022 — transportador de la última remisión con el MISMO resolvedor
    // que el PDF de la remisión (parada no liberada de ruta no anulada).
    const transporter = resolveDispatchTransporter(
      latestDispatch?.dispatch_route_stops,
    );
    const handwrittenCourier =
      typeof latestDispatch?.courier_name === 'string' &&
      latestDispatch.courier_name.trim()
        ? latestDispatch.courier_name.trim()
        : undefined;
    // Conductor de la ruta primero; sin conductor de ruta, el domiciliario
    // escrito a mano (QUI-820) gana como antes.
    const effectiveCourier = transporter?.driver_name || handwrittenCourier;

    const items: StandardPrintItem[] = (order.order_items || []).map(
      (it: any, idx: number) => {
        const orderedQty = Number(it.quantity || 0);
        // dispatched_qty del último despacho no anulado (si existe).
        // Como dispatch_note_items.sales_order_item_id enlaza con el item de
        // la orden, lo usamos para encontrar la línea exacta.
        const matchingDispatchItem = latestDispatch?.dispatch_note_items?.find(
          (d: any) => d.sales_order_item_id === it.id,
        );
        const dispatchedQty = matchingDispatchItem
          ? Number(matchingDispatchItem.dispatched_quantity || 0)
          : 0;
        const line = withCurrentSaleUnit(it, units);
        const inPieces = hasPartialCountUnit(line, dispatchedQty, units);

        return {
          index: idx + 1,
          product_name: it.product_name,
          variant_sku: it.variant_sku || undefined,
          variant_attributes:
            printedVariantAttributes(it.variant_attributes) ??
            printedVariantAttributes(it.product_variants?.attributes) ??
            (it.product_variants?.name?.trim() || undefined),
          package_label: formatTicketDispatchPackage(it, dispatchedQty),
          addons: formatTicketLineAddOns(it.order_item_options),
          notes: stripBookingMarker(it.notes),
          quantity: orderedQty,
          quantity_formatted:
            (inPieces ? undefined : formatTicketLineQuantity(line)) ??
            String(orderedQty),
          dispatched_qty: dispatchedQty,
          dispatched_qty_formatted:
            (inPieces
              ? undefined
              : formatTicketPortionQuantity(line, dispatchedQty)) ??
            String(dispatchedQty),
          unit_price: 0,
          unit_price_formatted: '',
          total_price: 0,
          total_price_formatted: '',
        };
      },
    );

    const customerAddress = this.resolveCustomerAddress(order);

    return {
      store: {
        name: store.name || 'Vendix',
        legal_name: store.legal_name || org.legal_name,
        tax_id: org.tax_id,
        phone: store.phone,
        email: store.email,
        address: storeAddr.address_line1
          ? `${storeAddr.address_line1} ${storeAddr.address_line2 || ''}`.trim()
          : undefined,
        address_line1: storeAddr.address_line1,
        address_line2: storeAddr.address_line2,
        city: storeAddr.city,
        logo_url: signedLogoUrl,
      },
      customer: customer.id
        ? {
            name: customerDisplayName(customer, 'Cliente'),
            tax_id: customer.document_number,
            phone: customer.phone,
            email: customer.email,
            address: customerAddress.combined,
            address_line1: customerAddress.line1,
            address_line2: customerAddress.line2,
            city: customerAddress.city,
          }
        : customerAddress.line1
          ? {
              // El despacho necesita a dónde ir: con dirección de envío se
              // arma el bloque aunque no haya usuario (venta con alias).
              name: order.customer_alias?.trim() || 'Cliente',
              address: customerAddress.combined,
              address_line1: customerAddress.line1,
              address_line2: customerAddress.line2,
              city: customerAddress.city,
              ...(customerAddress.phone ? { phone: customerAddress.phone } : {}),
            }
          : undefined,
      document: {
        id: order.id,
        number: String(order.order_number),
        // QUI-889 (rev 868) — instante real del despacho: `confirmed_at`,
        // luego creación de la remisión, luego hora de impresión (ahora).
        // NUNCA `emission_date` (solo-fecha). Siempre en la zona de la
        // tienda. Solo este formato: los demás providers no se tocan.
        date: (this.dispatchInstant(latestDispatch) ?? new Date()).toISOString(),
        date_formatted: formatStoreDate(
          this.dispatchInstant(latestDispatch) ?? new Date(),
          tz,
        ),
        time: formatStoreTime(
          this.dispatchInstant(latestDispatch) ?? new Date(),
          tz,
        ),
        state: order.state,
        state_label: order.state,
        notes: order.notes || undefined,
        // ADR-9 / dec. usuario 2026-08-31 — etiqueta de venta rápida con la
        // que el cliente reclama en el mostrador. Spread condicional para
        // no romper el tipo estricto de `StandardPrintDataModel['document']`
        // (mismo patrón que `pos-sale-ticket.provider.ts:298-299`). NO
        // fabrica un bloque `customer` a partir del alias salvo en este
        // ticket de despacho: ahí `customer` se arma (arriba) cuando hay
        // dirección de envío, porque el despacho necesita a dónde ir; sin
        // documento ni email.
        ...(order.customer_alias
          ? { customer_alias: order.customer_alias }
          : {}),
      },
      // C.2 (ADR-12, G-09) — ver mismo comentario en `getSampleData`.
      money_basis: 'taxable_base',
      prints_vat_breakdown: false,
      items,
      taxes: [],
      totals: {
        subtotal: 0,
        subtotal_formatted: '',
        discount_total: 0,
        discount_total_formatted: '',
        shipping_total: 0,
        shipping_total_formatted: '',
        tax_total: 0,
        tax_total_formatted: '',
        grand_total: 0,
        grand_total_formatted: '',
      },
      custom_variables: {
        // [print-editor-dsk P1.5] Antes P1.5 publicábamos también
        // `dispatched_qty_by_sku` aquí — un mapa paralelo por SKU duplicando
        // `items[].dispatched_qty`. Tras alinear las claves de las columnas
        // (`variant_sku`, `quantity`, `dispatched_qty`) con los campos reales
        // del StandardPrintItem, el mapa paralelo se vuelve redundante y
        // peligroso: cualquier divergencia entre el mapa y `items[]` rompe el
        // tiquete en silencio. Se elimina; la única fuente es `items[]`.
        ordered_qty_by_sku: items.reduce<Record<string, number>>((acc, it) => {
          if (it.variant_sku) acc[it.variant_sku] = it.quantity;
          return acc;
        }, {}),
        // Plan despacho-rapido-domiciliario (paso 3) + QUI-1022: quien lleva
        // el pedido. Conductor de la ruta activa de la ÚLTIMA remisión no
        // anulada; sin él, el domiciliario escrito a mano. Sin nombre no se
        // publica (nunca vacío: el consumidor pinta la línea solo con valor).
        ...(effectiveCourier ? { courier_name: effectiveCourier } : {}),
        // QUI-1022 — datos de la ruta, opcionales y ausentes sin ruta activa.
        ...(transporter?.driver_name
          ? { driver_name: transporter.driver_name }
          : {}),
        ...(transporter?.route_number
          ? { route_number: transporter.route_number }
          : {}),
        ...(transporter?.vehicle_plate
          ? { vehicle_plate: transporter.vehicle_plate }
          : {}),
      },
    };
  }

  /**
   * Prioridad: relación vigente `shipping_address_id` (refleja ediciones desde
   * el detalle de la orden) > snapshot de envío > snapshot de facturación.
   * Un candidato solo cuenta si produce `line1` no vacío.
   */
  private resolveCustomerAddress(order: any): {
    line1?: string;
    line2?: string;
    city?: string;
    combined?: string;
    phone?: string;
  } {
    const candidates = [
      order.addresses_orders_shipping_address_idToaddresses,
      order.shipping_address_snapshot,
      order.billing_address_snapshot,
    ];
    for (const c of candidates) {
      const parts = this.addressParts(c);
      if (parts.line1) return parts;
    }
    return {};
  }

  private addressParts(src: any): {
    line1?: string;
    line2?: string;
    city?: string;
    combined?: string;
    phone?: string;
  } {
    if (!src) return {};
    let a: any = src;
    if (typeof src === 'string') {
      const trimmed = src.trim();
      if (!trimmed) return {};
      try {
        const parsed = JSON.parse(trimmed);
        a = parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        a = null;
      }
      if (!a) return { line1: trimmed, combined: trimmed };
    }
    if (typeof a !== 'object') return {};
    const clean = (v: any): string | undefined =>
      typeof v === 'string' && v.trim() ? v.trim() : undefined;
    const line1 = clean(a.address_line1);
    if (!line1) return {};
    const line2 = clean(a.address_line2);
    const city = clean(a.city);
    const combined = [line1, line2, city, clean(a.state_province)]
      .filter(Boolean)
      .join(', ');
    return {
      line1,
      line2,
      city,
      combined: combined || undefined,
      phone: clean(a.phone_number) ?? clean(a.phone),
    };
  }
}
