import { Injectable } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { parseKitchenCorrectionDocumentId } from '../../kitchen-fire/kitchen-correction-document.util';
import {
  DEAD_KITCHEN_ITEM_STATES,
  kitchenItemStationId,
  kitchenStationDocumentId,
  kitchenRoundDocumentId,
  parseKitchenStationDocumentId,
  splitKitchenRound,
} from '../../kitchen-fire/kitchen-station-document.util';
import { parseKitchenCancelledDocumentId } from '../../kitchen-fire/kitchen-auto-fire.util';
import { loadAutoDeliveryStore } from '../../kitchen-fire/auto-delivery.util';
import { resolveKitchenMode } from '../../kitchen-fire/kitchen-mode.util';
import {
  CertificateFormat,
  DirectPrintFormat,
  KITCHEN_FORMAT,
  LOCAL_DOCUMENT_FORMAT,
  POS_FORMATS,
} from '../vendix-print.constants';
import { pickPrintRoute } from '../utils/print-routing.util';
import { ActivePrintRoute, PrintRoutesService, USABLE_PRINTER } from './print-routes.service';

export interface PrintTarget {
  printer_id: number;
  agent_id: number;
  paper_width_mm: number;
  /** `null` = las de la plantilla. */
  copies: number | null;
}

/** Una hoja y a dónde va. `target: null` = se imprime como hoy, en el navegador. */
export interface PrintDestination {
  document_id: string;
  source_id: number;
  kds_id: number | null;
  cash_register_id: number | null;
  title: string;
  target: PrintTarget | null;
}

export interface PrintRequest {
  format_type: DirectPrintFormat;
  document_id: string;
  trigger: 'auto' | 'manual';
  cash_register_id?: number;
}

export interface PrintResolveOptions {
  /**
   * QUI-1484 — la comanda sale sola, sin nadie frente a un navegador: el área sin
   * impresora usa la de tickets de la caja.
   */
  kitchen_to_register?: boolean;
}

interface PrintStation {
  id: number;
  name: string;
  is_active: boolean;
  is_default: boolean;
}

const targetOf = (route: ActivePrintRoute | null): PrintTarget | null =>
  route && {
    printer_id: route.printer.id,
    agent_id: route.printer.agent_id,
    paper_width_mm: route.printer.paper_width_mm,
    copies: route.copies,
  };

const ITEMS = {
  select: { id: true, status: true, product: { select: { kds_id: true } } },
} as const;

const isLive = (item: { status: string }) =>
  !(DEAD_KITCHEN_ITEM_STATES as readonly string[]).includes(item.status);

/** Un número mayor no cabe en la base: no existe, en vez de un error del servidor. */
const isDbId = (id: number) => Number.isInteger(id) && id > 0 && id <= 2_147_483_647;

const notFound = () => new VendixHttpException(ErrorCodes.PRINT_DOCUMENT_NOT_FOUND_001);

/** Aplica las reglas de la tienda a un documento. No imprime ni escribe nada. */
@Injectable()
export class PrintDestinationsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly routes: PrintRoutesService,
  ) {}

  /** `[]` = la tienda no tiene ninguna regla activa para ese documento. */
  async resolve(
    request: PrintRequest,
    { kitchen_to_register }: PrintResolveOptions = {},
  ): Promise<PrintDestination[]> {
    const kitchen = request.format_type === KITCHEN_FORMAT;
    const [routes, registerRoutes] = await Promise.all([
      this.routes.activeRoutes(request.format_type),
      kitchen && kitchen_to_register ? this.routes.activeRoutes(LOCAL_DOCUMENT_FORMAT) : [],
    ]);
    if (routes.length === 0 && registerRoutes.length === 0) return [];
    return kitchen
      ? this.kitchen(request, routes, registerRoutes)
      : [await this.document(request, routes)];
  }

  /**
   * ¿Las comandas tienen por dónde salir sin navegador? La general o la de la caja
   * cubren todas las áreas; si no, cada área necesita la suya. `missing`: las que
   * no tienen cuando otras sí. `screenOnly`: áreas que no imprimen.
   */
  async comandaPrinters(
    screenOnly: ReadonlySet<number> = new Set(),
  ): Promise<{ ready: boolean; missing: string[] }> {
    const [kitchen, register] = await Promise.all([
      this.routes.activeRoutes(KITCHEN_FORMAT),
      this.routes.activeRoutes(LOCAL_DOCUMENT_FORMAT),
    ]);
    if (register.length > 0 || pickPrintRoute(kitchen, {})) return { ready: true, missing: [] };
    if (kitchen.length === 0) return { ready: false, missing: [] };
    const areas: Array<{ id: number; name: string }> = await this.prisma.kds.findMany({
      where: { is_active: true },
      orderBy: { id: 'asc' },
      select: { id: true, name: true },
    });
    const missing = areas
      .filter(({ id }) => !screenOnly.has(id) && !pickPrintRoute(kitchen, { kds_id: id }))
      .map(({ name }) => name);
    return { ready: missing.length === 0, missing };
  }

  /** ¿La cocina física separa una hoja por área? */
  async separatesKitchenAreas(): Promise<boolean> {
    return (await this.routes.activeRoutes(KITCHEN_FORMAT)).some((r) => r.kds_id !== null);
  }

  private async registerTarget(
    routes: ActivePrintRoute[],
    orderId: number,
  ): Promise<PrintTarget | null> {
    if (routes.length === 0) return null;
    const cash_register_id = await this.cashRegisterOf(undefined, orderId);
    return targetOf(pickPrintRoute(routes, { cash_register_id }) ?? routes[0]);
  }

  /** Un certificado de retención: no depende de ninguna caja. */
  async resolveCertificate(format: CertificateFormat): Promise<PrintTarget | null> {
    return targetOf(pickPrintRoute(await this.routes.activeRoutes(format), {}));
  }

  /**
   * Impresora de una hoja que arma la pantalla: la de tickets de la caja que cobró
   * esa orden o, si no hay, de la que tiene abierta quien imprime.
   */
  async resolveLocal(
    orderId: number | null,
  ): Promise<{ cash_register_id: number | null; target: PrintTarget | null }> {
    const routes = await this.routes.activeRoutes(LOCAL_DOCUMENT_FORMAT);
    if (routes.length === 0) return { cash_register_id: null, target: null };
    const cash_register_id = await this.cashRegisterOf(undefined, orderId);
    return { cash_register_id, target: targetOf(pickPrintRoute(routes, { cash_register_id })) };
  }

  // ------------------------------------------------------------------ comandas

  private async kitchen(
    request: PrintRequest,
    routes: ActivePrintRoute[],
    registerRoutes: ActivePrintRoute[],
  ): Promise<PrintDestination[]> {
    const { trigger } = request;
    // QUI-1484 — la que sale sola lleva solo su ronda: cada hoja conserva la marca.
    const { document_id, only_round } = splitKitchenRound(request.document_id);
    // QUI-1484 — la hoja «Cancelado» va como una corrección: a la impresora de la original.
    const cancelled = parseKitchenCancelledDocumentId(document_id);
    const correction = cancelled ?? parseKitchenCorrectionDocumentId(document_id);
    const station = parseKitchenStationDocumentId(document_id);
    const ticketId = correction?.ticketId ?? station?.ticketId ?? Number(document_id);
    if (!isDbId(ticketId) || (station && !isDbId(station.kdsId))) throw notFound();

    const ticket = await this.prisma.kitchen_tickets.findFirst({
      where: { id: ticketId },
      select: { id: true, store_id: true, order_id: true, kds_id: true, daily_number: true, items: ITEMS },
    });
    if (!ticket) throw notFound();

    // Virtual e híbrida: el ticket ya es de una sola estación. Física: todo está
    // en la de por defecto y solo se separa si la tienda puso reglas por estación.
    const separates =
      routes.some((r) => r.kds_id !== null) &&
      (await resolveKitchenMode(this.prisma, ticket.store_id)) === 'physical';

    let sheets: { document_id: string; kds_id: number }[];
    if (station) {
      sheets = [{ document_id, kds_id: station.kdsId }];
    } else if (!separates) {
      sheets = [{ document_id, kds_id: ticket.kds_id }];
    } else if (correction) {
      const item = ticket.items.find((i) => i.id === correction.kitchenTicketItemId);
      sheets = [{ document_id, kds_id: kitchenItemStationId(item ?? {}, ticket.kds_id) }];
    } else {
      // Automática: solo las áreas con platos en ESTA ronda. Manual: todas las
      // de la orden, como la hoja completa que se reimprime hoy.
      // QUI-1458 — lo de esta ronda que ya se entregó solo también se imprime.
      const own =
        (await loadAutoDeliveryStore(this.prisma, ticket.store_id)) != null
          ? ticket.items.filter((i) => i.status === 'delivered')
          : [];
      const items =
        trigger === 'auto'
          ? ticket.items
          : (
              await this.prisma.kitchen_tickets.findMany({
                where: { order_id: ticket.order_id },
                select: { items: ITEMS },
              })
            ).flatMap((t) => t.items);
      const pending = new Set<number>(
        [...items.filter(isLive), ...own].map((i) => kitchenItemStationId(i, ticket.kds_id)),
      );
      sheets = [...pending]
        .sort((a, b) => a - b)
        .map((kdsId) => ({
          document_id: kitchenStationDocumentId(ticket.id, kdsId),
          kds_id: kdsId,
        }));
      if (sheets.length === 0) sheets = [{ document_id, kds_id: ticket.kds_id }];
    }

    const known: PrintStation[] = await this.prisma.kds.findMany({
      where: { OR: [{ id: { in: sheets.map((s) => s.kds_id) } }, { is_default: true }] },
      select: { id: true, name: true, is_active: true, is_default: true },
    });
    const stations = new Map(known.map((k): [number, PrintStation] => [k.id, k]));
    const defaultStation = known.find((k) => k.is_default);
    // La de su área o la general; sin ninguna, el navegador. Un área apagada que
    // sigue recibiendo platos usa la del área principal, salvo que ya tuviera la
    // suya: si esa se apagó o se desvinculó, sus comandas no pasan a otra.
    const routeOf = async (kdsId: number) => {
      const route = pickPrintRoute(routes, { kds_id: kdsId });
      if (route || !defaultStation || stations.get(kdsId)?.is_active !== false) return route;
      return (await this.routes.hasOwnKitchenRoute(kdsId))
        ? null
        : pickPrintRoute(routes, { kds_id: defaultStation.id });
    };
    const number = `#${ticket.daily_number ?? ticket.id}`;
    const register = await this.registerTarget(registerRoutes, ticket.order_id);

    return Promise.all(
      sheets.map(async (sheet) => ({
        ...sheet,
        document_id: only_round ? kitchenRoundDocumentId(sheet.document_id) : sheet.document_id,
        source_id: ticket.id,
        cash_register_id: null,
        title: [
          `${cancelled ? 'Cancelado de comanda' : correction ? 'Corrección de comanda' : 'Comanda'} ${number}`,
          stations.get(sheet.kds_id)?.name,
        ]
          .filter(Boolean)
          .join(' · '),
        target:
          (correction && (await this.originalTarget(ticket.id, sheet.kds_id))) ||
          targetOf(await routeOf(sheet.kds_id)) ||
          register,
      })),
    );
  }

  /**
   * La corrección va a la impresora donde quedó la comanda original, aunque
   * alguien la haya movido con «Usar otra impresora» o la regla cambiara.
   */
  private async originalTarget(
    ticketId: number,
    kdsId: number,
  ): Promise<PrintTarget | null> {
    const original = await this.prisma.print_jobs.findFirst({
      where: {
        format_type: KITCHEN_FORMAT,
        source_id: ticketId,
        kds_id: kdsId,
        status: { not: 'cancelled' },
        printer: USABLE_PRINTER,
      },
      orderBy: { id: 'desc' },
      select: {
        printer_id: true,
        agent_id: true,
        copies: true,
        printer: { select: { paper_width_mm: true } },
      },
    });
    if (!original) return null;
    const { printer, ...target } = original;
    return { ...target, paper_width_mm: printer.paper_width_mm };
  }

  // ---------------------------------------- tickets, facturas, despacho y caja

  private async document(
    request: PrintRequest,
    routes: ActivePrintRoute[],
  ): Promise<PrintDestination> {
    const id = Number(request.document_id);
    if (!isDbId(id)) throw notFound();

    let orderId: number | null = null;
    let registerId: number | null = null;
    let title: string;
    if (request.format_type === 'cash_session_close') {
      const session = await this.prisma.cash_register_sessions.findFirst({
        where: { id },
        select: { cash_register_id: true },
      });
      if (!session) throw notFound();
      registerId = session.cash_register_id;
      title = `Cierre de caja #${id}`;
    } else if (request.format_type === 'dispatch_note') {
      const note = await this.prisma.dispatch_notes.findFirst({
        where: { id },
        select: { dispatch_number: true },
      });
      if (!note) throw notFound();
      title = `Remisión ${note.dispatch_number}`;
    } else if (request.format_type === 'quotation') {
      const quotation = await this.prisma.quotations.findFirst({
        where: { id },
        select: { quotation_number: true },
      });
      if (!quotation) throw notFound();
      title = `Cotización ${quotation.quotation_number}`;
    } else if (request.format_type === 'purchase_order') {
      const purchase = await this.prisma.purchase_orders.findFirst({
        where: { id },
        select: { order_number: true },
      });
      if (!purchase) throw notFound();
      title = `Orden de compra ${purchase.order_number}`;
    } else if (request.format_type === 'dispatch_route') {
      const route = await this.prisma.dispatch_routes.findFirst({
        where: { id, store_id: RequestContextService.getStoreId() },
        select: { route_number: true },
      });
      if (!route) throw notFound();
      title = `Guía de ruta ${route.route_number}`;
    } else if (
      request.format_type === 'pos_electronic_invoice' ||
      request.format_type === 'fiscal_electronic_invoice'
    ) {
      const invoice = await this.prisma.invoices.findFirst({
        where: { id },
        select: { order_id: true, invoice_number: true },
      });
      if (!invoice) throw notFound();
      orderId = invoice.order_id;
      title = `Factura ${invoice.invoice_number}`;
    } else {
      const order = await this.prisma.orders.findFirst({
        where: { id },
        select: { order_number: true },
      });
      if (!order) throw notFound();
      orderId = id;
      title =
        request.format_type === 'dispatch_ticket'
          ? `Despacho ${order.order_number}`
          : `Ticket ${order.order_number}`;
    }

    // Las reglas de despacho son una sola para la tienda: no dependen de la caja.
    if ((POS_FORMATS as readonly string[]).includes(request.format_type)) {
      registerId = await this.cashRegisterOf(request.cash_register_id, orderId);
    }
    return {
      document_id: request.document_id,
      source_id: id,
      kds_id: null,
      cash_register_id: registerId,
      title: title.slice(0, 160),
      target: targetOf(pickPrintRoute(routes, { cash_register_id: registerId })),
    };
  }

  /** La que dice la pantalla; si no, la que cobró; si no, la que tiene abierta quien imprime. */
  private async cashRegisterOf(
    requested: number | undefined,
    orderId: number | null,
  ): Promise<number | null> {
    if (requested) {
      const register = await this.prisma.cash_registers.findFirst({
        where: { id: requested },
        select: { id: true },
      });
      if (!register) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_ROUTE_INVALID_001);
      return register.id;
    }
    if (orderId) {
      const sale = await this.prisma.cash_register_movements.findFirst({
        where: { order_id: orderId, type: 'sale' },
        orderBy: { id: 'desc' },
        select: { session: { select: { cash_register_id: true } } },
      });
      if (sale) return sale.session.cash_register_id;
    }
    const userId = RequestContextService.getUserId();
    if (!userId) return null;
    const open = await this.prisma.cash_register_sessions.findFirst({
      where: { opened_by: userId, status: 'open' },
      orderBy: { id: 'desc' },
      select: { cash_register_id: true },
    });
    return open?.cash_register_id ?? null;
  }
}
