import { Injectable } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { parseKitchenCorrectionDocumentId } from '../../kitchen-fire/kitchen-correction-document.util';
import {
  kitchenDetailCorrectionDocumentId,
  loadKitchenDetailChanges,
  parseKitchenDetailCorrectionDocumentId,
} from '../../kitchen-fire/kitchen-detail-correction.util';
import {
  kitchenPaperItems,
  loadKitchenPaper,
  paperItemOfLine,
} from '../../kitchen-fire/kitchen-paper.util';
import {
  DEAD_KITCHEN_ITEM_STATES,
  kitchenItemStationId,
  kitchenStationDocumentId,
  kitchenRoundDocumentId,
  parseKitchenStationDocumentId,
  splitKitchenRound,
} from '../../kitchen-fire/kitchen-station-document.util';
import {
  loadRestaurantSettings,
  parseKitchenCancelledDocumentId,
  printsAnyComandaCentrally,
} from '../../kitchen-fire/kitchen-auto-fire.util';
import { loadAutoDeliveryStore } from '../../kitchen-fire/auto-delivery.util';
import { resolveKitchenMode } from '../../kitchen-fire/kitchen-mode.util';
import { parseDispatchTicketDocumentId } from '../../print-formats/lib/dispatch-ticket-document.util';
import {
  ALL_ROUTE_FORMATS,
  BROWSER_AGENT,
  CASH_REGISTER_FORMATS,
  DirectPrintFormat,
  KITCHEN_FORMAT,
  LOCAL_DOCUMENT_FORMAT,
  LocalPrintDocument,
  POS_FORMATS,
  PrintNotice,
  RouteFormat,
  isCertificate,
  isSheetRoute,
  localRouteFormat,
} from '../vendix-print.constants';
import { paperKindOf } from '../utils/print-paper.util';
import {
  ActivePrintRoute,
  GeneralPrintAgent,
  PrintDecision,
  PrintPlace,
  PrintSource,
  SheetOrigin,
  backupPlace,
  decidePrint,
  isPlaceReady,
  pickPrintRoute,
  routesFrom,
} from '../utils/print-routing.util';
import { PLACE_VIEW, PrintRoutesService, USABLE_PRINTER } from './print-routes.service';

export interface PrintTarget {
  printer_id: number;
  agent_id: number;
  paper_width_mm: number;
  /** `null` = las de la plantilla. */
  copies: number | null;
}

/** Una hoja y a dónde va: la impresora y las que sacan copia. Vacío = el navegador. */
export interface PrintDestination {
  document_id: string;
  source_id: number;
  kds_id: number | null;
  cash_register_id: number | null;
  title: string;
  targets: PrintTarget[];
}

export interface PrintRequest {
  format_type: DirectPrintFormat;
  document_id: string;
  trigger: 'auto' | 'manual';
  cash_register_id?: number;
  notices?: readonly PrintNotice[];
}

/** Una línea de «Qué sale y dónde». Sin área ni caja = todas. */
export interface PrintOverviewRow {
  format_type: RouteFormat;
  kds_id: number | null;
  cash_register_id: number | null;
  /** Área o caja. `null` con caja sin decir: quien imprime no tiene caja abierta. */
  scope_name: string | null;
  source: PrintSource;
  places: {
    printer_id: number;
    printer_name: string;
    agent_id: number;
    agent_name: string;
    is_ready: boolean;
    /** Solo si lo manda alguna de las personas elegidas en ese equipo. */
    only_some_people: boolean;
  }[];
  /** Quién lo toma si el principal no puede. */
  backup: { printer_name: string; agent_name: string } | null;
  /**
   * `nobody`: nadie lo imprime. `paper`: su impresora es de otro papel. `auto_only`: la
   * comanda que sale sola tiene por dónde; la que alguien imprime a mano, no.
   */
  issue: 'nobody' | 'paper' | 'not_ready' | 'auto_only' | null;
}

export interface PrintResolveOptions {
  /**
   * QUI-1484 — la comanda sale sola, sin nadie frente a un navegador: el área sin
   * impresora usa la de tickets de la caja.
   */
  kitchen_to_register?: boolean;
  /** Quien hizo el pedido, si lo manda el servidor. Ausente = quien está imprimiendo. */
  requested_by?: number | null;
}

/** Las reglas de un documento y, si es cuenta o reserva, las de tickets que heredaría. */
interface DocumentRoutes {
  own: ActivePrintRoute[];
  inherited?: ActivePrintRoute[];
}

interface PrintStation {
  id: number;
  name: string;
  is_active: boolean;
  is_default: boolean;
}

/** Área o caja que se puede asignar. */
interface PrintScopeView {
  id: number;
  name: string;
  is_active?: boolean;
}

const targetsOf = ({ places, copies }: PrintDecision): PrintTarget[] =>
  places.map((place) => ({
    printer_id: place.id,
    agent_id: place.agent.id,
    paper_width_mm: place.paper_width_mm,
    copies,
  }));

/** Marca de la clave de una copia: `<clave de la hoja>|c<impresora>`. */
export const copyKey = (key: string, printerId: number) => `${key}|c${printerId}`;
export const sheetKey = (key: string) => key.replace(/\|c\d+$/, '');

const ITEMS = {
  select: {
    id: true,
    order_item_id: true,
    status: true,
    product: { select: { kds_id: true } },
  },
} as const;

const isLive = (item: { status: string }) =>
  !(DEAD_KITCHEN_ITEM_STATES as readonly string[]).includes(item.status);

/** Un número mayor no cabe en la base: no existe, en vez de un error del servidor. */
const isDbId = (id: number) => Number.isInteger(id) && id > 0 && id <= 2_147_483_647;

const notFound = () => new VendixHttpException(ErrorCodes.PRINT_DOCUMENT_NOT_FOUND_001);

/**
 * Aplica las reglas de la tienda a un documento; el orden entre ellas lo pone
 * `decidePrint`. No imprime ni escribe nada.
 */
@Injectable()
export class PrintDestinationsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly routes: PrintRoutesService,
  ) {}

  /** `[]` = la tienda no tiene quién imprima ese documento. */
  async resolve(
    request: PrintRequest,
    { kitchen_to_register, requested_by }: PrintResolveOptions = {},
  ): Promise<PrintDestination[]> {
    const kitchen = request.format_type === KITCHEN_FORMAT;
    const bill = request.format_type === LOCAL_DOCUMENT_FORMAT && request.notices?.includes('pre_bill');
    const [general, routes, registerRoutes] = await Promise.all([
      this.routes.generalAgents(),
      this.routes.activeRoutes(request.format_type),
      kitchen && kitchen_to_register
        ? this.routes.activeRoutes(LOCAL_DOCUMENT_FORMAT)
        : bill
          ? this.routes.activeRoutes('bill')
          : [],
    ]);
    if (routes.length + registerRoutes.length + general.length === 0) return [];
    const user_id = requested_by ?? RequestContextService.getUserId() ?? null;
    return kitchen
      ? this.kitchen(request, routes, registerRoutes, general, user_id)
      : [
          await this.document(
            request,
            bill ? { own: registerRoutes, inherited: routes } : { own: routes },
            general,
            user_id,
          ),
        ];
  }

  /**
   * ¿Las comandas tienen por dónde salir sin navegador? La general, la de la caja,
   * «Todo» o el respaldo cubren todas las áreas; si no, cada área necesita la suya.
   * `missing`: las que no tienen cuando otras sí. `screenOnly`: áreas que no
   * imprimen. `device`: el navegador que eligió las comandas, que no cuenta en `ready`;
   * va antes que «Todo» y que la caja, así que solo se le escapan las áreas con regla.
   */
  async comandaPrinters(screenOnly: ReadonlySet<number> = new Set()): Promise<{
    ready: boolean;
    missing: string[];
    device: { id: number; name: string; last_seen_at: Date | null } | null;
  }> {
    const [general, saved, register] = await Promise.all([
      this.routes.generalAgents(),
      this.routes.activeRoutes(KITCHEN_FORMAT),
      this.routes.activeRoutes(LOCAL_DOCUMENT_FORMAT),
    ]);
    const isDevice = (route: ActivePrintRoute) =>
      route.kds_id === null && route.places[0].agent.kind === BROWSER_AGENT;
    const device = saved.find(isDevice)?.places[0].agent ?? null;
    const kitchen = saved.filter((route) => !isDevice(route));
    const covered = (kds_id: number | null) => {
      const route = pickPrintRoute(routesFrom(kitchen, { kds_id }), { kds_id });
      if (device) return route !== null;
      const origin = { kds_id };
      return decidePrint({ route, general, paper: 'roll', origin, register: register[0] }).source !== 'browser';
    };
    if (covered(null)) return { ready: true, missing: [], device };
    if (kitchen.length === 0 && (device || !general.some((agent) => agent.prints_all))) {
      return { ready: false, missing: [], device };
    }
    const areas: Array<{ id: number; name: string }> = await this.prisma.kds.findMany({
      where: { is_active: true },
      orderBy: { id: 'asc' },
      select: { id: true, name: true },
    });
    const missing = areas
      .filter(({ id }) => !screenOnly.has(id) && !covered(id))
      .map(({ name }) => name);
    return { ready: missing.length === 0, missing, device };
  }

  /** ¿La cocina física separa una hoja por área? */
  async separatesKitchenAreas(): Promise<boolean> {
    const [general, routes] = await Promise.all([
      this.routes.generalAgents(),
      this.routes.activeRoutes(KITCHEN_FORMAT),
    ]);
    return this.separates(routes, general);
  }

  /** Con una regla por área, o con un equipo que solo recibe de algunas. */
  private separates(routes: ActivePrintRoute[], general: GeneralPrintAgent[]): boolean {
    return [...routes.flatMap((r) => r.places.map((p) => p.agent)), ...general.filter((a) => a.prints_all)]
      .some((agent) => agent.only_kds_ids.length > 0) || routes.some((r) => r.kds_id !== null);
  }

  private async registerRoute(
    routes: ActivePrintRoute[],
    orderId: number,
  ): Promise<ActivePrintRoute | null> {
    if (routes.length === 0) return null;
    const cash_register_id = await this.cashRegisterOf(undefined, orderId);
    return pickPrintRoute(routes, { cash_register_id }) ?? routes[0];
  }

  /**
   * Impresoras de una hoja que arma la pantalla. La caja es la que cobró esa orden o,
   * si no hay, la que tiene abierta quien imprime. Un certificado no depende de caja;
   * una cuenta o una reserva sin regla propia ni equipo en «Todo» sigue a los tickets.
   */
  async resolveLocal(
    document: LocalPrintDocument,
    orderId: number | null,
  ): Promise<{ cash_register_id: number | null; targets: PrintTarget[] }> {
    const format = localRouteFormat(document);
    const [general, own, tickets] = await Promise.all([
      this.routes.generalAgents(),
      this.routes.activeRoutes(format),
      isSheetRoute(format) ? this.routes.activeRoutes(LOCAL_DOCUMENT_FORMAT) : [],
    ]);
    if (own.length + tickets.length + general.length === 0) {
      return { cash_register_id: null, targets: [] };
    }
    const certificate = isCertificate(document);
    const cash_register_id = certificate ? null : await this.cashRegisterOf(undefined, orderId);
    const origin: SheetOrigin = {
      user_id: RequestContextService.getUserId() ?? null,
      ...(!certificate && { cash_register_id }),
    };
    const decision = this.decide({ own, inherited: tickets }, general, certificate ? 'sheet' : 'roll', origin);
    return { cash_register_id, targets: targetsOf(decision) };
  }

  /** Busca la regla propia y la que heredaría de los tickets, y decide. */
  private decide(
    { own, inherited = [] }: DocumentRoutes,
    general: GeneralPrintAgent[],
    paper: 'roll' | 'sheet',
    origin: SheetOrigin,
  ): PrintDecision {
    const pick = (routes: ActivePrintRoute[]) =>
      pickPrintRoute(routesFrom(routes, origin), {
        cash_register_id: origin.cash_register_id ?? null,
      });
    return decidePrint({ route: pick(own), inherited: pick(inherited), general, paper, origin });
  }

  // ------------------------------------------------------------- qué sale y dónde

  /** Lo que la pantalla cuenta antes de imprimir: el mismo `decidePrint`, sin adivinar. */
  async overview(): Promise<PrintOverviewRow[]> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const [general, routes, { stations, cash_registers, papers }, restaurant] = await Promise.all([
      this.routes.generalAgents(),
      this.routes.activeRoutesByFormat(),
      this.routes.scopes(),
      loadRestaurantSettings(this.prisma, store_id),
    ]);
    // Solo la comanda que sale sola usa la impresora de tickets.
    const auto = printsAnyComandaCentrally(restaurant);
    const tickets = routes.get(LOCAL_DOCUMENT_FORMAT) ?? [];
    const comandas = routes.get(KITCHEN_FORMAT) ?? [];
    const build = (
      format: RouteFormat,
      scope: PrintScopeView | null,
      decision: PrintDecision,
    ) => this.overviewRow(format, scope, decision, backupPlace(general, papers[format]), papers[format]);

    // Sin `user_id`: la tabla muestra también lo que es solo de algunas personas.
    const area = async (scope: PrintScopeView | null) => {
      const origin = scope ? { kds_id: scope.id } : {};
      const route = scope
        ? await this.kitchenRoute(comandas, { kds_id: scope.id }, scope, stations.find((s) => s.is_default))
        : pickPrintRoute(comandas, {});
      const register = auto ? (pickPrintRoute(tickets, {}) ?? tickets[0]) : null;
      return build(KITCHEN_FORMAT, scope, decidePrint({ route, general, paper: 'roll', origin, register }));
    };
    const document = (format: RouteFormat) => (scope: PrintScopeView | null) => {
      const byRegister = CASH_REGISTER_FORMATS.includes(format) || format === 'reservation';
      const saved = { own: routes.get(format) ?? [], inherited: isSheetRoute(format) ? tickets : [] };
      const origin = byRegister ? { cash_register_id: scope?.id ?? null } : {};
      return build(format, scope, this.decide(saved, general, papers[format], origin));
    };

    return [
      ...merged(stations.length ? await Promise.all(stations.map(area)) : [await area(null)]),
      ...ALL_ROUTE_FORMATS.filter((format) => format !== KITCHEN_FORMAT).flatMap((format) => {
        const row = document(format);
        // Una reserva sin regla propia sigue a los tickets, que pueden ir por caja.
        return CASH_REGISTER_FORMATS.includes(format) || format === 'reservation'
          ? merged([...cash_registers.map(row), row(null)])
          : [row(null)];
      }),
    ];
  }

  private overviewRow(
    format_type: RouteFormat,
    scope: PrintScopeView | null,
    { source, places }: PrintDecision,
    backup: PrintPlace | null,
    paper: 'roll' | 'sheet',
  ): PrintOverviewRow {
    const [main] = places;
    const kitchen = format_type === KITCHEN_FORMAT;
    const spare = backup && !places.some((p) => p.agent.id === backup.agent.id) ? backup : null;
    return {
      format_type,
      kds_id: kitchen ? (scope?.id ?? null) : null,
      cash_register_id: kitchen ? null : (scope?.id ?? null),
      scope_name: scope?.name ?? null,
      source,
      places: places.map((place) => ({
        printer_id: place.id,
        printer_name: place.name,
        agent_id: place.agent.id,
        agent_name: place.agent.name,
        is_ready: isPlaceReady(place),
        only_some_people: place.agent.only_user_ids.length > 0,
      })),
      backup: spare && { printer_name: spare.name, agent_name: spare.agent.name },
      issue: !main
        ? 'nobody'
        : paperKindOf(main.paper_width_mm) !== paper
          ? 'paper'
          : !isPlaceReady(main)
            ? 'not_ready'
            : // La que se imprime a mano no usa la de tickets: va al respaldo o al navegador.
              source === 'register' && !backup
              ? 'auto_only'
              : null,
    };
  }

  // ------------------------------------------------------------------ comandas

  private async kitchen(
    request: PrintRequest,
    routes: ActivePrintRoute[],
    registerRoutes: ActivePrintRoute[],
    general: GeneralPrintAgent[],
    user_id: number | null,
  ): Promise<PrintDestination[]> {
    const { trigger } = request;
    // QUI-1484 — la que sale sola lleva solo su ronda: cada hoja conserva la marca.
    const { document_id, only_round } = splitKitchenRound(request.document_id);
    // QUI-1484 — la hoja «Cancelado» va como una corrección: a la impresora de la original.
    const cancelled = parseKitchenCancelledDocumentId(document_id);
    const correction = cancelled ?? parseKitchenCorrectionDocumentId(document_id);
    // QUI-1512 — cambió una nota o «Para llevar»: también, a la de la original.
    const detail = parseKitchenDetailCorrectionDocumentId(document_id);
    const station = parseKitchenStationDocumentId(document_id);
    const ticketId = correction?.ticketId ?? detail?.ticketId ?? station?.ticketId ?? Number(document_id);
    if (
      !isDbId(ticketId) ||
      (station && !isDbId(station.kdsId)) ||
      (detail && (!isDbId(detail.eventId) || (detail.kdsId !== null && !isDbId(detail.kdsId))))
    ) {
      throw notFound();
    }

    const ticket = await this.prisma.kitchen_tickets.findFirst({
      where: { id: ticketId },
      select: { id: true, store_id: true, order_id: true, kds_id: true, daily_number: true, items: ITEMS },
    });
    if (!ticket) throw notFound();

    // Virtual e híbrida: el ticket ya es de una sola estación. Física: todo está
    // en la de por defecto y solo se separa si la tienda puso reglas por estación.
    const separates =
      this.separates(routes, general) &&
      (await resolveKitchenMode(this.prisma, ticket.store_id)) === 'physical';

    // QUI-1507 — lo que va en papel sin prepararse también tiene su área.
    const paper = separates
      ? await loadKitchenPaper(this.prisma, ticket.store_id, ticket.order_id)
      : null;

    let sheets: { document_id: string; kds_id: number }[];
    if (station) {
      sheets = [{ document_id, kds_id: station.kdsId }];
    } else if (detail?.kdsId) {
      sheets = [{ document_id, kds_id: detail.kdsId }];
    } else if (!separates) {
      sheets = [{ document_id, kds_id: ticket.kds_id }];
    } else if (correction) {
      const { kitchenTicketItemId } = correction;
      const item = [...ticket.items, ...paperItemOfLine(paper, -kitchenTicketItemId)].find(
        (i) => i.id === kitchenTicketItemId,
      );
      sheets = [{ document_id, kds_id: kitchenItemStationId(item ?? {}, ticket.kds_id) }];
    } else if (detail) {
      // Cada área recibe solo sus cambios; la nota de la orden, todas las que tienen algo.
      const changes = await loadKitchenDetailChanges(this.prisma, {
        event_id: detail.eventId,
        store_id: ticket.store_id,
        order_id: ticket.order_id,
      });
      if (!changes) throw notFound();
      const changed = new Set(changes.lines.map((line) => line.order_item_id));
      // Misma regla que la cola: con «Entregas automáticas» el plato queda entregado
      // al enviarse, pero va en el papel.
      const showsDelivered =
        changes.order_note != null &&
        (await loadAutoDeliveryStore(this.prisma, ticket.store_id)) != null;
      const items = [
        ...(
          await this.prisma.kitchen_tickets.findMany({
            where: { order_id: ticket.order_id },
            select: { items: ITEMS },
          })
        ).flatMap((t) => t.items),
        ...kitchenPaperItems(paper?.sends ?? []),
      ].filter(
        (i) =>
          changed.has(i.order_item_id) ||
          (changes.order_note &&
            (showsDelivered
              ? isLive(i) || i.status === 'delivered'
              : isLive(i) && !i.order_item?.delivered_at)),
      );
      const areas = new Set<number>(items.map((i) => kitchenItemStationId(i, ticket.kds_id)));
      sheets = [...(areas.size > 0 ? areas : [ticket.kds_id])]
        .sort((a, b) => a - b)
        .map((kds_id) => ({
          document_id: kitchenDetailCorrectionDocumentId(ticket.id, detail.eventId, kds_id),
          kds_id,
        }));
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
        [
          ...items.filter(isLive),
          ...own,
          ...kitchenPaperItems(
            (paper?.sends ?? []).filter(
              (send) =>
                send.ticket_id === ticket.id || (trigger !== 'auto' && !send.line.delivered_at),
            ),
          ).filter(isLive),
        ].map((i) => kitchenItemStationId(i, ticket.kds_id)),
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
    const routeOf = (kds_id: number) =>
      this.kitchenRoute(routes, { kds_id, user_id }, stations.get(kds_id), defaultStation);
    const number = `#${ticket.daily_number ?? ticket.id}`;
    const register = await this.registerRoute(registerRoutes, ticket.order_id);

    return Promise.all(
      sheets.map(async (sheet) => ({
        ...sheet,
        document_id: only_round ? kitchenRoundDocumentId(sheet.document_id) : sheet.document_id,
        source_id: ticket.id,
        cash_register_id: null,
        title: [
          `${cancelled ? 'Cancelado de comanda' : correction || detail ? 'Corrección de comanda' : 'Comanda'} ${number}`,
          stations.get(sheet.kds_id)?.name,
        ]
          .filter(Boolean)
          .join(' · '),
        targets: targetsOf(
          decidePrint({
            route:
              ((correction || detail) && (await this.originalRoute(ticket.id, sheet.kds_id))) ||
              (await routeOf(sheet.kds_id)),
            general,
            paper: 'roll',
            origin: { kds_id: sheet.kds_id, user_id },
            register,
          }),
        ),
      })),
    );
  }

  /**
   * La regla de su área o la general. Un área apagada que sigue recibiendo platos usa
   * la del área principal, salvo que ya tuviera la suya: si esa se apagó o se
   * desvinculó, sus comandas no pasan a la de otra área.
   */
  private async kitchenRoute(
    routes: ActivePrintRoute[],
    origin: SheetOrigin & { kds_id: number },
    station: { is_active?: boolean } | undefined,
    defaultStation: { id: number } | undefined,
  ): Promise<ActivePrintRoute | null> {
    const accepted = routesFrom(routes, origin);
    const route = pickPrintRoute(accepted, { kds_id: origin.kds_id });
    if (route || !defaultStation || station?.is_active !== false) return route;
    return (await this.routes.hasOwnKitchenRoute(origin.kds_id))
      ? null
      : pickPrintRoute(accepted, { kds_id: defaultStation.id });
  }

  /**
   * La corrección va a la impresora donde quedó la comanda original, aunque alguien
   * la haya movido con «Usar otra impresora» o la regla cambiara; si la original
   * salió además con copia en otro equipo, también ahí.
   */
  private async originalRoute(ticketId: number, kdsId: number): Promise<ActivePrintRoute | null> {
    const original = {
      format_type: KITCHEN_FORMAT,
      source_id: ticketId,
      kds_id: kdsId,
      status: { not: 'cancelled' },
      printer: USABLE_PRINTER,
    } as const;
    const last = await this.prisma.print_jobs.findFirst({
      where: original,
      orderBy: { id: 'desc' },
      select: { dedupe_key: true, copies: true, printer: { select: PLACE_VIEW } },
    });
    if (!last) return null;
    const key = sheetKey(last.dedupe_key);
    const sent: Array<{ dedupe_key: string; printer: PrintPlace }> =
      await this.prisma.print_jobs.findMany({
        where: { ...original, dedupe_key: { startsWith: key } },
        orderBy: { id: 'asc' },
        select: { dedupe_key: true, printer: { select: PLACE_VIEW } },
      });
    const places = new Map(
      sent.filter((job) => sheetKey(job.dedupe_key) === key).map((job) => [job.printer.id, job.printer]),
    );
    return { kds_id: null, cash_register_id: null, copies: last.copies, places: [...places.values()] };
  }

  // ---------------------------------------- tickets, facturas, despacho y caja

  private async document(
    request: PrintRequest,
    routes: DocumentRoutes,
    general: GeneralPrintAgent[],
    user_id: number | null,
  ): Promise<PrintDestination> {
    // El tiquete de una remisión (`<orden>:note:<remisión>`) sale como el de su orden.
    const dispatched =
      request.format_type === 'dispatch_ticket'
        ? parseDispatchTicketDocumentId(request.document_id)
        : null;
    const id = dispatched?.orderId ?? Number(request.document_id);
    if (!isDbId(id) || (dispatched && !isDbId(dispatched.noteId))) throw notFound();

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
    // El papel solo cuenta para «Todo» y el respaldo: con una regla manda su impresora.
    const paper = general.length > 0 ? await this.routes.paperOf(request.format_type) : 'roll';
    const byRegister = CASH_REGISTER_FORMATS.includes(request.format_type);
    return {
      document_id: request.document_id,
      source_id: id,
      kds_id: null,
      cash_register_id: registerId,
      title: title.slice(0, 160),
      targets: targetsOf(
        this.decide(routes, general, paper, {
          user_id,
          ...(byRegister && { cash_register_id: registerId }),
        }),
      ),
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

/** Una sola fila si todas las áreas o cajas salen igual. */
function merged(rows: PrintOverviewRow[]): PrintOverviewRow[] {
  const outcomes = new Set(
    rows.map(({ places, issue, source }) =>
      JSON.stringify([places, issue, source === 'rule' ? 'choice' : source]),
    ),
  );
  return outcomes.size > 1
    ? rows
    : [{ ...rows[0], kds_id: null, cash_register_id: null, scope_name: null }];
}
