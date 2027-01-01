import { Injectable, Logger } from '@nestjs/common';
import { print_format_type_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { IDocumentDataProvider } from '../interfaces/document-data-provider.interface';
import { RecentDocumentSummary } from '../interfaces/document-index.interface';
import { StandardPrintDataModel } from '../interfaces/standard-print-data.model';
import { PrintTokenDefinition } from '../interfaces/print-format.interface';
import { formatTicketLineAddOns } from './pos-sale-ticket.provider';
import { resolveOrderLinePrintedGross, roundMoney2 } from '../../taxes/utils/final-price.util';
import { resolveStoreTimezoneOrDefault } from '@common/utils/store-timezone.util';
import { KitchenOrderEvent, cancelledAt, readKitchenFires } from '../lib/kitchen-fire-log';
import { KitchenSheetInfo, KitchenSheetMark, TO_DELIVER, kitchenRestLabel, kitchenTime } from '../lib/kitchen-sheet';
import { loadAutoDeliveryStore } from '../../kitchen-fire/auto-delivery.util';
import { resolveKitchenMode } from '../../kitchen-fire/kitchen-mode.util';
import { kitchenPaperItems, loadKitchenPaper, paperItemOfLine, paperItemsOfTicket } from '../../kitchen-fire/kitchen-paper.util';
import { USABLE_PRINTER } from '../../vendix-print/services/print-routes.service';
import { ORDER_CREATOR_SELECT, isStaffCreator } from '../../sellers/order-people.util';
import { startEarly } from '../lib/early-read.util';
import { parseKitchenCancelledDocumentId } from '../../kitchen-fire/kitchen-auto-fire.util';
import { parseKitchenCorrectionDocumentId } from '../../kitchen-fire/kitchen-correction-document.util';
import {
  KitchenDetailChanges,
  KitchenDetailCorrectionDocument,
  kitchenDetailLabels,
  loadKitchenDetailChanges,
  parseKitchenDetailCorrectionDocumentId,
  visibleNote,
} from '../../kitchen-fire/kitchen-detail-correction.util';
import {
  DEAD_KITCHEN_ITEM_STATES as DEAD_ITEM_STATES,
  kitchenItemStationId,
  parseKitchenStationDocumentId,
  splitKitchenRound,
} from '../../kitchen-fire/kitchen-station-document.util';

const ITEM_INCLUDE = {
  product: { select: { id: true, name: true, sku: true, kds_id: true } },
  // Marca por plato "para llevar" (misma fuente que la tarjeta virtual).
  // Adiciones de la línea: van impresas debajo del plato, como en la pantalla.
  order_item: {
    select: {
      is_takeaway: true,
      notes: true,
      // QUI-1506 — valor de la línea, por si la plantilla lo muestra.
      quantity: true,
      weight: true,
      price_unit_quantity: true,
      unit_price: true,
      total_price: true,
      discount_amount: true,
      tax_amount_item: true,
      cancelled_at: true,
      order_item_taxes: { select: { tax_amount: true } },
      order_item_options: {
        orderBy: { id: 'asc' },
        select: { group_name: true, option_name: true, price_delta: true, note: true },
      },
    },
  },
  // Exclusiones por línea → el cocinero las ve impresas.
  exclusions: {
    include: {
      // sin relación inversa tipada en el include del producto
      // para evitar arrastrar el producto entero de la exclusión.
      component_product: { select: { id: true, name: true } },
    },
  },
} as const;

const isLiveItem = (item: { status?: string }): boolean =>
  !(DEAD_ITEM_STATES as readonly string[]).includes(item.status ?? '');

/**
 * QUI-1443 — renglones del plato: variante, opciones y lo que se quita. Un
 * adicional se dice «Agregado: …»; un término, tamaño o proteína, con su grupo
 * aunque tenga recargo: el precio no dice si es un adicional.
 */
export function kitchenItemLines(item: any, exclusions: string[]): string[] {
  const options = (item.order_item?.order_item_options ?? []).map((option: any) => {
    const name = (option.option_name ?? '').trim();
    if (!name) return '';
    const group = (option.group_name ?? '').trim();
    const added = !group || /adici|agreg|extra|topping/i.test(group);
    const label = /^sin\s/i.test(name) || name.toLowerCase().startsWith(group.toLowerCase() || ' ')
      ? name
      : `${added ? 'Agregado' : group}: ${name}`;
    const note = (option.note ?? '').trim();
    return note ? `${label} (${note})` : label;
  });
  return [item.variant_label ?? '', ...options, ...exclusions].filter(Boolean);
}

/**
 * QUI-1506 — lo que se cobra por este plato según la orden guardada, con
 * adiciones, impuesto y descuento de la línea. Si la línea se repartió en varias
 * comandas, solo la parte de esta. `undefined` = cancelado: no lleva valor.
 */
export function kitchenItemValue(item: any): number | undefined {
  const line = item.order_item;
  if (item.status === 'cancelled' || !line || line.total_price == null || line.cancelled_at) return undefined;
  const sold = Number(line.quantity) || 0;
  // Nunca más que la línea: la comanda pudo salir antes de reducir la cantidad.
  const share = sold > 0 ? Math.min(1, Number(item.quantity || 0) / sold) : 1;
  const charged = resolveOrderLinePrintedGross(line).gross_total_price - Number(line.discount_amount ?? 0);
  return roundMoney2(Math.max(0, charged) * share);
}

/**
 * QUI-1512 — la nota que vale es la de la línea: la de cocina no se reescribe
 * cuando el plato ya se está preparando, y el papel debe salir al día.
 */
const noteOf = (item: any): string | undefined =>
  (item.order_item?.notes !== undefined ? visibleNote(item.order_item.notes) : item.notes) ||
  undefined;

/** Un renglón por línea: varios envíos del mismo plato no se repiten. */
function oneRowPerLine(items: any[]): any[] {
  const rows = new Map<number, any>();
  for (const item of items) {
    const row = rows.get(item.order_item_id);
    if (!row) {
      rows.set(item.order_item_id, { ...item });
      continue;
    }
    const sold = Number(item.order_item?.quantity) || Infinity;
    row.quantity = Math.min(sold, Number(row.quantity) + Number(item.quantity));
  }
  return [...rows.values()];
}

/** El cambio en una frase: una comanda personalizada no tiene los recuadros. */
function orderNoteChange(change: KitchenDetailChanges['order_note']): string | undefined {
  if (!change) return undefined;
  const now = change.after ? `ahora: ${change.after}` : 'ahora: sin nota';
  return `Nota de la orden ${now}${change.before ? ` (antes: ${change.before})` : ''}`;
}

@Injectable()
export class KitchenTicketDataProvider implements IDocumentDataProvider {
  readonly formatType: print_format_type_enum = 'kitchen_ticket';
  private readonly logger = new Logger(KitchenTicketDataProvider.name);

  constructor(private readonly prisma: StorePrismaService) {}

  /**
   * [print-editor-dsk P8] — `kitchen_ticket` ahora LEE.
   *
   * Origen real: `kitchen_tickets` (cabecera) + `kitchen_ticket_items`
   * (líneas con `notes` por ítem) + la mesa y el mesero derivados vía
   * `orders → table_sessions → tables/opener` (la tabla `orders` no
   * carga `table_id` directo, lo carga la sesión). Sin sesión, el mesero es
   * quien creó la orden.
   *
   * Las columnas `waiter_name`, `table_number` y `notes` que el token-set
   * declara vienen de ese grafo: `kitchen_tickets` no las trae. La
   * consulta se mantiene en UNA sola ida porque cada salto está
   * indexado por PK.
   */
  async fetchDocumentData(
    storeId: number,
    requestedId: number | string,
  ): Promise<StandardPrintDataModel> {
    // QUI-1484 — la comanda que sale sola lleva solo los platos de su envío.
    const { document_id: documentId, only_round } = splitKitchenRound(requestedId);
    // QUI-1333 — comanda de corrección (`"<ticketId>:correction:<ktiId>:<n>"`):
    // la hoja lleva SOLO el plato de esta cancelación, con «−n (antes ×Q,
    // quedan ×K)» y una cabecera que la distingue de la comanda original. Sin
    // ese formato, la comanda se imprime como siempre con la cantidad vigente.
    const correction = parseKitchenCorrectionDocumentId(documentId);
    const isCorrection = correction != null;
    // QUI-1512 — cambió una nota o «Para llevar» de lo que ya salió en papel.
    const detail = parseKitchenDetailCorrectionDocumentId(documentId);
    // QUI-1484 — hoja con los platos cancelados de una comanda que ya salió.
    const cancelledSheet = parseKitchenCancelledDocumentId(documentId);
    // Vendix Print — hoja de UNA estación (`"<ticketId>:station:<kdsId>"`).
    const stationSheet = correction ? null : parseKitchenStationDocumentId(documentId);
    const id =
      correction?.ticketId ??
      detail?.ticketId ??
      cancelledSheet?.ticketId ??
      stationSheet?.ticketId ??
      Number(documentId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_DOCUMENT_NOT_FOUND_001,
        `Invalid ticket id: ${documentId}`,
      );
    }

    const kitchenModeRead = startEarly(() => resolveKitchenMode(this.prisma, storeId));
    const ticket = await this.prisma.kitchen_tickets.findFirst({
      where: { id, store_id: storeId },
      include: {
        kds: { select: { id: true, name: true, code: true } },
        table: { select: { id: true, name: true, zone: true } },
        items: {
          orderBy: { id: 'asc' },
          include: ITEM_INCLUDE,
        },
        order: {
          select: {
            id: true,
            order_number: true,
            notes: true,
            delivery_type: true,
            customer_alias: true,
            users: { select: { first_name: true, last_name: true } },
            // QUI-1525: quién creó el pedido; en mostrador no hay sesión de mesa.
            users_orders_created_by: { select: ORDER_CREATOR_SELECT },
            // QUI-1192: same origin label as the KDS card for a station attention.
            service_session: {
              select: { station: { select: { name: true } } },
            },
          },
        },
      },
    });

    if (!ticket) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_DOCUMENT_NOT_FOUND_001,
        `Kitchen ticket ${id} not found in store ${storeId}`,
      );
    }

    const detailChanges = detail
      ? await loadKitchenDetailChanges(this.prisma, {
          event_id: detail.eventId,
          store_id: storeId,
          order_id: ticket.order_id,
        })
      : null;
    if (detail && !detailChanges) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_DOCUMENT_NOT_FOUND_001,
        `Kitchen correction ${documentId} not found in store ${storeId}`,
      );
    }

    // CP-POLLO-ARABE-727 A.7 — la última sesión de la orden se resuelve
    // con un `findFirst` top-level en vez del include anidado. El `$extends` de
    // `StorePrismaService` es por modelo/operación top-level y NO recorre
    // `include`/`select`, así que el tramo anidado no recibía `store_id` y ningún
    // índice lo servía. Este `findFirst` sí pasa por el scoping e inyecta
    // `store_id`, haciendo innecesario el índice DB-16. `ticket.order?.id` es la
    // única clave que tenemos: la relación vive al revés (table_sessions.order_id).
    // Incluye sesiones cerradas para que una reimpresión conserve la mesa y
    // su opener histórico; una transferencia crea la nueva sesión más tarde.
    const session = ticket.order?.id
      ? await this.prisma.table_sessions.findFirst({
          where: { order_id: ticket.order.id },
          orderBy: { opened_at: 'desc' },
          take: 1,
          include: {
            table: {
              select: {
                id: true,
                name: true,
                zone: true,
              },
            },
            opener: { select: { first_name: true, last_name: true } },
          },
        })
      : undefined;
    const opener = session?.opener;
    // Misma regla que la tarjeta virtual: nombre desde `kitchen_tickets.table`,
    // con fallback a la mesa de la última sesión.
    const table = (ticket as any).table || session?.table;
    // ADR-04: el mesero de la mesa es quien abrió su sesión, no la asignación
    // estática de table_waiters (que puede cambiar después del servicio).
    // QUI-1525: sin quien abriera la mesa, es quien creó el pedido, cobrado o en
    // borrador. En una reserva en línea el creador es el cliente: ese no se imprime.
    const creator = ticket.order?.users_orders_created_by;
    const waiter = opener ?? (creator && isStaffCreator(creator, storeId) ? creator : null);
    const waiterName = [waiter?.first_name, waiter?.last_name]
      .map((name) => name?.trim())
      .filter(Boolean)
      .join(' ');
    const tableName = table?.name
      ? `Mesa ${table.name}`
      : '';

    const order: any = ticket.order;
    const deliveryType: string | undefined = order?.delivery_type;
    // QUI-1192: a station attention is served in place like a table.
    const stationName: string = order?.service_session?.station?.name || '';
    const hasTable = ticket.table_id != null || !!table;
    // `isTableTicket` de la tarjeta virtual.
    const isTableTicket = hasTable || !!stationName || deliveryType === 'dine_in';

    const customerName =
      (order?.customer_alias || '').trim() ||
      `${(order?.users?.first_name || '').trim()} ${(order?.users?.last_name || '').trim()}`.trim();

    let serviceTypeLabel = '';
    if (deliveryType === 'home_delivery') serviceTypeLabel = 'Domicilio';
    else if (tableName) serviceTypeLabel = tableName;
    else if (stationName) serviceTypeLabel = `Estación ${stationName}`;
    else if (
      !hasTable &&
      (deliveryType === 'pickup' || deliveryType === 'direct_delivery')
    ) {
      serviceTypeLabel = 'Para llevar';
    } else if (isTableTicket) serviceTypeLabel = 'Mesa';

    // `itemDeliveryBadge` de la tarjeta virtual.
    const packagingLabel = (it: any): string => {
      if (deliveryType === 'home_delivery') return 'ENVÍO';
      const takeaway = it.order_item?.is_takeaway === true;
      if (isTableTicket) return takeaway ? 'PARA LLEVAR' : '';
      return deliveryType === 'direct_delivery' || takeaway
        ? 'PARA LLEVAR'
        : '';
    };

    // Modo físico: UNA hoja por orden con todos los ítems vivos de todos los
    // tickets de la orden. Virtual: solo los del ticket pedido.
    const kitchenMode = await kitchenModeRead;
    const isPhysical = kitchenMode === 'physical';
    let sheetItems: any[] = ticket.items || [];
    // QUI-1458 — con «Entregas automáticas» lo de papel queda entregado al
    // enviarse: los platos de ESTA comanda salen igual en su hoja.
    const printsDelivered =
      isPhysical && (await loadAutoDeliveryStore(this.prisma, storeId)) != null;
    // QUI-1507 — lo que se entrega sin preparar y salió (o sale) en papel.
    const isHybrid = kitchenMode === 'hybrid';
    const paper =
      (isPhysical || isHybrid) && order?.id
        ? await loadKitchenPaper(this.prisma, storeId, order.id)
        : null;
    if (detail && detailChanges) {
      sheetItems = await this.detailItems(storeId, ticket, detail, detailChanges, isPhysical, paper);
    } else if (cancelledSheet) {
      const task = await this.prisma.kitchen_print_tasks.findFirst({
        where: { document_id: documentId, kind: 'cancelled' },
        select: { item_ids: true },
      });
      const cancelledIds = new Set<number>(task?.item_ids ?? []);
      sheetItems = [...sheetItems, ...paperItemsOfTicket(paper, ticket.id)].filter((it: any) => cancelledIds.has(it.id));
    } else if (isPhysical && only_round) {
      sheetItems = sheetItems.filter(
        (it: any) => isLiveItem(it) || (printsDelivered && it.status === 'delivered'),
      );
    } else if (isPhysical && order?.id) {
      const siblings: any[] = await this.prisma.kitchen_tickets.findMany({
        where: { order_id: order.id, store_id: storeId },
        orderBy: [{ fired_at: 'asc' }, { id: 'asc' }],
        include: {
          items: {
            where: printsDelivered
              ? {
                  OR: [
                    { status: { notIn: [...DEAD_ITEM_STATES] } },
                    { status: 'delivered', kitchen_ticket_id: ticket.id },
                  ],
                }
              : { status: { notIn: [...DEAD_ITEM_STATES] } },
            orderBy: { id: 'asc' },
            include: ITEM_INCLUDE,
          },
        },
      });
      sheetItems = siblings.flatMap((t) => t.items || []);
    } else if (isHybrid && !correction) {
      // QUI-1518 — lo «Por entregar» es de la pantalla: el papel tiene su ajuste.
      sheetItems = sheetItems.filter((it: any) => !it.is_delivery_only);
    }
    if (correction) {
      sheetItems = [...sheetItems, ...paperItemOfLine(paper, -correction.kitchenTicketItemId)];
    } else if (paper && !cancelledSheet && !detail) {
      // De otros envíos, solo lo que falta por entregar: igual que los platos.
      const sent = paper.sends.filter(
        (send) =>
          !send.line.cancelled_at &&
          (send.ticket_id === ticket.id ||
            (isPhysical && !only_round && !send.line.delivered_at)),
      );
      sheetItems = [...sheetItems, ...kitchenPaperItems(sent)];
    }
    // Pidieron imprimir desde la pantalla un ticket que solo tiene «Por entregar».
    if (isHybrid && !cancelledSheet && !detail && sheetItems.length === 0) sheetItems = ticket.items || [];
    const orderItems = sheetItems;
    // Física guarda todo en la estación por defecto: el área sale del producto.
    // En virtual e híbrida el ticket ya es de una sola estación.
    let sheetStation: { name: string; code: string } | null = null;
    if (stationSheet && isPhysical) {
      sheetItems = sheetItems.filter(
        (it: any) =>
          kitchenItemStationId(it, ticket.kds_id) === stationSheet.kdsId,
      );
      sheetStation = await this.prisma.kds.findFirst({
        where: { id: stationSheet.kdsId },
        select: { name: true, code: true },
      });
    }
    if (correction) {
      sheetItems = sheetItems.filter(
        (it: any) =>
          it.id === correction.kitchenTicketItemId &&
          (!(DEAD_ITEM_STATES as readonly string[]).includes(it.status) ||
            (printsDelivered && it.status === 'delivered')),
      );
    }
    const orderNotes: string | undefined = order?.notes?.trim() || undefined;
    const sheet = await this.describeSheet(storeId, ticket, sheetItems, orderItems, {
      isPhysical,
      isHybrid,
      stationId: sheetStation && stationSheet ? stationSheet.kdsId : null,
      correction,
      cancelled: cancelledSheet != null,
      detail: detail && detailChanges ? { ...detail, ...detailChanges } : null,
    });
    const changeOf = new Map(
      (detailChanges?.lines ?? []).map((change) => [change.order_item_id, change]),
    );

    return {
      store: { name: '', tax_id: '' },
      document: {
        id: ticket.id,
        number: `KITCHEN-${ticket.id}`,
        date: ticket.fired_at
          ? new Date(ticket.fired_at).toISOString()
          : ticket.created_at
          ? new Date(ticket.created_at).toISOString()
          : new Date().toISOString(),
        date_formatted: (ticket.fired_at || ticket.created_at)
          ? new Date(ticket.fired_at || ticket.created_at!).toLocaleDateString('es-CO')
          : new Date().toLocaleDateString('es-CO'),
        time: (ticket.fired_at || ticket.created_at)
          ? new Date(ticket.fired_at || ticket.created_at!).toLocaleTimeString('es-CO', {
              hour: '2-digit',
              minute: '2-digit',
            })
          : undefined,
        state: ticket.status,
        state_label: ticket.status,
        table_number: tableName,
        waiter_name: waiterName,
        notes: isCorrection
          ? ['COMANDA DE CORRECCIÓN: solo cambia lo marcado', orderNotes]
              .filter(Boolean)
              .join(' · ')
          : cancelledSheet
            ? 'CANCELADO: estos platos ya no se preparan'
            : detailChanges
              ? [
                  'COMANDA DE CORRECCIÓN: solo cambia lo marcado',
                  orderNoteChange(detailChanges.order_note),
                ]
                  .filter(Boolean)
                  .join(' · ')
              : orderNotes,
        // Nota informal de la mesa (QUI-898): llega a cocina como las demás
        // notas, desde la última sesión de la orden (ya cargada arriba).
        table_note: session?.informal_notes?.trim() || undefined,
        is_kitchen_ticket: true,
        order_number: order?.order_number ? String(order.order_number) : '',
        daily_number: ticket.daily_number || 0,
        customer_name: customerName,
        service_type_label: serviceTypeLabel,
      },
      // C.2 (ADR-12, G-12) — irrelevante en la práctica: `unit_price` es
      // siempre 0 en este formato. El valor del plato va en `kitchen.value`
      // y solo sale si la plantilla lo enciende (QUI-1506).
      // `taxable_base`/`false` por default de R-2: no hay settings de
      // tienda/organización en memoria (este provider ni siquiera trae
      // `store` real, ver `store: { name: '', tax_id: '' }` arriba).
      money_basis: 'taxable_base',
      prints_vat_breakdown: false,
      items: sheetItems.map((it: any, idx: number) => {
        const exclusionNames: string[] = (it.exclusions || [])
          .map((e: any) => e.component_product?.name || '')
          .filter(Boolean)
          .map((n: string) => `SIN ${n}`);
        // QUI-1333 — solo en la comanda de corrección: lo cancelado ESTA vez
        // (no el acumulado `cancelled_quantity`, que es lo que ve el KDS), con
        // «antes» fijado al cancelar. Un id viejo sin «antes» lo deriva de la
        // cantidad vigente, como antes.
        const quantityNow = Number(it.quantity || 0);
        const before = correction?.unitsBefore ?? quantityNow + (correction?.unitsCancelled ?? 0);
        const left = correction?.unitsBefore != null ? before - correction.unitsCancelled : quantityNow;
        const change = changeOf.get(it.order_item_id);
        const changes = change ? kitchenDetailLabels(change) : [];
        const modifiers = change
          ? [...changes.map((label) => `CORRECCIÓN: ${label}`), ...exclusionNames]
          : correction
          ? [
              `CORRECCIÓN: −${correction.unitsCancelled} (antes ×${before}, quedan ×${left})`,
              ...exclusionNames,
            ]
          : it.on_paper_only
            ? // Una comanda personalizada no tiene la sección: lo dice el renglón.
              [TO_DELIVER]
            : exclusionNames;
        return {
          index: idx + 1,
          product_name: it.product?.name || '',
          variant_sku: it.product?.sku || undefined,
          // CP-POLLO-ARABE-727 ADR-7: la variante impresa viaja por
          // `StandardPrintItem.variant_attributes`, NO por un campo nuevo.
          // `it` es un `kitchen_ticket_item` (include sin select → trae todos
          // los campos), cuyo `variant_label` es el snapshot inmutable al fire.
          variant_attributes: it.variant_label || undefined,
          quantity: correction ? left : quantityNow,
          unit_price: 0,
          total_price: 0,
          // Lo que cambió ya lo dice la corrección, con el antes y el ahora.
          notes: change?.note ? undefined : noteOf(it),
          modifiers: modifiers.length > 0 ? modifiers : undefined,
          addons: formatTicketLineAddOns(it.order_item?.order_item_options),
          packaging_label: (!change?.takeaway && packagingLabel(it)) || undefined,
          kitchen: {
            lines: kitchenItemLines(it, exclusionNames),
            mark: sheet.itemMarks.get(it.id),
            ...(changes.length > 0 && { changes }),
            ...(it.on_paper_only && !correction && !cancelledSheet && !detail && { to_deliver: true }),
            // La hoja de cancelación no lleva valores.
            ...(!correction && !cancelledSheet && !detail && { value: kitchenItemValue(it) }),
            ...(correction && {
              cancelled: { units: correction.unitsCancelled, before, left },
            }),
            ...(cancelledSheet && {
              cancelled: { units: quantityNow, before: quantityNow, left: 0 },
            }),
          },
        };
      }),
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
        grand_total: 0,
        grand_total_formatted: '$0',
      },
      custom_variables: {
        // En físico la hoja mezcla estaciones: no se declara una sola.
        ...(isPhysical
          ? sheetStation
            ? {
                kds_name: sheetStation.name,
                kds_station_type: sheetStation.code,
              }
            : {}
          : {
              kds_name: ticket.kds?.name || '',
              kds_station_type: ticket.kds?.code || '',
            }),
        daily_number: ticket.daily_number || 0,
        business_date: ticket.business_date
          ? new Date(ticket.business_date).toISOString()
          : '',
        ready_at: ticket.ready_at ? new Date(ticket.ready_at).toISOString() : '',
        table_zone: table?.zone || '',
        order_number: ticket.order?.order_number
          ? String(ticket.order.order_number)
          : '',
        guests_count: session?.guest_count || 0,
      },
      kitchen: {
        ...sheet.info,
        // Una mesa que ya se llama «Mesa 12» no sale «Mesa Mesa 12».
        place:
          serviceTypeLabel === tableName && /^mesa\b/i.test(table?.name ?? '')
            ? table!.name
            : serviceTypeLabel,
        waiter: opener?.first_name?.trim() || waiterName,
        ...(!isTableTicket && customerName && { customer: customerName }),
      },
    };
  }

  /**
   * QUI-1512 — los platos que cambiaron: física, los de toda la orden (una sola
   * hoja, o la de una estación); híbrida, los de esta comanda.
   */
  private async detailItems(
    storeId: number,
    ticket: any,
    detail: KitchenDetailCorrectionDocument,
    changes: KitchenDetailChanges,
    isPhysical: boolean,
    paper: Awaited<ReturnType<typeof loadKitchenPaper>>,
  ): Promise<any[]> {
    const lineIds = new Set(changes.lines.map((line) => line.order_item_id));
    if (lineIds.size === 0) return [];
    const kitchenItems: any[] = isPhysical
      ? (
          await this.prisma.kitchen_tickets.findMany({
            where: { order_id: ticket.order_id, store_id: storeId },
            orderBy: [{ fired_at: 'asc' }, { id: 'asc' }],
            include: {
              items: {
                where: { order_item_id: { in: [...lineIds] } },
                orderBy: { id: 'asc' },
                include: ITEM_INCLUDE,
              },
            },
          })
        ).flatMap((t) => t.items as any[])
      : // QUI-1518 — lo «Por entregar» de la pantalla no está en la comanda.
        ticket.items.filter((it: any) => !it.is_delivery_only);
    const sent = (paper?.sends ?? []).filter(
      (send) => !send.line.cancelled_at && (isPhysical || send.ticket_id === ticket.id),
    );
    return oneRowPerLine(
      [...kitchenItems, ...kitchenPaperItems(sent)].filter(
        (it) =>
          lineIds.has(it.order_item_id) &&
          !['cancelled', 'expired'].includes(it.status) &&
          (!isPhysical ||
            detail.kdsId === null ||
            kitchenItemStationId(it, ticket.kds_id) === detail.kdsId),
      ),
    );
  }

  /**
   * QUI-1443 — ronda, AGREGADO / REENVÍO / CANCELADO, hora y dónde sale el
   * resto. Son ayudas: si algo no se puede leer o no se sabe con certeza, no se
   * imprime, y la comanda sale igual.
   */
  private async describeSheet(
    storeId: number,
    ticket: any,
    items: any[],
    orderItems: any[],
    opts: {
      isPhysical: boolean;
      isHybrid: boolean;
      stationId: number | null;
      correction: ReturnType<typeof parseKitchenCorrectionDocumentId>;
      cancelled: boolean;
      detail: (KitchenDetailCorrectionDocument & KitchenDetailChanges & { created_at: Date }) | null;
    },
  ): Promise<{ info: KitchenSheetInfo; itemMarks: Map<number, KitchenSheetMark> }> {
    const itemMarks = new Map<number, KitchenSheetMark>();
    const [timezone, events] = await Promise.all([
      resolveStoreTimezoneOrDefault(this.prisma, storeId),
      this.kitchenEvents(storeId, ticket.order_id),
    ]);
    const time = (date: Date | string | null | undefined) =>
      kitchenTime(date ? new Date(date) : new Date(), timezone);

    if (opts.correction) {
      const item = items[0];
      const { unitsCancelled, unitsBefore } = opts.correction;
      const at = item && cancelledAt(events, item.order_item_id, unitsCancelled, unitsBefore);
      const area = item && opts.isPhysical ? await this.correctionArea(ticket, item) : undefined;
      return { info: { mark: 'CANCELADO', time: time(at), ...(area && { area }) }, itemMarks };
    }

    // QUI-1512 — solo lo que cambió: sin ronda, total ni resto.
    if (opts.detail) {
      const { kdsId, order_note, created_at } = opts.detail;
      const area =
        opts.isPhysical && kdsId !== null
          ? await this.correctionArea(ticket, { product: { kds_id: kdsId } })
          : undefined;
      return {
        info: {
          mark: 'CORRECCIÓN',
          time: time(created_at),
          ...(area && { area }),
          ...(order_note && { order_note }),
        },
        itemMarks,
      };
    }

    // QUI-1484 — solo lo cancelado: sin ronda ni resto.
    if (opts.cancelled) {
      const area = items[0] && opts.isPhysical ? await this.correctionArea(ticket, items[0]) : undefined;
      return { info: { mark: 'CANCELADO', time: time(new Date()), ...(area && { area }) }, itemMarks };
    }

    const info: KitchenSheetInfo = { time: time(ticket.fired_at ?? ticket.created_at) };
    if (opts.isPhysical && opts.stationId === null) {
      // Lo «Para entregar» va aparte: no cambia cómo se cuentan los platos.
      const dishes = items.filter((it) => !it.on_paper_only);
      info.several_areas = new Set(dishes.map((it) => kitchenItemStationId(it, ticket.kds_id))).size > 1;
    }
    const live = items.filter((it) => it.status !== 'cancelled');
    if (items.length > 0 && live.length === 0) return { info: { ...info, mark: 'CANCELADO' }, itemMarks };
    for (const it of items) if (it.status === 'cancelled') itemMarks.set(it.id, 'CANCELADO');

    try {
      const fires = readKitchenFires(events);
      const rounds = (await this.everyTicketIsLogged(storeId, ticket.order_id, fires.known))
        ? fires.rounds
        : new Map<number, number>();
      const ticketOf = (it: any): number => it.kitchen_ticket_id ?? ticket.id;
      const last = Math.max(0, ...live.map((it) => rounds.get(ticketOf(it)) ?? 0));
      const markOf = (it: any): KitchenSheetMark | undefined => {
        if (fires.resent.has(ticketOf(it))) return 'REENVÍO';
        return last > 1 && rounds.get(ticketOf(it)) === last ? 'AGREGADO' : undefined;
      };
      if (live.length > 0) {
        // En cocina física la hoja junta varias rondas: ahí se marca el plato.
        const mark = markOf(live[0]);
        if (live.every((it) => markOf(it) === mark)) info.mark = mark;
        else
          for (const it of live) {
            const own = markOf(it);
            if (own) itemMarks.set(it.id, own);
          }
        // Lo «Por entregar» no se cocina y puede ir en su propia comanda, sin ronda.
        const cooked = live.filter((it) => !it.is_delivery_only);
        const counted = cooked.length > 0 ? cooked : live;
        if (last > 0 && counted.every((it) => rounds.get(ticketOf(it)) === last)) info.round = last;
      }
      info.rest = kitchenRestLabel(
        opts.isPhysical
          ? await this.otherStations(ticket, orderItems, opts.stationId)
          : await this.otherTickets(
              storeId,
              ticket,
              fires.together.get(ticket.id) ?? [],
              opts.isHybrid,
            ),
      );
    } catch (error) {
      this.logger.warn(`Comanda ${ticket.id}: sin ronda ni resto (${(error as Error)?.message})`);
    }
    return { info, itemMarks };
  }

  private async kitchenEvents(storeId: number, orderId: number): Promise<KitchenOrderEvent[]> {
    try {
      return await this.prisma.order_events.findMany({
        where: {
          store_id: storeId,
          order_id: orderId,
          event_type: { in: ['kitchen_fired', 'item_cancelled'] },
        },
        orderBy: { id: 'asc' },
        select: { event_type: true, order_item_id: true, payload: true, created_at: true },
      });
    } catch (error) {
      this.logger.warn(`Comanda de la orden ${orderId}: sin historial (${(error as Error)?.message})`);
      return [];
    }
  }

  /** Con una sola comanda fuera del historial, el número de ronda ya no es seguro. */
  private async everyTicketIsLogged(storeId: number, orderId: number, known: Set<number>): Promise<boolean> {
    if (known.size === 0) return false;
    const missing = await this.prisma.kitchen_tickets.findFirst({
      where: { store_id: storeId, order_id: orderId, id: { notIn: [...known] } },
      select: { id: true },
    });
    return !missing;
  }

  /** Virtual e híbrida: las áreas de las comandas que salieron en el mismo envío. */
  private async otherTickets(
    storeId: number,
    ticket: any,
    together: number[],
    isHybrid: boolean,
  ): Promise<string[]> {
    const ids = together.filter((id) => id !== ticket.id);
    if (ids.length === 0) return [];
    const tickets = await this.prisma.kitchen_tickets.findMany({
      where: { id: { in: ids }, store_id: storeId, order_id: ticket.order_id },
      select: { kds_id: true, kds: { select: { name: true } }, items: { select: { status: true, is_delivery_only: true } } },
    });
    // QUI-1518 — en híbrida lo «Por entregar» de la pantalla no tiene comanda.
    const onSheet = (it: { status: string; is_delivery_only: boolean }) =>
      isLiveItem(it) && !(isHybrid && it.is_delivery_only);
    return tickets
      .filter((t) => t.kds_id !== ticket.kds_id && t.items.some(onSheet))
      .map((t) => t.kds?.name ?? '');
  }

  /**
   * Física: con reglas de impresión por área la cancelación sale en la impresora
   * del área del plato (`PrintDestinationsService`), así que la nombra. Sin esas
   * reglas sale con las demás hojas y no se declara un área.
   */
  private async correctionArea(ticket: any, item: any): Promise<string | undefined> {
    try {
      const routes = await this.prisma.print_routes.findMany({
        where: { format_type: 'kitchen_ticket', kds_id: { not: null }, printer: USABLE_PRINTER },
        select: { kds_id: true },
      });
      if (routes.length === 0) return undefined;
      const stationId = kitchenItemStationId(item, ticket.kds_id);
      const routed = new Set(routes.map((route) => route.kds_id));
      const stations = await this.prisma.kds.findMany({
        where: { id: { in: [...new Set([stationId, ...routes.map((route) => route.kds_id as number)])] } },
        select: { id: true, name: true },
      });
      // Una regla de una estación borrada no separa nada.
      if (!stations.some((station) => routed.has(station.id))) return undefined;
      return stations.find((station) => station.id === stationId)?.name;
    } catch (error) {
      this.logger.warn(`Comanda ${ticket.id}: corrección sin área (${(error as Error)?.message})`);
      return undefined;
    }
  }

  /** Física con una hoja por área: las demás áreas con platos de la orden. */
  private async otherStations(ticket: any, orderItems: any[], stationId: number | null): Promise<string[]> {
    if (stationId === null) return [];
    const ids = new Set(orderItems.map((it) => kitchenItemStationId(it, ticket.kds_id)));
    ids.delete(stationId);
    if (ids.size === 0) return [];
    const stations = await this.prisma.kds.findMany({
      where: { id: { in: [...ids] } },
      select: { name: true },
    });
    return stations.map((station) => station.name);
  }

  async getSampleData(storeId?: number): Promise<StandardPrintDataModel> {
    return {
      store: {
        name: 'Vendix Bistro & Café',
        legal_name: 'Gastronomía Vendix S.A.S.',
        phone: '+57 300 444 8899',
      },
      document: {
        id: 777,
        number: 'KITCHEN-#42',
        date: new Date().toISOString(),
        date_formatted: new Date().toLocaleDateString('es-CO'),
        time: new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' }),
        state: 'fired',
        state_label: 'Enviado a Cocina',
        table_number: 'Mesa 12',
        waiter_name: 'Carlos',
        guests_count: 4,
        notes: 'Todo junto, por favor',
      },
      // C.2 (ADR-12) — muestra en paridad con `fetchDocumentData`.
      money_basis: 'taxable_base',
      prints_vat_breakdown: false,
      items: [
        {
          index: 1,
          product_name: 'Bandeja paisa',
          quantity: 2,
          unit_price: 0,
          total_price: 0,
          addons: [{ name: 'huevo extra' }],
          modifiers: ['SIN chicharrón'],
          kitchen: { value: 44000 },
        },
        {
          index: 2,
          product_name: 'Churrasco 350 g',
          quantity: 1,
          unit_price: 0,
          total_price: 0,
          notes: 'La salsa aparte. Lleva vela, ¡cumpleaños!',
          modifiers: ['Término tres cuartos', 'Con papa a la francesa'],
          kitchen: { value: 32000 },
        },
        {
          index: 3,
          product_name: 'Arroz con camarones',
          quantity: 1,
          unit_price: 0,
          total_price: 0,
          modifiers: ['SIN cebolla'],
          kitchen: { value: 24000 },
        },
        {
          index: 4,
          product_name: 'Sopa del día',
          quantity: 1,
          unit_price: 0,
          total_price: 0,
          packaging_label: 'PARA LLEVAR',
          kitchen: { value: 10000 },
        },
      ],
      taxes: [],
      totals: {
        subtotal: 110000,
        subtotal_formatted: '$110.000',
        discount_total: 0,
        discount_total_formatted: '$0',
        shipping_total: 0,
        shipping_total_formatted: '$0',
        tax_total: 0,
        tax_total_formatted: '$0',
        grand_total: 110000,
        grand_total_formatted: '$110.000',
      },
      kitchen: {
        area: 'Cocina',
        place: 'Mesa 12',
        zone: 'Terraza',
        order_number: '128',
        round: 1,
        rest: 'Bebidas: salen en Barra',
      },
    };
  }

  getAvailableTokens(): PrintTokenDefinition[] {
    return [
      { token: '{{document.table_number}}', path: 'document.table_number', description: 'Número o nombre de la mesa', example: 'Mesa 04' },
      { token: '{{document.waiter_name}}', path: 'document.waiter_name', description: 'Nombre del mesero que atendió', example: 'Mateo Sánchez' },
      { token: '{{document.time}}', path: 'document.time', description: 'Hora de envío de la comanda', example: '14:25' },
      { token: '{{document.notes}}', path: 'document.notes', description: 'Observaciones generales de cocina', example: 'Sin sal' },
    ];
  }

  /**
   * [print-editor-dsk P8] — `kitchen_ticket` picker: ordena por `fired_at desc`
   * (cuándo se cantó la comanda, no cuándo se creó la fila). Filtra por
   * `store_id` + un subconjunto de estados activos para que la lista no se
   * llene de tickets viejos `delivered`.
   */
  async listRecent(
    storeId: number,
    limit: number,
  ): Promise<RecentDocumentSummary[]> {
    const rows = await this.prisma.kitchen_tickets.findMany({
      where: { store_id: storeId },
      orderBy: { fired_at: 'desc' },
      take: limit,
      select: {
        id: true,
        fired_at: true,
        daily_number: true,
      },
    });
    const fmt = new Intl.DateTimeFormat('es-CO', {
      dateStyle: 'short',
      timeStyle: 'short',
    });
    return rows.map((r) => ({
      id: r.id,
      number: r.daily_number ? `#${r.daily_number}` : `KITCHEN-${r.id}`,
      date_formatted: r.fired_at ? fmt.format(new Date(r.fired_at)) : '',
    }));
  }
}
