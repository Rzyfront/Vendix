import { ajustes, leido, lista, op, renglones, type Campos, type Seccion } from '../mcp-config.types';

const METODO: Campos = {
  display_name: 'Nombre',
  min_amount: 'Valor mínimo',
  max_amount: 'Valor máximo',
};

const CUENTA: Campos = {
  name: 'Nombre',
  bank_name: 'Banco',
  bank_code: 'Código del banco',
  account_number: 'Número de cuenta',
  bre_b_key: 'Llave Bre-B',
};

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
        editar: op('PATCH store/payment-methods/:methodId', 'Cambiar el método de pago', METODO),
        activar: op('PATCH store/payment-methods/:methodId/enable', 'Activar el método de pago'),
        desactivar: op(
          'PATCH store/payment-methods/:methodId/disable',
          'Desactivar el método de pago',
          undefined,
          { aviso: 'Deja de aparecer al cobrar.' },
        ),
        ordenar: op('POST store/payment-methods/reorder', 'Ordenar los métodos de pago', {
          methods: renglones('Orden', { id: 'metodos_pago' }),
        }),
        eliminar: op('DELETE store/payment-methods/:methodId', 'Quitar el método de pago'),
      },
      nota: 'Para usar uno nuevo, mira `metodos_disponibles`. `ordenar` recibe todos, en el orden nuevo: [{"id": 1}, {"id": 2}].',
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
        ),
      },
    },
    cuentas_bancarias: {
      label: 'Cuentas bancarias donde te pagan',
      lee: 'GET store/payments/bank-accounts',
      nombre: ['bank_name', 'name'],
      ve: { can_edit: 'Se puede cambiar aquí' },
      personal: true,
      cambios: {
        crear: op('POST store/payments/bank-accounts', 'Agregar una cuenta bancaria', CUENTA, {
          aviso: 'Tus clientes pagarán a esta cuenta. Revisa el número.',
        }),
        editar: op('PATCH store/payments/bank-accounts/:id', 'Cambiar la cuenta bancaria', CUENTA, {
          aviso: 'Tus clientes pagarán a esta cuenta. Revisa el número.',
        }),
        cerrar: op('DELETE store/payments/bank-accounts/:id', 'Quitar la cuenta bancaria'),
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
    'Confirmar pagos sin que nadie los revise':
      'Pide leer y aceptar un aviso de riesgo, en Pagos › Validación automática.',
    'Correo que reenvía los avisos del banco':
      'Se conecta con un código que llega al correo, en Pagos › Validación automática.',
    'Imagen del código QR de una cuenta': 'Es un archivo: se sube en Pagos.',
  },
};
