import {
  collectBankTransferAccountIds,
  hasLegacyBankTransferAccount,
} from '../../../../../common/helpers/bank-account-availability.helper';
import {
  ajustes,
  leido,
  lista,
  op,
  Rechazo,
  renglones,
  type Campos,
  type Mirar,
  type Operacion,
  type Seccion,
} from '../mcp-config.types';
import { enOrden, leerRuta } from '../mcp-config.text';

/** Las cuentas escogidas en el método. `undefined`: no ha escogido, ofrece todas. */
const escogidas = (metodo: unknown): number[] | undefined =>
  Array.isArray(leerRuta(metodo, 'custom_config.accounts'))
    ? collectBankTransferAccountIds(leerRuta(metodo, 'custom_config'))
    : undefined;

const METODO: Campos = {
  display_name: 'Nombre',
  min_amount: 'Valor mínimo',
  max_amount: 'Valor máximo',
  cuentas: {
    label: 'Cuentas donde te pagan, en orden (solo Transferencia bancaria)',
    lista: 'cuentas_banco',
    leer: escogidas,
  },
};

const tipoDe = (metodo: unknown) => leerRuta(metodo, 'system_payment_method.type|type');

function cuentasMal(
  { cuentas }: Record<string, unknown>,
  metodo: unknown,
): string | undefined {
  if (cuentas === undefined) return undefined;
  if (tipoDe(metodo) !== 'bank_transfer') return 'Solo Transferencia bancaria lleva cuentas.';
  if (!Array.isArray(cuentas) || !cuentas.length) {
    return 'Transferencia bancaria lleva al menos una cuenta en `cuentas`, como lista: [1, 2].';
  }
  return hasLegacyBankTransferAccount(leerRuta(metodo, 'custom_config'))
    ? 'El método tiene una cuenta escrita a mano que no está en la lista de cuentas y se perdería. Guárdalo primero en Pagos › Métodos de pago.'
    : undefined;
}

/** Lo que Vendix pediría al agregarlo, dicho antes de que la persona apruebe. */
function faltaParaAgregar(datos: Record<string, unknown>, metodo: unknown): string | undefined {
  if (leerRuta(metodo, 'is_gateway') === true) {
    return 'Es una pasarela: la persona la conecta con sus llaves en Conectores › Pagos.';
  }
  if (tipoDe(metodo) === 'bank_transfer' && datos.cuentas === undefined) {
    return 'Falta en qué cuentas te pagan (`cuentas`): los números de `cuentas_bancarias`. Si no hay ninguna, crea primero la cuenta.';
  }
  if (tipoDe(metodo) !== 'bank_transfer' && leerRuta(metodo, 'requires_config') === true) {
    return 'Ese método pide datos propios y por aquí no se escriben: la persona lo agrega en Pagos › Métodos de pago.';
  }
  return cuentasMal(datos, metodo);
}

/** El método guarda los datos de cada cuenta, no solo su número. */
const CON_CUENTAS: Operacion['completa'] = {
  rutas: ['GET store/payments/bank-accounts'],
  con: async (mirar, { cuentas, ...cuerpo }) => {
    if (!Array.isArray(cuentas)) return cuerpo;
    const filas = (await mirar('GET store/payments/bank-accounts')) as
      | Record<string, unknown>[]
      | undefined;
    const accounts = [...new Set(cuentas.map(Number))].map((id) => {
      const cuenta = filas?.find((fila) => fila.id === id);
      if (!cuenta) throw new Rechazo(`No existe esa cuenta bancaria (${id}) en esta tienda.`);
      const { can_edit: _editable, image_url: _firma, ...datos } = cuenta;
      return datos;
    });
    return { ...cuerpo, custom_config: { accounts } };
  },
};

/** Si el cliente verá esa cuenta: depende del método, no de la cuenta. */
async function dondeSeOfrece(
  mirar: Mirar,
  datos: Record<string, unknown>,
  cuenta: unknown,
): Promise<string> {
  const id = leerRuta(cuenta, 'id');
  if (id === undefined) {
    const cuentas = (await mirar('GET store/payments/bank-accounts')) as unknown[] | undefined;
    if (cuentas?.some((fila) => leerRuta(fila, 'account_number') === datos.account_number)) {
      throw new Rechazo('Ya hay una cuenta con ese número. Para cambiar sus datos usa `editar`.');
    }
  }
  const metodos = (await mirar('GET store/payment-methods')) as unknown[] | undefined;
  const revisa =
    id === undefined
      ? 'Revisa el número. Si la habías quitado, vuelve con estos datos y sin su imagen; si Transferencia bancaria ya la tenía escogida, tus clientes la ven de una vez, y en caja salen los datos anteriores hasta que guardes ese método en Pagos › Métodos de pago.'
      : 'Revisa el número.';
  if (!metodos) return `${revisa} Mira en Pagos si Transferencia bancaria la ofrece.`;
  const metodo = metodos.find((fila) => tipoDe(fila) === 'bank_transfer');
  if (!metodo || leerRuta(metodo, 'state') !== 'enabled') {
    return `${revisa} Tus clientes todavía no la ven: la tienda no tiene activa Transferencia bancaria.`;
  }
  const lista_actual = escogidas(metodo);
  if (!lista_actual) return `${revisa} Tus clientes podrán pagar a esta cuenta.`;
  if (!lista_actual.includes(Number(id))) {
    return `${revisa} Tus clientes no la ven todavía: Transferencia bancaria ya tiene escogidas sus cuentas. Para ofrecerla, agrégala en \`cuentas\` de ese método.`;
  }
  return `${revisa} Tus clientes pagan a esta cuenta en línea. En caja se siguen viendo los datos anteriores hasta que guardes Transferencia bancaria en Pagos › Métodos de pago.`;
}

const SE_OFRECE: Operacion['revisa'] = {
  rutas: ['GET store/payment-methods', 'GET store/payments/bank-accounts'],
  con: dondeSeOfrece,
};

/** Una cuenta quitada vuelve al agregarla: sin esto, con la llave y el QR de antes. */
const COMO_NUEVA: Operacion['completa'] = {
  rutas: [],
  con: async (_mirar, cuerpo) => ({
    bank_code: null,
    bre_b_key: null,
    image_s3_key: null,
    ...cuerpo,
  }),
};

const DE_LA_EMPRESA =
  'Si la cuenta es de la empresa, el cambio vale en todas las tiendas que la usan.';

const CUENTA: Campos = {
  name: 'Nombre',
  bank_name: 'Banco',
  bank_code: 'Código del banco',
  account_number: 'Número de cuenta',
  bre_b_key: 'Llave Bre-B',
};

/** Lo mismo que entiende el panel mientras no se guarde nada. */
const rolesQueAvisan = (actual: unknown): unknown => leerRuta(actual, 'roles') ?? ['waiter'];
/** No atienden mesas ni órdenes: el panel tampoco los ofrece. */
const NO_SON_DEL_EQUIPO = ['customer', 'super_admin'];

async function revisarRolesQueAvisan(
  mirar: Mirar,
  { enabled, roles }: Record<string, unknown>,
  actual: unknown,
): Promise<undefined> {
  const antes = rolesQueAvisan(actual) as unknown[];
  const quedan = roles === undefined ? antes : roles;
  if (!Array.isArray(quedan)) throw new Rechazo('`roles` es una lista con el nombre de cada rol.');
  if ((enabled ?? leerRuta(actual, 'enabled')) === true && !quedan.length) {
    throw new Rechazo('Elige al menos un rol que pueda avisar pagos, en `roles`.');
  }
  if (roles === undefined) return undefined;
  const respuesta = await mirar('GET store/roles');
  if (!Array.isArray(respuesta)) return undefined;
  const hay = respuesta
    .map((rol) => leerRuta(rol, 'name'))
    .filter((name) => !NO_SON_DEL_EQUIPO.includes(String(name)));
  const mal = quedan.filter((name) => !hay.includes(name) && !antes.includes(name));
  if (mal.length) {
    throw new Rechazo(`No hay un rol del equipo con ese nombre: ${mal.join(', ')}. Hay: ${hay.join(', ')}.`);
  }
  return undefined;
}

export const pagos: Seccion = {
  id: 'pagos',
  label: 'Pagos',
  ajustes: {
    metodos_pago: {
      label: 'Métodos de pago',
      lee: 'GET store/payment-methods',
      uno: 'GET store/payment-methods/:methodId',
      nombre: ['display_name|system_payment_method.display_name'],
      ve: {
        state: 'Estado',
        display_order: 'Orden',
        type: leido('Tipo', 'system_payment_method.type'),
        gateway_connected: 'Pasarela conectada',
      },
      cambios: {
        editar: op('PATCH store/payment-methods/:methodId', 'Cambiar el método de pago', METODO, {
          no_si: cuentasMal,
          completa: CON_CUENTAS,
        }),
        activar: op('PATCH store/payment-methods/:methodId/enable', 'Activar el método de pago'),
        desactivar: op(
          'PATCH store/payment-methods/:methodId/disable',
          'Desactivar el método de pago',
          undefined,
          { aviso: 'Deja de aparecer al cobrar.' },
        ),
        ordenar: op('POST store/payment-methods/reorder', 'Ordenar los métodos de pago', {
          methods: renglones('Orden', { id: 'metodos_pago' }),
        }, {
          aviso: enOrden('display_name|system_payment_method.display_name'),
        }),
        eliminar: op(
          'DELETE store/payment-methods/:methodId',
          'Quitar el método de pago',
          undefined,
          { aviso: 'Si ya se usó en un pago no se puede quitar: en ese caso, desactívalo.' },
        ),
      },
      nota: 'Para usar uno nuevo, mira `metodos_disponibles`. `ordenar` recibe todos, en el orden nuevo: [{"id": 1}, {"id": 2}]. En Transferencia bancaria, `cuentas` son los números de `cuentas_bancarias` que ve el cliente: va la lista completa.',
    },
    metodos_disponibles: {
      label: 'Métodos de pago que se pueden agregar',
      lee: 'GET store/payment-methods/available',
      nombre: ['display_name|name'],
      ve: { type: 'Tipo', is_gateway: 'Necesita una pasarela conectada' },
      cambios: {
        agregar: op(
          'POST store/payment-methods/enable/:systemMethodId',
          'Agregar el método de pago',
          METODO,
          { no_si: faltaParaAgregar, completa: CON_CUENTAS },
        ),
      },
      nota: 'Transferencia bancaria necesita `cuentas`: los números de `cuentas_bancarias` donde te pagan.',
    },
    cuentas_bancarias: {
      label: 'Cuentas bancarias donde te pagan',
      lee: 'GET store/payments/bank-accounts',
      nombre: ['bank_name', 'name'],
      ve: { can_edit: 'Se puede cambiar aquí' },
      personal: true,
      cambios: {
        crear: op('POST store/payments/bank-accounts', 'Agregar una cuenta bancaria', CUENTA, {
          revisa: SE_OFRECE,
          completa: COMO_NUEVA,
          aviso: 'Si tu empresa lleva lo fiscal unificado, queda para todas sus tiendas.',
        }),
        editar: op('PATCH store/payments/bank-accounts/:id', 'Cambiar la cuenta bancaria', CUENTA, {
          revisa: SE_OFRECE,
          aviso: DE_LA_EMPRESA,
        }),
        cerrar: op('DELETE store/payments/bank-accounts/:id', 'Quitar la cuenta bancaria', undefined, {
          aviso: DE_LA_EMPRESA,
        }),
      },
    },
    transferencias: ajustes('transfer_verification', 'Cobro por transferencia', {
      on_charge: 'Al cobrar por transferencia',
      alert_minutes: 'Minutos para avisar que no llega',
    }, {
      revisa: {
        rutas: [],
        con: async (_mirar, { on_charge }) =>
          on_charge === 'wait'
            ? 'La venta queda pendiente hasta verificar la transferencia; después finalizas la orden. No aplica a cuentas divididas, recepción del hotel ni estaciones.'
            : undefined,
      },
    }),
    avisos_de_pago: ajustes('reported_payments', 'Los meseros pueden avisar pagos', {
      enabled: 'Los meseros pueden avisar pagos',
      roles: { label: 'Quién puede avisar', leer: rolesQueAvisan },
    }, {
      revisa: { rutas: ['GET store/roles'], con: revisarRolesQueAvisan },
      nota: '`roles` lleva el `name` de cada rol, como viene en Equipo, ajuste `roles`. Reemplaza la lista. Avisar no da permiso para cobrar.',
    }),
    voz_de_pagos: ajustes('payment_voice', 'Pagos en voz alta', {
      enabled: 'Decir los pagos en voz alta',
      detail: 'Qué dice además del valor',
      announce_confirmed: 'Los confirmados',
      announce_unverified: 'Los que falta verificar',
      announce_repeated: 'Los repetidos',
      announce_review: 'Los que hay que revisar',
    }),
    validacion: {
      label: 'Validación automática de pagos',
      lee: 'GET store/payment-center/assistant/settings',
      ve: { mode: 'Qué hace al encontrar el pago' },
      cambios: {
        editar: op(
          'PATCH store/payment-center/assistant/settings',
          'Cambiar la validación automática de pagos',
          {
            enabled: 'Validación automática',
            notices_email_enabled: 'Leer los avisos del banco por correo',
            ai_enabled: leido('Leer con inteligencia artificial', 'ai.enabled'),
            auto_finish_orders: 'Terminar la orden al confirmar el pago',
            window_before_minutes: 'Minutos antes de la venta',
            window_after_minutes: 'Minutos después de la venta',
            pos_window_minutes: 'Minutos en el punto de venta',
            amount_tolerance_abs: 'Diferencia permitida (valor)',
            amount_tolerance_pct: 'Diferencia permitida (%)',
            auto_max_amount: 'Valor máximo que se confirma solo',
            destination_bank_account_ids: lista('Cuentas que se revisan', 'cuentas_banco'),
          },
          {
            revisa: {
              rutas: [],
              con: async (_mirar, { destination_bank_account_ids }) =>
                destination_bank_account_ids === undefined
                  ? undefined
                  : 'Si el correo de avisos lo comparten varias tiendas, las cuentas que se revisan también cambian en ellas.',
            },
          },
        ),
      },
    },
    conciliacion: ajustes('bank_reconciliation', 'Conciliación bancaria', {
      enabled: 'Conciliación bancaria',
      allow_reopen: 'Volver a abrir una conciliación cerrada',
    }),
  },
  en_el_panel: {
    'Llaves de Wompi y otras pasarelas':
      'Son secretos: la persona las escribe en Conectores › Pagos. Por aquí se ve si la pasarela está conectada.',
    'Agregar Datáfono u otro método que pide datos propios':
      'Cada uno pide datos distintos: la persona los llena en Pagos › Métodos de pago.',
    'Confirmar pagos sin que nadie los revise':
      'Pide leer y aceptar un aviso de riesgo, en Pagos › Validación automática.',
    'Correo que reenvía los avisos del banco':
      'Se conecta con un código que llega al correo, en Pagos › Validación automática.',
    'Imagen del código QR de una cuenta': 'Es un archivo: se sube en Pagos.',
  },
};
