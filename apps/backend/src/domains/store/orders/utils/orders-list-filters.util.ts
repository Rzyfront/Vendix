import { invoice_status_enum, payments_state_enum, Prisma } from '@prisma/client';
import { activeStopWhere } from '../../dispatch-routes/utils/active-stop';
import {
  collectedByWhere,
  staffCreatorWhere,
} from '../../sellers/order-people.util';
import type {
  OrderInvoiceStatusFilter,
  OrderQueryDto,
} from '../dto/order-query.dto';
import { pendingBalanceOrderWhere } from '../shared/pending-balance.util';

/** Un pago que entró de verdad, aunque después se haya devuelto. */
const SETTLED_LEG_STATES = [
  payments_state_enum.succeeded,
  payments_state_enum.captured,
  payments_state_enum.partially_refunded,
  payments_state_enum.refunded,
];

const LIVE_INVOICE_STATUSES: invoice_status_enum[] = [
  'validated',
  'sent',
  'accepted',
];

/**
 * «Documento de venta» = mismo criterio que `assertOrderNotInvoiceLocked`:
 * sales_invoice, export_invoice o pos_equivalent_document de la orden (no de
 * una cuenta del reparto).
 */
function saleDocumentWhere(
  statuses: invoice_status_enum[],
): Prisma.ordersWhereInput {
  return {
    invoices: {
      some: {
        invoice_type: {
          in: ['sales_invoice', 'export_invoice', 'pos_equivalent_document'],
        },
        financial_account_id: null,
        status: { in: statuses },
      },
    },
  };
}

/** Condiciones que se cumplen todas a la vez para ese estado de factura. */
function invoiceStatusWhere(
  status: OrderInvoiceStatusFilter,
): Prisma.ordersWhereInput[] {
  switch (status) {
    case 'none':
      return [
        { NOT: saleDocumentWhere([...LIVE_INVOICE_STATUSES, 'rejected']) },
      ];
    case 'invoiced':
      return [saleDocumentWhere(LIVE_INVOICE_STATUSES)];
    default:
      // El rechazado que no fue reemplazado por uno vigente.
      return [
        saleDocumentWhere(['rejected']),
        { NOT: saleDocumentWhere(LIVE_INVOICE_STATUSES) },
      ];
  }
}

/**
 * QUI-1412 — condiciones de los filtros de la edición masiva. Cada una es un
 * elemento del `AND` del listado, así que ninguna pisa la búsqueda (`OR`), el
 * estado ni los pagos de los filtros de siempre.
 *
 * `segmentCustomerIds` son los clientes de los segmentos pedidos, ya resueltos
 * con el motor de reglas del CRM; vacío = nadie cumple, no «sin filtro».
 * `zoneTableIds` son las mesas de las zonas pedidas, ya resueltas sin los
 * espacios sobrantes del nombre; vacío = ninguna mesa.
 */
export function bulkOrderFilterConditions(
  query: OrderQueryDto,
  storeId: number | undefined,
  segmentCustomerIds?: number[],
  zoneTableIds?: number[],
): Prisma.ordersWhereInput[] {
  const and: Prisma.ordersWhereInput[] = [];

  const invoice = query.invoice_status ? [query.invoice_status].flat() : [];
  if (invoice.length === 1) {
    and.push(...invoiceStatusWhere(invoice[0]));
  } else if (invoice.length) {
    and.push({
      OR: invoice.map((status) => ({ AND: invoiceStatusWhere(status) })),
    });
  }

  const delivery = query.delivery_type ? [query.delivery_type].flat() : [];
  if (delivery.length) and.push({ delivery_type: { in: delivery } });

  if (query.payment_method_ids?.length) {
    and.push({
      payments: {
        some: {
          store_payment_method_id: { in: query.payment_method_ids },
          state: { in: SETTLED_LEG_STATES },
        },
      },
    });
  }

  if (query.staff_ids?.length && storeId) {
    const people = query.staff_ids;
    and.push({
      OR: [
        { seller_user_id: { in: people } },
        // Sin vendedor marcado, vendió quien registró la orden (si es personal).
        {
          seller_user_id: null,
          created_by_user_id: { in: people },
          users_orders_created_by: staffCreatorWhere(storeId),
        },
        { payments: { some: collectedByWhere(people) } },
      ],
    });
  }

  if (query.table_ids?.length || zoneTableIds) {
    // La misma visita debe cumplir los dos filtros cuando se piden juntos.
    const zoneTables = zoneTableIds && new Set(zoneTableIds);
    const tableIds = query.table_ids?.length
      ? query.table_ids.filter((id) => !zoneTables || zoneTables.has(id))
      : zoneTableIds;
    and.push({ table_sessions: { some: { table_id: { in: tableIds } } } });
  }

  const product = query.product?.trim();
  if (product) {
    const contains = { contains: product, mode: 'insensitive' as const };
    and.push({
      order_items: {
        some: {
          cancelled_at: null,
          OR: [
            { product_name: contains },
            { variant_sku: contains },
            { products: { sku: contains } },
          ],
        },
      },
    });
  }

  if (query.category_ids?.length) {
    and.push({
      order_items: {
        some: {
          cancelled_at: null,
          products: {
            product_categories: {
              some: { category_id: { in: query.category_ids } },
            },
          },
        },
      },
    });
  }

  if (query.min_total !== undefined || query.max_total !== undefined) {
    and.push({
      grand_total: {
        ...(query.min_total !== undefined && { gte: query.min_total }),
        ...(query.max_total !== undefined && { lte: query.max_total }),
      },
    });
  }

  if (query.route_ids?.length) {
    and.push({
      dispatch_notes: {
        some: {
          dispatch_route_stops: {
            some: { route_id: { in: query.route_ids }, ...activeStopWhere() },
          },
        },
      },
    });
  }

  if (query.shipping_zone_ids?.length) {
    and.push({
      shipping_rate: { shipping_zone_id: { in: query.shipping_zone_ids } },
    });
  }

  if (query.credit_balance) {
    and.push({ payment_form: '2' }, pendingBalanceOrderWhere());
  }

  if (query.customer_tag_ids?.length && storeId) {
    and.push({
      users: {
        crm_customer_tags: {
          some: { store_id: storeId, tag_id: { in: query.customer_tag_ids } },
        },
      },
    });
  }

  if (segmentCustomerIds) and.push({ customer_id: { in: segmentCustomerIds } });

  return and;
}
