import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

/** Tablas de la tienda que lee la validación automática dentro de la transacción. */
const STORE_TABLES = new Set([
  'payment_assistant_settings',
  'payment_requests',
  'coupons',
  'payment_validation_records',
  'payment_validation_events',
  'bank_payment_notices',
  'bank_payment_notice_uses',
  'payment_ai_analyses',
  'service_deposits',
  'lodging_deposits',
  'lodging_reservation_payments',
]);
const READS = new Set(['findFirst', 'findMany', 'count']);

/**
 * `StorePrismaService.$transaction` entrega un cliente SIN alcance de tienda.
 * Esta fachada agrega `store_id` a cada lectura de las tablas de la tienda, para
 * repetir el mismo cruce (`PaymentMatchingService`) dentro de la transacción sin
 * ver datos de otra. `payments`, los usos de cupón, los abonos (separados y
 * cartera), las paradas de ruta y la billetera ya van acotados por su orden, plan,
 * cuenta, remisión o billetera, y el resto usa ids que salieron de la configuración de la tienda.
 */
export function storeScopedTx(tx: any, storeId: number): StorePrismaService {
  const scopedModel = (model: any) =>
    new Proxy({} as any, {
      get(_target, method) {
        if (!READS.has(String(method))) return model[method];
        return (args: { where?: unknown } = {}) =>
          model[method]({ ...args, where: { AND: [args.where ?? {}, { store_id: storeId }] } });
      },
    });
  return new Proxy({} as any, {
    get(_target, name) {
      // Quien lo pide ya dice las tiendas: un correo compartido mira las cuentas de todas las suyas.
      if (name === 'withoutScope') return () => tx;
      const member = tx[name];
      if (STORE_TABLES.has(String(name))) return scopedModel(member);
      return typeof member === 'function' ? member.bind(tx) : member;
    },
  }) as StorePrismaService;
}
