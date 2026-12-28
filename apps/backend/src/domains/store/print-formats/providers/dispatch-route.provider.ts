import { Injectable, Logger } from '@nestjs/common';
import { print_format_type_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../common/services/s3.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { customerDisplayName } from '../../../../common/helpers/customer-display-name.helper';
import { withLiveRouteTotals } from '../../dispatch-routes/utils/release-note-stops';
import {
  ROUTE_PDF_INCLUDE,
  RouteSheetInput,
  buildRouteSheet,
  noteDeliveryAddress,
  withDerivedStops,
} from '../../dispatch-routes/utils/route-sheet.util';
import { IDocumentDataProvider } from '../interfaces/document-data-provider.interface';
import { RecentDocumentSummary } from '../interfaces/document-index.interface';
import { StandardPrintDataModel } from '../interfaces/standard-print-data.model';
import { PrintTokenDefinition } from '../interfaces/print-format.interface';
import { signStoreLogoUrl } from '../lib/print-logo.util';

const { select: PDF_NOTE_SELECT } = ROUTE_PDF_INCLUDE.stops.include.dispatch_note;

/** Lo mismo que lee el PDF de la ruta, más la tienda, el transportista y el teléfono del cliente. */
const ROUTE_SHEET_INCLUDE = {
  ...ROUTE_PDF_INCLUDE,
  store: {
    select: {
      name: true,
      legal_name: true,
      tax_id: true,
      logo_url: true,
      addresses: { take: 1, select: { address_line1: true, city: true } },
      organizations: { select: { legal_name: true, tax_id: true, logo_url: true } },
    },
  },
  external_carrier: { select: { name: true, code: true, contact_person: true } },
  stops: {
    ...ROUTE_PDF_INCLUDE.stops,
    include: {
      dispatch_note: {
        select: {
          ...PDF_NOTE_SELECT,
          order: {
            select: {
              ...PDF_NOTE_SELECT.order.select,
              // `orders.users` (plural) es la relación real hacia el cliente.
              users: {
                select: { first_name: true, last_name: true, legal_name: true, phone: true },
              },
            },
          },
        },
      },
    },
  },
};

/** Ruta de muestra de la vista previa: una por cobrar, una pagada y una con datáfono. */
const SAMPLE_ROUTE: RouteSheetInput = {
  status: 'dispatched',
  vehicle: { plate: 'WXB-987', brand: 'Chevrolet', model_name: 'NPR' },
  driver_user: { first_name: 'Carlos', last_name: 'Pérez', document_number: '79123456' },
  origin_location: { name: 'Bodega Central Calle 80', code: 'BOD-01' },
  total_to_collect: 180000,
  total_prepaid: 215000,
  stops: [
    { value: 180000, is_prepaid: false, card_due_amount: 0, address: 'Calle 100 # 15-20' },
    { value: 95000, is_prepaid: true, card_due_amount: 0, address: 'Cra 15 # 93-50' },
    { value: 120000, is_prepaid: true, card_due_amount: 120000, address: 'Av 19 # 120-30' },
  ].map(({ value, address, ...stop }, i) => ({
    ...stop,
    stop_sequence: i + 1,
    status: 'pending',
    dispatch_note: {
      dispatch_number: `REM-2026-0045${i + 2}`,
      customer_name: `Cliente Demo ${i + 1}`,
      customer_address: { address_line1: address, city: 'Bogotá D.C.' },
      grand_total: value,
      dispatch_note_items: [
        {
          product_id: i + 1,
          dispatched_quantity: i + 2,
          product: { name: `Producto Demo ${i + 1}`, sku: `DEMO-${i + 1}`, stock_unit: 'UND' },
        },
      ],
    },
  })),
};

/**
 * [print-editor-dsk P8] — Planilla de ruta DSD (`dispatch_route`).
 *
 * Lector de `dispatch_routes` (esquema: `dispatch_routes`, `dispatch_route_stops`,
 * `vehicles`, `suppliers` como carrier externo, `dispatch_notes` como destino).
 *
 * A diferencia del resto de formatos logísticos (remisión, tiquete), la
 * planilla de ruta es OPERATIVA y no transaccional: no factura, no es firma de
 * recepción — es la guía que el auxiliar lleva al vehículo. La selección de
 * columnas está pensada para ese papel: vehículo, conductor, transportista
 * externo si lo hay, número de ruta y la secuencia de paradas con su cliente y
 * dirección.
 *
 * Cast explícito en `formatType` mientras `prisma generate` no haya regenerado
 * `@prisma/client` con el valor del enum — mismo patrón que
 * `DispatchTicketDataProvider` aplicó para `dispatch_ticket`.
 */
@Injectable()
export class DispatchRouteDataProvider implements IDocumentDataProvider {
  readonly formatType: print_format_type_enum =
    'dispatch_route' as unknown as print_format_type_enum;

  private readonly logger = new Logger(DispatchRouteDataProvider.name);

  // `s3Service` opcional como en `quotation.provider.ts`: Nest siempre lo inyecta.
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
        `Invalid route id: ${documentId}`,
      );
    }

    const route = await this.prisma.dispatch_routes.findFirst({
      where: { id, store_id: storeId },
      include: ROUTE_SHEET_INCLUDE,
    });

    if (!route) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_DOCUMENT_NOT_FOUND_001,
        `Dispatch route ${id} not found in store ${storeId}`,
      );
    }

    const [live] = await withLiveRouteTotals(this.prisma, [route]);
    return {
      ...this.mapRouteToPrintData(withDerivedStops(live)),
      store: await this.storeIdentity(route.store),
    };
  }

  async getSampleData(_storeId?: number): Promise<StandardPrintDataModel> {
    return {
      store: {
        name: 'Vendix Logística DSD',
        legal_name: 'Distribuidora Vendix S.A.S.',
        tax_id: '901.222.333-4',
        phone: '+57 601 770 0099',
        address: 'Centro Logístico Calle 80, Bodega 14',
        city: 'Bogotá D.C.',
      },
      document: {
        id: 0,
        number: 'RUTA-2026-0001',
        date: new Date().toISOString(),
        date_formatted: new Date().toLocaleDateString('es-CO'),
        time: new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' }),
        state: 'dispatched',
        state_label: 'Despachada',
        notes: 'Ruta demo con 3 paradas.',
      },
      // F-213 (C.3, minor — revisión 2026-09-14): este formato SIEMPRE tiene
      // `tax_total === 0` e `items: []` (no es un documento de línea a línea,
      // agrega COD de varias remisiones en `grand_total`). Con
      // `money_basis: 'taxable_base'` la regla anti-huérfana de §5.3 SÍ
      // autoriza la fila «Subtotal» cuando `taxTotal === 0` — y el resultado
      // era «Subtotal: $0» junto a un TOTAL real, sin relación entre ambos.
      // `'gross'` suprime Subtotal e Impuesto enteros (y no deja nota «IVA
      // incluido» porque `prints_vat_breakdown` es `false`): sólo queda
      // TOTAL, que es la única cifra que esta planilla puede respaldar.
      // C.2 ya marcaba esta elección como «irrelevante» para este formato;
      // F-213 prueba que no lo es, y resuelve la ambigüedad a favor de
      // `'gross'` sin tocar el compositor compartido ni las plantillas.
      money_basis: 'gross',
      prints_vat_breakdown: false,
      items: [],
      taxes: [],
      totals: {
        subtotal: 0,
        subtotal_formatted: '$0',
        discount_total: 0,
        discount_total_formatted: '$0',
        shipping_total: 0,
        shipping_total_formatted: '$0',
        tax_total: 0,
        tax_total_formatted: '$0',
        grand_total: 180000,
        grand_total_formatted: '$180.000',
      },
      custom_variables: {
        vehicle_plate: 'WXB-987',
        vehicle_description: 'Camión Furgón',
        driver_name: 'Carlos Pérez',
        carrier_name: '',
        origin_location: 'Bodega Central Calle 80',
        planned_date: new Date().toISOString(),
        total_to_collect: 180000,
        total_collected: 0,
        total_prepaid: 215000,
        total_changes: 0,
        total_withholdings: 0,
        total_credit: 0,
        stops: [
          { sequence: 1, dispatch_number: 'REM-2026-00452', customer: 'Cliente Demo 1', address: 'Calle 100 # 15-20', city: 'Bogotá D.C.', status: 'pending' },
          { sequence: 2, dispatch_number: 'REM-2026-00453', customer: 'Cliente Demo 2', address: 'Cra 15 # 93-50', city: 'Bogotá D.C.', status: 'pending' },
          { sequence: 3, dispatch_number: 'REM-2026-00454', customer: 'Cliente Demo 3', address: 'Av 19 # 120-30', city: 'Bogotá D.C.', status: 'pending' },
        ],
      },
      route_sheet: buildRouteSheet(SAMPLE_ROUTE),
    };
  }

  getAvailableTokens(): PrintTokenDefinition[] {
    return [
      { token: '{{document.number}}', path: 'document.number', description: 'Número de la ruta', example: 'RUTA-0001' },
      { token: '{{custom_variables.vehicle_plate}}', path: 'custom_variables.vehicle_plate', description: 'Placa del vehículo', example: 'WXB-987' },
      { token: '{{custom_variables.driver_name}}', path: 'custom_variables.driver_name', description: 'Nombre del conductor', example: 'Carlos Pérez' },
      { token: '{{custom_variables.carrier_name}}', path: 'custom_variables.carrier_name', description: 'Transportista externo (si aplica)', example: 'Transportes XYZ' },
      { token: '{{custom_variables.stops.length}}', path: 'custom_variables.stops.length', description: 'Cantidad de paradas', example: '4' },
      { token: '{{custom_variables.stops[].customer}}', path: 'custom_variables.stops[].customer', description: 'Cliente por parada', example: 'Cliente Demo 1' },
      { token: '{{custom_variables.stops[].address}}', path: 'custom_variables.stops[].address', description: 'Dirección de entrega', example: 'Calle 100 # 15-20' },
      { token: '{{custom_variables.total_to_collect}}', path: 'custom_variables.total_to_collect', description: 'Total a cobrar en la ruta', example: '1.250.000' },
    ];
  }

  /**
   * [print-editor-dsk P8] — Picker de rutas recientes. Ordena por
   * `planned_date desc` (la fecha operativa, no `created_at` que puede
   * divergir por correcciones previas al despacho).
   */
  async listRecent(
    storeId: number,
    limit: number,
  ): Promise<RecentDocumentSummary[]> {
    const routes = await this.prisma.dispatch_routes.findMany({
      where: { store_id: storeId },
      orderBy: { planned_date: 'desc' },
      take: limit,
      select: {
        id: true,
        route_number: true,
        planned_date: true,
        status: true,
        total_to_collect: true,
        total_prepaid: true,
      },
    });
    // `StorePrismaService` devuelve filas sin tipo: sin esto se pierden sus columnas.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = await withLiveRouteTotals<any>(this.prisma, routes);
    const fmt = new Intl.DateTimeFormat('es-CO', {
      dateStyle: 'short',
      timeStyle: 'short',
    });
    const cop = new Intl.NumberFormat('es-CO', {
      style: 'currency',
      currency: 'COP',
      maximumFractionDigits: 0,
    });
    return rows.map((r) => ({
      id: r.id,
      number: String(r.route_number),
      date_formatted: r.planned_date ? fmt.format(new Date(r.planned_date)) : '',
      total_formatted: cop.format(Number(r.total_to_collect || 0)),
    }));
  }

  // ============================================================
  // Mapeo interno
  // ============================================================

  /** Quién despacha, con los mismos respaldos que la vista previa de Plantillas. */
  private async storeIdentity(store: any): Promise<StandardPrintDataModel['store']> {
    const org = store?.organizations;
    const address = store?.addresses?.[0];
    return {
      name: store?.name || '',
      legal_name: org?.legal_name || store?.legal_name || undefined,
      tax_id: store?.tax_id || org?.tax_id || '',
      address: address?.address_line1 || undefined,
      city: address?.city || undefined,
      logo_url: await signStoreLogoUrl(
        this.s3Service,
        store?.logo_url || org?.logo_url,
        this.logger,
      ),
    };
  }

  private mapRouteToPrintData(route: any): Omit<StandardPrintDataModel, 'store'> {
    const vehicle = route.vehicle || {};
    const driver = route.driver_user || {};
    const carrier = route.external_carrier || {};
    const origin = route.origin_location || {};

    const driverName =
      `${driver.first_name || ''} ${driver.last_name || ''}`.trim() ||
      route.external_driver_name ||
      '';

    const stops = (route.stops || []).map((s: any) => {
      const note = s.dispatch_note || {};
      const user = note.order?.users || {};
      const customerName =
        note.customer_name?.trim() ||
        customerDisplayName(note.customer) ||
        customerDisplayName(user, 'Cliente');
      const phone = user.phone || '';
      const address = noteDeliveryAddress(note);

      return {
        sequence: Number(s.stop_sequence || 0),
        dispatch_note_id: note.id,
        dispatch_number: note.dispatch_number ? String(note.dispatch_number) : '',
        customer: customerName,
        phone,
        address,
        status: s.status,
        result: s.result,
        collected_amount: Number(s.collected_amount || 0),
        withholding_amount: Number(s.withholding_amount || 0),
        is_prepaid: Boolean(s.is_prepaid),
      };
    });

    return {
      document: {
        id: route.id,
        number: String(route.route_number),
        date: route.created_at
          ? new Date(route.created_at).toISOString()
          : new Date().toISOString(),
        date_formatted: route.planned_date
          ? new Date(route.planned_date).toLocaleDateString('es-CO')
          : new Date().toLocaleDateString('es-CO'),
        state: route.status,
        state_label: route.status,
        notes: route.notes || undefined,
      },
      // F-213 (C.3, minor) — ver mismo comentario en `getSampleData`.
      money_basis: 'gross',
      prints_vat_breakdown: false,
      items: [],
      taxes: [],
      totals: {
        subtotal: 0,
        subtotal_formatted: '$0',
        discount_total: 0,
        discount_total_formatted: '$0',
        shipping_total: 0,
        shipping_total_formatted: '$0',
        tax_total: 0,
        tax_total_formatted: '$0',
        grand_total: Number(route.total_to_collect || 0),
        grand_total_formatted: `$${Number(route.total_to_collect || 0).toLocaleString('es-CO')}`,
      },
      custom_variables: {
        vehicle_plate: vehicle.plate || '',
        vehicle_description: [vehicle.brand, vehicle.model_name].filter(Boolean).join(' '),
        driver_name: driverName,
        driver_document: driver.document_number || route.external_driver_id_number || '',
        carrier_name: carrier.name || '',
        origin_location: origin.name || '',
        planned_date: route.planned_date ? new Date(route.planned_date).toISOString() : '',
        total_to_collect: Number(route.total_to_collect || 0),
        total_collected: Number(route.total_collected || 0),
        total_prepaid: Number(route.total_prepaid || 0),
        total_changes: Number(route.total_changes || 0),
        total_withholdings: Number(route.total_withholdings || 0),
        total_credit: Number(route.total_credit || 0),
        stops,
      },
      route_sheet: this.routeSheet(route, stops.map((stop: { customer: string }) => stop.customer)),
    };
  }

  /** La hoja lee el mismo nombre de cliente que `custom_variables.stops`. */
  private routeSheet(route: any, customers: string[]) {
    return buildRouteSheet({
      ...route,
      stops: (route.stops || []).map((stop: any, i: number) =>
        stop.dispatch_note
          ? { ...stop, dispatch_note: { ...stop.dispatch_note, customer_name: customers[i] } }
          : stop,
      ),
    });
  }
}
