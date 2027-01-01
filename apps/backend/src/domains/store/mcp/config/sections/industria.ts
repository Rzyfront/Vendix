import {
  ajustes,
  dia,
  filas,
  leido,
  lista,
  op,
  Rechazo,
  renglones,
  type Ajuste,
  type Campos,
  type Mirar,
  type Seccion,
} from '../mcp-config.types';
import { escribir, leerRuta } from '../mcp-config.text';
import { assertCanChangeOverbooking } from '../../../hospitality/unit-types/overbooking-permission';
import { STATION_TYPE_RULE_KEYS } from '../../../service-stations/dto/station.dto';

const PANTALLA: Campos = {
  name: 'Nombre',
  code: 'Código',
  description: 'Descripción',
  is_active: 'Activa',
  is_default: 'Predeterminada',
  location_id: lista('Bodega', 'bodegas'),
};

const MESA: Campos = {
  name: 'Nombre',
  zone: 'Zona',
  capacity: 'Puestos',
  waiter_user_ids: lista('Meseros', 'usuarios'),
};

const TIPO_HABITACION: Campos = {
  name: 'Nombre',
  code: 'Código',
  description: 'Descripción',
  base_occupancy: 'Personas incluidas en el precio',
  max_adults: 'Máximo de adultos',
  max_children: 'Máximo de niños',
  max_occupancy: 'Máximo de personas',
  bed_config: 'Camas',
  base_price: leido('Precio por noche', 'product.base_price'),
  tax_category_ids: lista(
    'Impuestos',
    'impuestos',
    'product.product_tax_assignments.tax_categories.id',
  ),
  amenities: 'Comodidades',
  overbooking_allowance: 'Reservas de más permitidas',
  sort_order: 'Orden',
  is_active: 'Activo',
};

const HABITACION: Campos = {
  code: 'Número o nombre',
  unit_type_id: lista('Tipo de habitación', 'tipos_habitacion'),
  floor: 'Piso',
  zone: 'Zona',
};

const TEMPORADA: Campos = {
  name: 'Nombre',
  from_date: dia('Desde', 'from_date'),
  to_date: dia('Hasta', 'to_date'),
  priority: 'Prioridad',
  color: 'Color',
  is_active: 'Activa',
};

const PLAN_TARIFA: Campos = {
  name: 'Nombre',
  code: 'Código',
  meal_plan: 'Comidas incluidas',
  deposit_percent: 'Anticipo (%)',
  cancellation_policy_id: lista('Política de cancelación', 'politicas'),
  prices: {
    label: 'Precios por noche',
    dentro: { unit_type_id: 'tipos_habitacion', season_id: 'temporadas' },
    leer: filas('prices', 'unit_type_id', 'season_id', 'day_of_week', 'price'),
  },
  is_default: 'Predeterminado',
  is_active: 'Activo',
  sort_order: 'Orden',
};

const POLITICA: Campos = {
  name: 'Nombre',
  rules: {
    label: 'Cobro por cancelar',
    leer: filas('rules', 'hours_before', 'penalty_type', 'penalty_value'),
  },
  no_show_penalty: 'Cobro si no llega',
  is_active: 'Activa',
};

const PLAN_GIMNASIO: Campos = {
  name: 'Nombre',
  code: 'Código',
  description: 'Descripción',
  price: 'Precio',
  currency: 'Moneda',
  duration_days: 'Días que dura',
  access_limit_per_period: 'Entradas permitidas',
  class_limit_per_period: 'Clases permitidas',
  access_schedule: {
    label: 'Horario de entrada',
    leer: filas('access_schedule', 'day_of_week', 'start_time', 'end_time'),
  },
  tax_category_id: lista('Impuesto', 'impuestos'),
  tax_is_inclusive: 'Impuesto incluido',
  is_active: 'Activo',
  sort_order: 'Orden',
};

const PLANTA: Campos = {
  name: 'Nombre',
  code: 'Código',
  input_location_id: lista('Bodega de insumos', 'bodegas'),
  output_location_id: lista('Bodega de lo producido', 'bodegas'),
  manager_user_id: lista('Encargado', 'usuarios'),
  user_ids: lista('Equipo', 'usuarios', 'users.id'),
};

const ESTACION: Campos = {
  name: 'Nombre',
  station_type: 'Tipo',
  intake_template_id: lista('Plantilla de ingreso', 'fichas'),
  capacity: 'Cupo',
  status: 'Estado',
  track_time: 'Medir el tiempo',
  target_minutes: 'Minutos esperados',
  service_optional: 'Servicio opcional',
  provider_optional: 'Persona opcional',
  deposit_policy: 'Anticipo',
  deposit_amount: 'Valor del anticipo',
  deposit_amount_mode: 'El anticipo es',
  deposit_percent: 'Anticipo (%)',
  pricing_mode: 'Cómo se cobra',
  rental_block_unit: 'Se alquila por',
  rental_block_minutes: 'Minutos de cada bloque',
  rental_block_price: 'Precio del bloque',
  rental_tax_category_id: lista('Impuesto del alquiler', 'impuestos'),
  rental_tax_is_inclusive: 'Impuesto incluido',
  rental_billing_mode: 'Qué tiempo se cobra',
  rental_charge_timing: 'Cuándo se cobra el alquiler',
  rental_at_start_same_account: 'El alquiler va en la misma cuenta del consumo',
  deposit_exhausted_policy: 'Cuando se agota el anticipo',
  leftover_policy: 'Si sobra anticipo al cerrar',
  reservation_fee_tax_category_id: lista('Impuesto de los gastos de reserva', 'impuestos'),
  accumulates_consumption: 'Acumula consumos',
  booking_only: 'Solo con reserva',
  booking_duration_mode: 'Duración de la reserva',
  open_end_block_minutes: 'Minutos que bloquea una reserva sin fin',
  booking_prepay_mode: 'Qué se paga para reservar',
  booking_prepay_percent: 'Abono para reservar (%)',
  booking_prepay_amount: 'Abono para reservar (valor)',
  hold_minutes: 'Minutos de apartado sin pagar',
  cancel_refund_hours: 'Horas antes para cancelar con devolución (vacío: sin devolución)',
  cancel_retention_mode: 'Fuera de plazo se retiene',
  cancel_retention_value: 'Cuánto se retiene fuera de plazo',
};

/** Lo que la estación ignoraría o rechazaría después de aprobarlo. */
function estacionMal(datos: Record<string, unknown>, actual: unknown): string | undefined {
  const reglas = STATION_TYPE_RULE_KEYS.filter((regla) => regla in datos);
  if (leerRuta(actual, 'inherits_type_rules') === true && reglas.length) {
    return 'Esta estación usa las reglas de su tipo y ese cambio no se guardaría. La persona lo desactiva en la estación, o cambia las reglas del tipo, en Reservas › Estaciones.';
  }
  if ('cancel_retention_mode' in datos || 'cancel_retention_value' in datos) {
    const vale = (dato: string) => (dato in datos ? datos[dato] : leerRuta(actual, dato));
    const modo = vale('cancel_retention_mode') ?? 'all';
    const valor = Number(vale('cancel_retention_value') ?? 0);
    if (modo !== 'all' && !(valor > 0)) {
      return 'Falta cuánto se retiene fuera de plazo (`cancel_retention_value`).';
    }
    if (modo === 'percent' && valor > 100) return 'Lo que se retiene no puede pasar de 100 %.';
  }
  return undefined;
}

/** Lo que la ruta vacía al cambiar cómo se cobra, aunque nadie lo haya pedido. */
function estacionPierde(datos: Record<string, unknown>, actual: unknown): string | undefined {
  const sin_anticipo = datos.deposit_policy === 'none';
  const modo = datos.deposit_amount_mode;
  const abono = datos.booking_prepay_mode !== undefined;
  const vacia: [string, boolean][] = [
    ['deposit_amount', sin_anticipo || (modo === 'percent' && !('deposit_amount' in datos))],
    ['deposit_percent', sin_anticipo || modo === 'fixed'],
    ['cancel_retention_value', datos.cancel_retention_mode === 'all'],
    ['booking_prepay_percent', abono && !('booking_prepay_percent' in datos)],
    ['booking_prepay_amount', abono && !('booking_prepay_amount' in datos)],
  ];
  const pierde = vacia.flatMap(([dato, se_vacia]) => {
    const hoy = Number(leerRuta(actual, dato) ?? 0);
    return se_vacia && hoy ? [`${String(ESTACION[dato])}: ${escribir(hoy)}`] : [];
  });
  return pierde.length ? `Se borra lo que había en ${pierde.join('; ')}.` : undefined;
}

const PROFESIONAL: Campos = {
  display_name: 'Nombre',
  bio: 'Presentación',
  default_station_id: lista('Estación', 'estaciones'),
};

const VEHICULO: Campos = {
  plate: 'Placa',
  type: 'Tipo',
  brand: 'Marca',
  model_name: 'Modelo',
  capacity_kg: 'Carga (kg)',
  capacity_units: 'Carga (unidades)',
  primary_driver_id: lista('Conductor', 'usuarios'),
  settlement_type: 'Cómo se le paga al conductor',
  settlement_rate: 'Valor que se le paga',
  notes: 'Notas',
  is_active: 'Activo',
};

/** Sin forma de pago, el valor no se guarda o no rige. */
function pagoSinForma(datos: Record<string, unknown>, actual: unknown): string | undefined {
  const forma = datos.settlement_type ?? leerRuta(actual, 'settlement_type') ?? 'none';
  return Number(datos.settlement_rate) > 0 && forma === 'none'
    ? 'Falta cómo se le paga al conductor (`settlement_type`): sin eso, el valor no se usa.'
    : undefined;
}

/** Con otro impuesto, la ruta decide sola si va incluido, y cambia lo que se cobra. */
function impuestoSinModo(datos: Record<string, unknown>, actual: unknown): string | undefined {
  const impuesto = datos.tax_category_id;
  return impuesto &&
    Number(impuesto) !== Number(leerRuta(actual, 'tax_category_id')) &&
    typeof datos.tax_is_inclusive !== 'boolean'
    ? 'Falta decir si el impuesto ya va incluido en el precio (`tax_is_inclusive`): `true` lo incluye y `false` lo suma. Pregúntaselo a la persona.'
    : undefined;
}

/** Las reservas de más piden otro permiso, que la ruta revisa al guardar. */
const reservasDeMas = (nuevo: unknown, hoy: unknown): void => {
  if (nuevo !== undefined && Number(nuevo) !== Number(hoy ?? 0)) assertCanChangeOverbooking();
};

async function reservasDeMasAlCrear(
  mirar: Mirar,
  datos: Record<string, unknown>,
): Promise<undefined> {
  if (datos.overbooking_allowance === undefined) return undefined;
  const ajustes_tienda = await mirar('GET store/settings');
  // Sin poder ver el valor de la tienda, lo decide la ruta.
  if (ajustes_tienda) {
    reservasDeMas(
      datos.overbooking_allowance,
      leerRuta(ajustes_tienda, 'hospitality.default_overbooking_allowance'),
    );
  }
  return undefined;
}

const HORARIO = (dia: string) => ({
  label: 'Horario',
  leer: filas(dia === 'weekday' ? 'schedules' : 'items', dia, 'start_time', 'end_time', 'is_active'),
});

const horarioDe = (
  label: string,
  lee: Ajuste['lee'],
  rest: Pick<Ajuste, 'uno' | 'envuelve' | 'es' | 'cambios' | 'nombre'>,
): Ajuste => ({
  label,
  lee,
  nota: 'Pide uno por su `id`. El horario se reemplaza entero: 0 es domingo y 6 es sábado.',
  ...rest,
});

/** En el panel, ese interruptor también mueve mesas y QR. Por aquí van aparte. */
async function mesasYQrAparte(
  _mirar: unknown,
  datos: Record<string, unknown>,
  actual: unknown,
): Promise<string | undefined> {
  const solos = datos['kitchen_auto_fire.enabled'];
  if (solos === undefined || solos === (leerRuta(actual, 'kitchen_auto_fire.enabled') === true)) {
    return undefined;
  }
  const mesas = datos.tables_auto_fire_on_add ?? leerRuta(actual, 'tables_auto_fire_on_add');
  const distintos = [
    ...((mesas === true) !== solos ? ['los de las mesas'] : []),
    ...((leerRuta(actual, 'qr_auto_fire') === true) !== solos ? ['los del QR de la mesa'] : []),
  ];
  if (!distintos.length) return undefined;
  return `Este cambio no toca ${distintos.join(' ni ')}: ${
    solos ? 'alguien los sigue enviando a cocina' : 'mantienen su propio ajuste'
  }. Se cambian aparte, en «Enviar a cocina al pedir en la mesa» y «Enviar a cocina lo que piden por QR».`;
}

export const industria: Seccion = {
  id: 'industria',
  label: 'Industria',
  ajustes: {
    mesas_y_cobro: ajustes('restaurant', 'Mesas y cobro', {
      enable_table_checkout: 'Cobrar desde la mesa',
      block_close_without_payment: 'No cerrar la mesa sin pago',
      table_search_by_categories: 'Buscar por categorías en la mesa',
      auto_delivery: 'Marcar solo lo entregado',
      qr_scan_behavior: 'Qué pasa al escanear el QR de la mesa',
      qr_auto_fire: 'Enviar a cocina lo que piden por QR',
    }),
    cocina: ajustes('restaurant', 'Cocina y comandas', {
      kitchen_mode: 'Modo de cocina',
      'hybrid_printing.print_trigger': 'Cuándo sale la comanda impresa',
      'hybrid_printing.screen_only_kds_ids': lista('Estaciones sin comanda impresa', 'pantallas'),
      tables_auto_fire_on_add: 'Enviar a cocina al pedir en la mesa',
      'kitchen_auto_fire.enabled': 'Enviar los pedidos solos a cocina',
      'kitchen_auto_fire.sources.counter': 'Los de mostrador',
      'kitchen_auto_fire.sources.online': 'Los de la tienda en línea',
      'kitchen_auto_fire.sources.delivery_chat': 'Los domicilios por chat',
      'kitchen_auto_fire.sources.scheduled': 'Los programados',
      'kitchen_auto_fire.sources.vex': 'Los que toma Vex',
      kds_voice_enabled: 'Voz en las pantallas',
      kds_confirm_status_change: 'Confirmar cada cambio en la pantalla',
      kds_delivery_mode: 'Enviar al KDS productos que no se preparan',
      paper_delivery_mode: 'Incluir en la comanda productos que no se preparan',
      'kds_deliverable_types.table': 'Se entregan: mesa',
      'kds_deliverable_types.counter': 'Se entregan: mostrador',
      'kds_deliverable_types.takeaway': 'Se entregan: para llevar',
      'kds_deliverable_types.home_delivery': 'Se entregan: domicilio',
      'kds_deliverable_types.scheduled': 'Se entregan: programados',
    }, {
      revisa: { rutas: [], con: mesasYQrAparte },
    }),
    cierre_tickets: ajustes('operations', 'Cierre de tickets de cocina', {
      ticket_closing_hour: 'Hora en que se cierran solos',
    }),
    pantallas_cocina: {
      label: 'Pantallas y estaciones de cocina',
      lee: 'GET store/kds',
      uno: 'GET store/kds/:id',
      cambios: {
        crear: op('POST store/kds', 'Crear una estación de cocina', PANTALLA),
        editar: op('PUT store/kds/:id', 'Cambiar la estación de cocina', PANTALLA),
        activar: op('POST store/kds/:id/activate', 'Activar la estación de cocina'),
        desactivar: op('DELETE store/kds/:id', 'Desactivar la estación de cocina'),
      },
    },
    mesas: {
      label: 'Mesas',
      lee: 'GET store/tables',
      uno: 'GET store/tables/:id',
      cambios: {
        crear: op('POST store/tables', 'Crear una mesa', MESA),
        crear_varias: op('POST store/tables/bulk', 'Crear varias mesas', {
          quantity: 'Cuántas',
          name_prefix: 'Nombre (se le agrega el número)',
          zone: 'Zona',
          capacity: 'Puestos',
          waiter_user_ids: lista('Meseros', 'usuarios'),
        }),
        editar: op('PATCH store/tables/:id', 'Cambiar la mesa', MESA),
        eliminar: op('DELETE store/tables/:id', 'Eliminar la mesa'),
      },
    },
    hoteleria: ajustes('hospitality', 'Hotelería', {
      check_in_time: 'Hora de llegada',
      check_out_time: 'Hora de salida',
      no_show_time: 'Hora para marcar que no llegó',
      night_audit_time: 'Hora del cierre del día',
      tra_enabled: 'Reportar huéspedes a la TRA',
      sire_enabled: 'Reportar huéspedes al SIRE',
      sire_overdue_hours: 'Horas para avisar un SIRE atrasado',
      rnt_renewal_reminder: 'Recordar la renovación del RNT',
      fontur_rate_per_mil: 'Contribución a FONTUR (por mil)',
      default_overbooking_allowance: 'Reservas de más permitidas',
      room_charge_origin: 'Cómo ve el huésped los cargos',
      folio_invoice_verification: 'Revisar la cuenta antes de facturar',
      guest_email_pre_arrival_hours: 'Horas antes de la llegada para escribirle al huésped',
      booking_hold_minutes: 'Minutos para pagar la reserva en línea',
      payment_resubmit_minutes: 'Minutos para volver a enviar el pago',
      ical_import_interval_minutes: 'Cada cuántos minutos se leen los calendarios',
    }, {
      revisa: {
        rutas: [],
        con: async (_mirar, datos, actual) => {
          reservasDeMas(
            datos.default_overbooking_allowance,
            leerRuta(actual, 'default_overbooking_allowance'),
          );
          return undefined;
        },
      },
    }),
    correos_huesped: ajustes('hospitality', 'Correos al huésped', {
      guest_email_confirmation: 'Al confirmar la reserva',
      guest_email_pre_arrival: 'Antes de llegar',
      guest_email_pre_arrival_hours: 'Horas antes de llegar',
      guest_email_post_stay: 'Después de la salida',
      guest_email_post_stay_review: 'Pedir una reseña después de la salida',
    }),
    tipos_habitacion: {
      label: 'Tipos de habitación',
      lee: 'GET store/hospitality/unit-types',
      uno: 'GET store/hospitality/unit-types/:id',
      cambios: {
        crear: op('POST store/hospitality/unit-types', 'Crear un tipo de habitación', TIPO_HABITACION, {
          revisa: { rutas: ['GET store/settings'], con: reservasDeMasAlCrear },
        }),
        editar: op(
          'PATCH store/hospitality/unit-types/:id',
          'Cambiar el tipo de habitación',
          TIPO_HABITACION,
          // Sin el tope, la ruta lo deja en la suma de adultos y niños.
          {
            juntos: ['max_adults', 'max_children', 'max_occupancy'],
            revisa: {
              rutas: [],
              con: async (_mirar, datos, actual) => {
                reservasDeMas(
                  datos.overbooking_allowance,
                  leerRuta(actual, 'overbooking_allowance'),
                );
                const tope = leerRuta(actual, 'max_occupancy');
                return tope && !('max_occupancy' in datos) && ('max_adults' in datos || 'max_children' in datos)
                  ? `El máximo de personas sigue en ${String(tope)}.`
                  : undefined;
              },
            },
          },
        ),
      },
      nota: 'Las fotos se suben en el panel.',
    },
    habitaciones: {
      label: 'Habitaciones',
      lee: 'GET store/hospitality/units',
      uno: 'GET store/hospitality/units/:id',
      nombre: ['code'],
      cambios: {
        crear: op('POST store/hospitality/units', 'Crear una habitación', HABITACION),
        crear_varias: op('POST store/hospitality/units/bulk', 'Crear varias habitaciones', {
          codes: 'Números o nombres',
          unit_type_id: lista('Tipo de habitación', 'tipos_habitacion'),
          floor: 'Piso',
          zone: 'Zona',
        }),
        editar: op('PATCH store/hospitality/units/:id', 'Cambiar la habitación', {
          ...HABITACION,
          is_active: 'Activa',
        }),
      },
    },
    temporadas: {
      label: 'Temporadas del hotel',
      lee: 'GET store/hospitality/seasons',
      cambios: {
        crear: op('POST store/hospitality/seasons', 'Crear una temporada', TEMPORADA),
        editar: op('PATCH store/hospitality/seasons/:id', 'Cambiar la temporada', TEMPORADA),
      },
    },
    planes_tarifa: {
      label: 'Planes de tarifa del hotel',
      lee: 'GET store/hospitality/rate-plans',
      uno: 'GET store/hospitality/rate-plans/:id',
      cambios: {
        crear: op('POST store/hospitality/rate-plans', 'Crear un plan de tarifa', PLAN_TARIFA),
        editar: op(
          'PATCH store/hospitality/rate-plans/:id',
          'Cambiar el plan de tarifa',
          PLAN_TARIFA,
        ),
      },
      nota: '`prices` se reemplaza entera: envíala completa.',
    },
    politicas_cancelacion: {
      label: 'Políticas de cancelación del hotel',
      lee: 'GET store/hospitality/cancellation-policies',
      cambios: {
        crear: op(
          'POST store/hospitality/cancellation-policies',
          'Crear una política de cancelación',
          POLITICA,
        ),
        editar: op(
          'PATCH store/hospitality/cancellation-policies/:id',
          'Cambiar la política de cancelación',
          POLITICA,
        ),
      },
    },
    gimnasio: ajustes('membership', 'Accesos del gimnasio', {
      ambient_access_enabled: 'Avisos de acceso mientras usas otras pantallas',
      qr_kiosk_mode: 'Modo kiosco',
      qr_scanner_default_mode: 'Cómo abre el lector de QR',
      capacity_control_enabled: 'Controlar el aforo',
      max_capacity: 'Aforo máximo',
      turnstile_mode: 'Torniquete',
      re_entry_mode: 'Si vuelve a entrar',
      re_entry_window_hours: 'Horas para contar un reingreso',
      auto_leveling_enabled: 'Corregir el aforo solo',
      auto_leveling_interval_hours: 'Cada cuántas horas se corrige',
    }),
    planes_gimnasio: {
      label: 'Planes de membresía',
      lee: 'GET store/memberships/plans',
      uno: 'GET store/memberships/plans/:id',
      cambios: {
        crear: op('POST store/memberships/plans', 'Crear un plan de membresía', PLAN_GIMNASIO, {
          no_si: impuestoSinModo,
        }),
        editar: op('PATCH store/memberships/plans/:id', 'Cambiar el plan de membresía', PLAN_GIMNASIO, {
          no_si: impuestoSinModo,
        }),
        eliminar: op('DELETE store/memberships/plans/:id', 'Eliminar el plan de membresía', undefined, {
          aviso: 'Si alguien tiene o tuvo este plan, no se borra: queda desactivado.',
          resultado: (respuesta) =>
            leerRuta(respuesta, 'deactivated') === true
              ? 'El plan no se eliminó porque tiene membresías: quedó desactivado.'
              : 'El plan de membresía quedó eliminado.',
        }),
      },
    },
    produccion: {
      label: 'Producción',
      lee: 'GET store/manufacturing/settings',
      cambios: {
        editar: op('PATCH store/manufacturing/settings', 'Cambiar los ajustes de producción', {
          default_input_location_id: lista('Bodega de insumos', 'bodegas'),
          default_output_location_id: lista('Bodega de lo producido', 'bodegas'),
          cost_method: 'Cómo se calcula el costo',
          lot_required: 'Pedir el lote',
          wip_account_id: lista('Cuenta de producción en proceso', 'cuentas'),
        }),
      },
    },
    plantas: {
      label: 'Plantas de producción',
      lee: 'GET store/manufacturing/plants',
      consulta: { include_inactive: true },
      uno: 'GET store/manufacturing/plants/:id',
      cambios: {
        crear: op('POST store/manufacturing/plants', 'Crear una planta', {
          ...PLANTA,
          product_ids: lista('Productos que hace', 'productos'),
        }),
        editar: op('PATCH store/manufacturing/plants/:id', 'Cambiar la planta', {
          ...PLANTA,
          is_active: 'Activa',
        }),
        predeterminar: op(
          'POST store/manufacturing/plants/:id/default',
          'Dejar como predeterminada la planta',
        ),
      },
    },
    reservas: ajustes('reservations', 'Reservas', {
      allow_direct_reschedule: 'El cliente cambia su cita solo',
      allow_bookings_without_payment: 'Agendar antes del cobro',
    }),
    estaciones: {
      label: 'Estaciones de servicio',
      lee: 'GET store/service-stations',
      uno: 'GET store/service-stations/:id',
      cambios: {
        crear: op('POST store/service-stations', 'Crear una estación', ESTACION, {
          no_si: estacionMal,
        }),
        editar: op('PATCH store/service-stations/:id', 'Cambiar la estación', ESTACION, {
          no_si: estacionMal,
          revisa: {
            rutas: [],
            con: async (_mirar, datos, actual) => estacionPierde(datos, actual),
          },
        }),
        cambiar_servicios: op(
          'PUT store/service-stations/:id/services',
          'Cambiar los servicios de la estación',
          { product_ids: lista('Servicios', 'productos', 'services.product_id') },
          { aviso: 'Quedan solo los de la lista.' },
        ),
        cambiar_equipo: op(
          'PUT store/service-stations/:id/providers',
          'Cambiar quién atiende en la estación',
          { provider_ids: lista('Personas', 'profesionales', 'providers.provider_id') },
          { aviso: 'Quedan solo los de la lista.' },
        ),
        desactivar: op(
          'DELETE store/service-stations/:id',
          'Desactivar la estación',
          undefined,
          { aviso: 'No se borra: queda inactiva en la lista. Se activa otra vez al editar su estado.' },
        ),
      },
    },
    horario_estaciones: horarioDe('Horario de cada estación', 'GET store/service-stations', {
      uno: 'GET store/service-stations/:id/schedules',
      envuelve: 'schedules',
      es: 'estaciones',
      nombre: ['name'],
      cambios: {
        editar: op(
          'PUT store/service-stations/:id/schedules',
          'Cambiar el horario de la estación',
          { schedules: HORARIO('weekday') },
        ),
      },
    }),
    equipo_servicio: {
      label: 'Equipo que atiende reservas',
      lee: 'GET store/reservations/providers',
      uno: 'GET store/reservations/providers/:id',
      nombre: ['display_name'],
      ve: { 'services.product_id': 'Servicios que presta' },
      cambios: {
        crear: op('POST store/reservations/providers', 'Agregar a quien atiende', {
          user_id: lista('Persona', 'usuarios'),
          ...PROFESIONAL,
        }),
        editar: op('PATCH store/reservations/providers/:id', 'Cambiar los datos de quien atiende', {
          ...PROFESIONAL,
          is_active: 'Activa',
          uses_store_hours: 'Atiende en el horario de la tienda',
          allows_concurrent_services: 'Atiende varios a la vez',
          sort_order: 'Orden',
        }),
        cambiar_servicios: op(
          'POST store/reservations/providers/:id/services/bulk',
          'Cambiar los servicios que presta',
          { action: 'Qué se hace', product_ids: lista('Servicios', 'productos') },
        ),
      },
    },
    horario_equipo: horarioDe('Horario de quien atiende', 'GET store/reservations/providers', {
      uno: 'GET store/reservations/providers/:id/schedules',
      envuelve: 'items',
      es: 'profesionales',
      nombre: ['display_name'],
      cambios: {
        editar: op(
          'PUT store/reservations/providers/:id/schedules',
          'Cambiar el horario de',
          { items: HORARIO('day_of_week') },
          { aviso: 'Deja de seguir el horario de la tienda.' },
        ),
      },
    }),
    despachos: ajustes('dispatch', 'Despachos', {
      enable_dispatch_with_remision: 'Despachar con remisión',
      enable_dispatch_direct_delivery: 'Entrega directa',
      enable_dispatch_to_pool: 'Dejar en ruta para repartir',
      default_method: 'Método predeterminado',
      ticket_print: 'Imprimir el tiquete de despacho',
      requires_dispatch_address: 'Pedir la dirección',
      deliver_dishes_on_dispatch: 'Entregar los platos al despachar',
      order_state_update_mode: 'Cuándo cambia el estado de la orden',
      default_payment_timing: 'Cuándo se paga',
      default_settlement_type: 'Cómo se le paga a quien entrega',
      default_origin_location_id: lista('Bodega de salida', 'bodegas'),
    }),
    tarifa_repartidor: ajustes('carrier', 'Tarifa del repartidor', {
      'default_tariff.mode': 'Se paga por',
      'default_tariff.amount': 'Valor',
      'default_tariff.currency': 'Moneda',
    }),
    vehiculos: {
      label: 'Vehículos',
      lee: 'GET store/vehicles',
      uno: 'GET store/vehicles/:id',
      nombre: ['plate'],
      cambios: {
        crear: op('POST store/vehicles', 'Crear un vehículo', VEHICULO, { no_si: pagoSinForma }),
        editar: op('PATCH store/vehicles/:id', 'Cambiar el vehículo', VEHICULO, {
          no_si: pagoSinForma,
        }),
        eliminar: op('DELETE store/vehicles/:id', 'Eliminar el vehículo'),
      },
    },
    domiciliarios: {
      label: 'Domiciliarios rápidos',
      lee: 'GET store/dispatch-couriers',
      cambios: {
        crear: op('POST store/dispatch-couriers', 'Agregar un domiciliario', { name: 'Nombre' }),
        editar: op('PATCH store/dispatch-couriers/:id', 'Cambiar el domiciliario', {
          name: 'Nombre',
        }),
        eliminar: op('DELETE store/dispatch-couriers/:id', 'Quitar el domiciliario'),
      },
    },
    calendarios_externos: {
      label: 'Calendarios externos (Airbnb, Booking)',
      lee: 'GET store/hospitality/channels/ical/imports',
      ve: { last_synced_at: 'Última lectura', last_sync_status: 'Cómo quedó' },
      nombre: ['name', 'unit.code'],
      cambios: {
        leer_ahora: op(
          'POST store/hospitality/channels/ical/imports/:id/sync',
          'Leer ahora el calendario',
          undefined,
          {
            // La ruta responde bien aunque el canal no entregue el calendario.
            resultado: (respuesta) => {
              const mensaje = String(leerRuta(respuesta, 'last_sync_message') ?? '');
              if (leerRuta(respuesta, 'last_sync_status') === 'error') {
                throw new Rechazo(mensaje || 'No se pudo leer el calendario del canal');
              }
              return ['Calendario leído.', mensaje].filter(Boolean).join(' ');
            },
          },
        ),
        quitar: op(
          'DELETE store/hospitality/channels/ical/imports/:id',
          'Dejar de leer el calendario',
        ),
      },
    },
  },
  en_el_panel: {
    'Ofrecer una estación para que el cliente la reserve':
      'Crea o une un servicio con su foto, y se revisa viéndolo: Reservas › Estaciones.',
    'Usar las reglas del tipo de estación':
      'Cambia muchas reglas a la vez: se ven juntas en Reservas › Estaciones.',
    'Productos de una planta que ya existe':
      'Se reemplaza la lista entera y por aquí no se ve cuáles tiene hoy: Industria › Producción.',
    'Conectar un calendario externo':
      'Su enlace da acceso a las reservas: la persona lo pega en Industria › Hotelería.',
    'Clave de la TRA': 'Es un secreto: se escribe en Industria › Hotelería.',
    'Lector de huella': 'Lleva una llave y se empareja con el equipo, en Industria › Gimnasio.',
    'Plano de las mesas y sus QR': 'Se acomodan y se imprimen viéndolos, en Mesas.',
    'Vista, tamaño y voz de cada pantalla de cocina':
      'Se guardan en cada equipo: se cambian en la misma pantalla.',
  },
};
