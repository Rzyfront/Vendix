import { RegisteredTool } from '../interfaces/tool.interface';
import { PriceTiersService } from '../../../domains/store/price-tiers/price-tiers.service';
import { ProvidersService } from '../../../domains/store/reservations/providers/providers.service';
import { providerDisplayName } from '../../../domains/store/reservations/providers/provider-name.util';
import { ReservationsService } from '../../../domains/store/reservations/reservations.service';
import { StoreShippingMethodsService } from '../../../domains/store/shipping/services/store-shipping-methods.service';
import { StorePaymentMethodsService } from '../../../domains/store/payments/services/store-payment-methods.service';
import { WithholdingTaxService } from '../../../domains/store/withholding-tax/withholding-tax.service';
import { SettlementsService } from '../../../domains/store/payroll/settlements/settlements.service';
import { ReturnOrdersService } from '../../../domains/store/orders/return-orders/return-orders.service';
import { VehiclesService } from '../../../domains/store/dispatch-routes/vehicles.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { localDateString } from '../../../common/utils/store-timezone.util';
import { buildStoreListTools } from './store-list.factory';
import {
  allPages,
  amount,
  day,
  personName,
  StoreListDeps,
} from './store-list.fields';

/**
 * Consultas de listas que Vex ya sabía cambiar pero no ver: pedía su número a
 * la persona. Solo lectura, con el permiso de cada pantalla.
 */

export function createPriceTierListTools(deps: {
  priceTiersService: PriceTiersService;
}): RegisteredTool[] {
  return buildStoreListTools({
    domain: 'pricing',
    one: 'tarifa',
    many: 'tarifas',
    load: () =>
      allPages(async (page, limit) => {
        const { data, meta } = await deps.priceTiersService.findAll({ page, limit });
        return { rows: data, total: meta.total };
      }),
    name: (row) => row.name,
    read: {
      tool: 'list_price_tiers',
      description:
        'Lista las tarifas y presentaciones de precio de la tienda (mayorista, distribuidor, caja x12) con su ajuste de precio y unidades por empaque. Úsala para «¿qué tarifas manejo?» o para saber el price_tier_id. No la uses para el precio de un producto (get_product_pricing) ni para tarifas de envío (list_shipping_config). No tiene requisitos. Devuelve cada tarifa y cuál es la normal.',
      permissions: ['store:price-tiers:read'],
      synonyms: ['tarifas', 'listas de precios', 'precio mayorista', 'presentaciones'],
      isActive: (row) => row.is_active !== false,
      searchIn: (row) => `${row.name} ${row.code ?? ''}`,
      columns: (row) => ({
        name: row.name,
        code: row.code ?? null,
        kind: row.kind,
        adjustment_type: row.adjustment_type,
        discount_percentage: amount(row.discount_percentage),
        adjustment_value: amount(row.adjustment_value),
        amount_scope: row.amount_scope,
        units_per_package: amount(row.units_per_package),
        is_default: row.is_default,
        is_active: row.is_active,
      }),
    },
  });
}

const REQUEST_STATES = ['pending', 'approved', 'rejected', 'all'];

export function createBookingListTools(deps: {
  providersService: ProvidersService;
  reservationsService: ReservationsService;
}): RegisteredTool[] {
  const requests = async (status = 'pending') => {
    const storeId = RequestContextService.getStoreId();
    return storeId
      ? deps.reservationsService.listRescheduleRequestsForAgent(storeId, status)
      : [];
  };
  return [
    ...buildStoreListTools({
      domain: 'reservations',
      one: 'prestador',
      many: 'prestadores',
      load: () => deps.providersService.findAll(),
      name: (row) => providerDisplayName(row as any) || `Prestador ${row.id}`,
      read: {
        tool: 'list_booking_providers',
        description:
          'Lista quiénes atienden las reservas (estilistas, técnicos, médicos) y qué servicios presta cada uno. Úsala para «¿quién corta cabello?» o para saber el provider_id. No la uses para ver cupos libres (check_booking_availability) ni usuarios del sistema (list_store_users). No tiene requisitos. Devuelve cada prestador, sus servicios y si usa el horario de la tienda.',
        permissions: ['store:reservations:read'],
        synonyms: ['prestadores', 'quién atiende', 'estilistas', 'profesionales'],
        isActive: (row) => row.is_active !== false,
        columns: (row) => ({
          name: providerDisplayName(row as any) || null,
          is_active: row.is_active,
          uses_store_hours: row.uses_store_hours,
          services: (row.services ?? []).map((entry: any) => ({
            service_id: entry.product?.id ?? entry.product_id,
            name: entry.product?.name ?? null,
          })),
        }),
      },
    }),
    ...buildStoreListTools({
      domain: 'reservations',
      one: 'solicitud',
      many: 'solicitudes',
      load: () => requests(),
      name: (row) => String(row.booking?.booking_number ?? row.id),
      read: {
        tool: 'list_reschedule_requests',
        description:
          'Lista las solicitudes de clientes que quieren mover su cita de fecha: la cita, el nuevo horario y el motivo. Úsala para «¿quién pidió cambiar la cita?» antes de aprobar o rechazar. No la uses para mover una cita tú mismo (reschedule_booking) ni para ver la agenda (list_bookings). No tiene requisitos. Devuelve las pendientes, o las del estado que pidas, hasta 200.',
        permissions: ['store:reservations:read'],
        synonyms: ['solicitudes de cambio de cita', 'reprogramaciones pendientes', 'quieren mover la cita'],
        filters: {
          status: {
            type: 'string',
            enum: REQUEST_STATES,
            description: 'Por defecto pending.',
          },
        },
        loadWith: ({ status }) => requests(status),
        searchIn: (row) =>
          [row.booking?.booking_number, personName(row.booking?.customer)]
            .filter(Boolean)
            .join(' '),
        columns: (row) => ({
          status: row.status,
          booking_id: row.booking_id,
          booking_number: row.booking?.booking_number ?? null,
          customer: personName(row.booking?.customer),
          service: row.booking?.product?.name ?? null,
          current: [day(row.booking?.date), row.booking?.start_time]
            .filter(Boolean)
            .join(' '),
          requested: `${day(row.requested_date)} ${row.requested_start_time}`,
          reason: row.reason ?? null,
        }),
      },
    }),
  ];
}

export function createAvailableShippingTools(deps: {
  storeShippingMethodsService: StoreShippingMethodsService;
}): RegisteredTool[] {
  return buildStoreListTools({
    domain: 'shipping',
    one: 'método de envío',
    many: 'métodos de envío',
    load: () => deps.storeShippingMethodsService.getAvailableForStore(),
    name: (row) => row.name,
    read: {
      tool: 'list_available_shipping_methods',
      description:
        'Lista los métodos de envío que Vendix ofrece y la tienda todavía no ha activado. Úsala para «¿qué otras formas de entrega puedo activar?» antes de activar una. No la uses para los métodos, zonas y tarifas que ya tienes (list_shipping_config). No tiene requisitos. Devuelve cada método disponible con el número que pide manage_shipping_method.',
      permissions: ['store:orders:read'],
      synonyms: ['métodos de envío disponibles', 'activar domicilio', 'formas de entrega'],
      columns: (row) => ({
        name: row.name,
        type: row.type ?? null,
        description: row.description ?? null,
      }),
    },
  });
}

export function createPaymentMethodListTools(deps: {
  storePaymentMethodsService: StorePaymentMethodsService;
}): RegisteredTool[] {
  return buildStoreListTools({
    domain: 'payments',
    one: 'medio de pago',
    many: 'medios de pago',
    load: () =>
      deps.storePaymentMethodsService.getEnabledForStore() as Promise<any[]>,
    name: (row) =>
      row.display_name || row.system_payment_method?.display_name || `id ${row.id}`,
    read: {
      tool: 'list_payment_methods',
      description:
        'Lista los medios de pago de la tienda (efectivo, tarjeta, transferencia) y si están activos. Úsala para «¿con qué puedo cobrar?» o para saber el store_payment_method_id. No la uses para ver pagos de una orden (get_payment_status) ni para configurar claves o cuentas, que se hace en Configuración › Métodos de pago. No tiene requisitos. Devuelve nombre, tipo y estado, nunca sus credenciales.',
      permissions: ['store:settings:read'],
      synonyms: ['medios de pago', 'métodos de pago', 'formas de cobrar'],
      isActive: (row) => row.state === 'enabled',
      columns: (row) => ({
        name: row.display_name || row.system_payment_method?.display_name || null,
        type: row.system_payment_method?.type ?? null,
        state: row.state,
      }),
    },
  });
}

export function createWithholdingConceptTools(deps: {
  withholdingTaxService: WithholdingTaxService;
}): RegisteredTool[] {
  return buildStoreListTools({
    domain: 'withholding',
    one: 'concepto de retención',
    many: 'conceptos de retención',
    load: () => deps.withholdingTaxService.findAllConcepts(),
    name: (row) => `${row.code} ${row.name}`,
    read: {
      tool: 'list_withholding_concepts',
      description:
        'Lista los conceptos de retención configurados (compras, honorarios, servicios, ICA) con su tarifa y base mínima en UVT. Úsala para «¿cuánto se retiene por honorarios?». No la uses para calcular una retención (preview_withholding) ni para las ya practicadas (list_withholding_calculations). No tiene requisitos. Devuelve la tarifa propia y, si sigue la oficial, también esa y desde cuándo.',
      permissions: ['withholding:read'],
      synonyms: ['conceptos de retención', 'tarifas de retefuente', 'reteica', 'reteiva'],
      isActive: (row) => row.is_active !== false,
      columns: (row) => ({
        code: row.code,
        name: row.name,
        withholding_type: row.withholding_type,
        rate: amount(row.rate),
        min_uvt_threshold: amount(row.min_uvt_threshold),
        applies_to: row.applies_to,
        official: row.official
          ? {
              rate: amount(row.official.rate),
              min_uvt_threshold: amount(row.official.min_uvt_threshold),
              effective_from: day(row.official.effective_from),
            }
          : null,
        is_active: row.is_active,
      }),
    },
  });
}

const SETTLEMENT_STATES = ['draft', 'calculated', 'approved', 'paid', 'cancelled'];

export function createSettlementListTools(deps: {
  settlementsService: SettlementsService;
}): RegisteredTool[] {
  const read = (status?: string) =>
    allPages(async (page, limit) => {
      const { data, meta } = await deps.settlementsService.findAll({
        page,
        limit,
        ...(status && { status }),
      } as Parameters<SettlementsService['findAll']>[0]);
      return { rows: data, total: meta.total };
    });
  return buildStoreListTools({
    domain: 'payroll',
    one: 'liquidación',
    many: 'liquidaciones',
    load: () => read(),
    name: (row) => row.settlement_number,
    read: {
      tool: 'list_settlements',
      description:
        'Lista las liquidaciones de empleados que se retiran: persona, fecha de retiro, neto a pagar y estado. Úsala para «¿qué liquidaciones faltan por pagar?» o para saber el settlement_id. No la uses para nóminas quincenales o mensuales (list_payroll_runs) ni para liquidar a alguien (calculate_settlement). No tiene requisitos. Devuelve cada liquidación, la más reciente primero.',
      permissions: ['store:payroll:settlements:read'],
      synonyms: ['liquidaciones', 'liquidación de contrato', 'empleados retirados'],
      filters: { status: { type: 'string', enum: SETTLEMENT_STATES } },
      loadWith: ({ status }) => read(status),
      searchIn: (row) => `${row.settlement_number} ${personName(row.employee) ?? ''}`,
      columns: (row) => ({
        settlement_number: row.settlement_number,
        employee: personName(row.employee),
        termination_date: day(row.termination_date),
        net_settlement: amount(row.net_settlement),
        status: row.status,
      }),
    },
  });
}

const RETURN_STATES = ['draft', 'processed', 'cancelled'];
const RETURN_KINDS = ['sales_return', 'purchase_return'];

export function createReturnOrderListTools(deps: {
  returnOrdersService: ReturnOrdersService;
} & Pick<StoreListDeps, 'lookups'>): RegisteredTool[] {
  const read = async (filters: Record<string, unknown> = {}) => {
    const [rows, timezone] = await Promise.all([
      deps.returnOrdersService.findAll(
        filters as Parameters<ReturnOrdersService['findAll']>[0],
      ),
      deps.lookups.timezone(),
    ]);
    // Se guarda en UTC: de noche ya es el día siguiente, y aquí va el de la tienda.
    return rows.map((row) => ({
      ...row,
      local_day: row.created_at
        ? localDateString(new Date(row.created_at), timezone)
        : null,
    }));
  };
  return buildStoreListTools({
    domain: 'returns',
    one: 'devolución',
    many: 'devoluciones',
    load: () => read(),
    name: (row) => `Devolución ${row.id}`,
    read: {
      tool: 'list_return_orders',
      description:
        'Lista las devoluciones de ventas y a proveedores con sus productos, cantidades y si ya se procesaron. Úsala para «¿qué devoluciones están pendientes?» o para saber el return_order_id. No la uses para devolver dinero (refund_order) ni para saber qué se puede devolver de una venta (preview_refund). No tiene requisitos. Devuelve cada devolución con su orden, la más reciente primero.',
      permissions: ['store:orders:return_orders:read'],
      synonyms: ['devoluciones', 'mercancía devuelta', 'devoluciones a proveedor'],
      filters: {
        status: { type: 'string', enum: RETURN_STATES },
        type: {
          type: 'string',
          enum: RETURN_KINDS,
          description: 'sales_return = de clientes, purchase_return = a proveedores.',
        },
        order_id: { type: 'number' },
      },
      loadWith: ({ status, type, order_id }) => read({ status, type, order_id }),
      searchIn: (row) =>
        [
          row.related_order_id,
          ...(row.return_order_items ?? []).map((item: any) => item.products?.name),
        ].join(' '),
      columns: (row) => ({
        type: row.type,
        status: row.status,
        order_id: row.related_order_id ?? null,
        created_at: row.local_day,
        items: (row.return_order_items ?? []).map((item: any) => ({
          product: item.products?.name ?? null,
          variant: item.product_variants?.name ?? null,
          quantity: amount(item.quantity),
        })),
      }),
    },
  });
}

export function createVehicleListTools(
  deps: { vehiclesService: VehiclesService } & Pick<StoreListDeps, 'moduleGate'>,
): RegisteredTool[] {
  return buildStoreListTools({
    domain: 'dispatch',
    one: 'vehículo',
    many: 'vehículos',
    gate: () => deps.moduleGate.blockFor('dispatch_fleet'),
    load: () =>
      allPages(async (page, limit) => {
        const { data, pagination } = await deps.vehiclesService.findAll({ page, limit });
        return { rows: data, total: pagination.total };
      }),
    name: (row) => row.plate,
    read: {
      tool: 'list_vehicles',
      description:
        'Lista los vehículos de reparto con placa, marca, capacidad y conductor habitual. Úsala para «¿qué camiones tengo?» o para saber el vehicle_id al armar una ruta. No la uses para ver las rutas (list_dispatch_routes) ni para crear o cambiar un vehículo (manage_vehicles). No tiene requisitos. Devuelve cada vehículo y si está activo.',
      permissions: ['store:dispatch_fleet:read'],
      synonyms: ['vehículos', 'flota', 'camiones', 'motos de reparto'],
      isActive: (row) => row.is_active !== false,
      searchIn: (row) => `${row.plate} ${row.brand ?? ''} ${row.model_name ?? ''}`,
      columns: (row) => ({
        plate: row.plate,
        brand: row.brand ?? null,
        model_name: row.model_name ?? null,
        capacity_kg: amount(row.capacity_kg),
        driver: personName(row.primary_driver),
        is_active: row.is_active,
      }),
    },
  });
}
