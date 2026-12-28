import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from './shared/client';

export interface SeedSystemPaymentMethodsResult {
  methodsCreated: number;
  methodsSkipped: number;
  /**
   * Métodos cuyo `config_schema` se reescribió. El seed es CREATE-ONLY salvo
   * la excepción de `bank_transfer` (ver el bloque previo al bucle): su
   * esquema viejo se creó antes de que existiera `accounts[]` y el skip lo
   * dejaba congelado para siempre.
   */
  methodsUpdated: number;
}

/**
 * DEPENDENCIES: This seed function has no dependencies
 * Can be run independently at any time
 *
 * Creates system-wide payment methods available to all organizations
 */
export async function seedSystemPaymentMethods(
  prisma?: PrismaClient,
): Promise<SeedSystemPaymentMethodsResult> {
  const client = prisma || getPrismaClient();

  const systemMethods = [
    {
      name: 'cash',
      display_name: 'Efectivo',
      description: 'Pago en efectivo en punto de venta',
      type: 'cash',
      provider: 'internal',
      is_active: true,
      requires_config: false,
      supported_currencies: ['USD', 'MXN', 'EUR', 'COP'],
      min_amount: 0,
      processing_mode: 'DIRECT', // Requires physical presence at store
      dian_code: '10', // Efectivo
    },
    {
      name: 'stripe_card',
      display_name: 'Tarjeta de Crédito/Débito (Stripe)',
      description: 'Pagos con tarjeta procesados por Stripe',
      type: 'card',
      provider: 'stripe',
      logo_url: 'https://cdn.vendix.com/logos/stripe.png',
      is_active: true,
      requires_config: true,
      config_schema: {
        type: 'object',
        required: ['publishable_key', 'secret_key'],
        properties: {
          publishable_key: {
            type: 'string',
            description: 'Stripe Publishable Key',
          },
          secret_key: {
            type: 'string',
            description: 'Stripe Secret Key',
          },
          webhook_secret: {
            type: 'string',
            description: 'Stripe Webhook Secret',
          },
        },
      },
      supported_currencies: ['USD', 'MXN', 'EUR', 'COP'],
      processing_fee_type: 'percentage',
      processing_fee_value: 2.9,
      processing_mode: 'ONLINE', // Processed via payment gateway
      dian_code: '48', // Tarjeta credito
    },
    {
      name: 'paypal',
      display_name: 'PayPal',
      description: 'Pagos a través de PayPal',
      type: 'paypal',
      provider: 'paypal',
      logo_url: 'https://cdn.vendix.com/logos/paypal.png',
      is_active: true,
      requires_config: true,
      config_schema: {
        type: 'object',
        required: ['client_id', 'client_secret'],
        properties: {
          client_id: {
            type: 'string',
            description: 'PayPal Client ID',
          },
          client_secret: {
            type: 'string',
            description: 'PayPal Client Secret',
          },
          mode: {
            type: 'string',
            enum: ['sandbox', 'live'],
            description: 'PayPal Environment Mode',
          },
        },
      },
      supported_currencies: ['USD', 'EUR', 'COP'],
      processing_fee_type: 'percentage',
      processing_fee_value: 3.4,
      processing_mode: 'ONLINE', // Processed via payment gateway
      dian_code: '1', // Instrumento no definido
    },
    {
      name: 'bank_transfer',
      display_name: 'Transferencia Bancaria',
      description: 'Pago mediante transferencia bancaria',
      type: 'bank_transfer',
      provider: 'internal',
      is_active: true,
      requires_config: true,
      config_schema: {
        type: 'object',
        required: ['accounts'],
        properties: {
          // QUI-728 — multi-cuenta para transferencia. Cada ref apunta a una
          // `bank_accounts` (id) o es un legacy auto-migrado sin vínculo.
          accounts: {
            type: 'array',
            description:
              'Cuentas bancarias de destino del pago por transferencia',
            items: {
              type: 'object',
              required: ['bank_name', 'account_number'],
              properties: {
                id: {
                  type: 'number',
                  description:
                    'Id de la cuenta en bank_accounts (opcional en legacy)',
                },
                name: {
                  type: 'string',
                  description: 'Nombre de la cuenta',
                },
                bank_name: {
                  type: 'string',
                  description: 'Nombre del banco',
                },
                account_number: {
                  type: 'string',
                  description: 'Número de cuenta',
                },
                account_holder: {
                  type: 'string',
                  description: 'Titular de la cuenta',
                },
                swift_code: {
                  type: 'string',
                  description: 'Código SWIFT/BIC',
                },
                clabe: {
                  type: 'string',
                  description: 'CLABE interbancaria (México)',
                },
                legacy: {
                  type: 'boolean',
                  description:
                    'true si fue migrada desde la configuración anterior',
                },
              },
            },
          },
        },
      },
      supported_currencies: ['USD', 'MXN', 'COP'],
      processing_mode: 'ONLINE', // No physical presence required
      dian_code: '47', // Transferencia debito bancaria
    },
    {
      name: 'payment_vouchers',
      display_name: 'Datáfono',
      description: 'Pago con tarjeta débito o crédito mediante datáfono',
      type: 'voucher',
      provider: 'internal',
      is_active: true,
      requires_config: true,
      config_schema: {
        type: 'object',
        required: ['allow_validation'],
        properties: {
          allow_validation: {
            type: 'boolean',
            description: 'Permitir validación de pagos por datáfono',
          },
          require_verification: {
            type: 'boolean',
            description: 'Requerir verificación de pagos por datáfono',
          },
          voucher_prefix: {
            type: 'string',
            description: 'Prefijo para códigos de transacción del datáfono',
          },
          min_amount: {
            type: 'number',
            description: 'Monto mínimo del pago por datáfono',
          },
          max_amount: {
            type: 'number',
            description: 'Monto máximo del pago por datáfono',
          },
        },
      },
      supported_currencies: ['USD', 'MXN', 'EUR', 'COP'],
      processing_fee_type: 'fixed',
      processing_fee_value: 0,
      processing_mode: 'ONLINE', // Digital vouchers
      dian_code: '1', // Instrumento no definido
    },
    {
      name: 'wompi',
      display_name: 'Wompi (Nequi, PSE, Tarjetas, Bancolombia)',
      description: 'Gateway de pagos colombiano. Incluye Nequi, PSE, tarjetas locales y transferencias Bancolombia.',
      type: 'wompi',
      provider: 'wompi',
      is_active: true,
      requires_config: true,
      config_schema: {
        type: 'object',
        required: ['public_key', 'private_key', 'events_secret', 'integrity_secret'],
        properties: {
          public_key: {
            type: 'string',
            title: 'Public Key',
            description: 'Llave pública de Wompi (pub_test_ o pub_prod_)',
          },
          private_key: {
            type: 'string',
            title: 'Private Key',
            description: 'Llave privada de Wompi (prv_test_ o prv_prod_)',
            format: 'password',
          },
          events_secret: {
            type: 'string',
            title: 'Events Secret',
            description: 'Secret para validar webhooks de Wompi',
            format: 'password',
          },
          integrity_secret: {
            type: 'string',
            title: 'Integrity Secret',
            description: 'Secret para firmas de integridad',
            format: 'password',
          },
          environment: {
            type: 'string',
            title: 'Ambiente',
            description: 'Ambiente de Wompi (sandbox para pruebas, production para producción)',
            enum: ['SANDBOX', 'PRODUCTION'],
            default: 'SANDBOX',
          },
        },
      },
      default_config: { environment: 'SANDBOX' },
      supported_currencies: ['COP'],
      processing_fee_type: 'percentage',
      processing_fee_value: 2.99,
      processing_mode: 'ONLINE',
      dian_code: '1', // Wompi multiplexa tarjeta/PSE/Nequi: el instrumento real no se persiste.
    },
    {
      // QUI-1406: sus llaves se guardan en Conectores. Nace apagado
      // (`is_active: false`): ninguna tienda lo ve hasta que la plataforma lo
      // active, después de probarlo con llaves de prueba de Addi.
      name: 'addi',
      display_name: 'Addi (compra ahora, paga después)',
      description: 'El cliente paga a cuotas con Addi y la tienda recibe la venta completa.',
      type: 'addi',
      provider: 'addi',
      is_active: false,
      requires_config: true,
      default_config: { environment: 'SANDBOX' },
      supported_currencies: ['COP'],
      processing_mode: 'ONLINE',
      dian_code: '1',
    },
    {
      name: 'wallet',
      display_name: 'Saldo Wallet (Prepago)',
      description: 'Permite a los clientes pagar con saldo precargado en su wallet interna de la tienda.',
      type: 'wallet',
      provider: 'internal',
      is_active: true,
      requires_config: false,
      supported_currencies: ['COP'],
      processing_mode: 'DIRECT',
      dian_code: '1', // '1' Instrumento no definido. '99' NO existe en la tabla DIAN.
    },
    {
      name: 'cash_on_delivery',
      display_name: 'Pago Contra Entrega',
      description:
        'El cliente paga al recibir el pedido. Acepta efectivo o transferencia (Nequi/Bancolombia) al repartidor con comprobante en sitio. El administrador confirma el cobro manualmente una vez entregado.',
      type: 'cash_on_delivery',
      provider: 'internal',
      is_active: true,
      requires_config: false,
      supported_currencies: ['USD', 'MXN', 'EUR', 'COP'],
      min_amount: 0,
      processing_mode: 'ON_DELIVERY',
      dian_code: '10',
    },
  ];

  let methodsCreated = 0;
  let methodsSkipped = 0;
  let methodsUpdated = 0;

  // QUI-727 (FB-15) — `bank_transfer` cambió su `config_schema` a un shape
  // con `accounts[]` que apunta a `bank_accounts` (id) o a entradas legacy.
  // El loop principal es CREATE-ONLY (skip si la fila existe), por diseño
  // — cualquier otra columna NO debe sobrescribirse en re-runs porque
  // algún merchant podría haber editado `display_name`, `provider`,
  // `processing_fee_*`, etc.
  //
  // PERO `config_schema` es metadata que renderiza el form del UI, no
  // estado de negocio. Si la fila `bank_transfer` ya existe con el
  // shape viejo, la migramos al nuevo en este bloque dirigido y solo
  // aquí. Esto evita "normalizarlo" en el loop general (que pisaría
  // personalizaciones) y deja una pista para la próxima persona que
  // vea este patrón: la excepción es por una razón, no por descuido.
  const bankTransferMethod = systemMethods.find(
    (m) => m.name === 'bank_transfer',
  );
  if (bankTransferMethod) {
    const existingBankTransfer = await client.system_payment_methods.findUnique({
      where: { name: 'bank_transfer' },
      select: { id: true, config_schema: true },
    });
    if (existingBankTransfer) {
      // Solo pisar si la fila actual NO expone aún `accounts[]` en su
      // `config_schema.properties`. Si ya lo expone (otro equipo lo
      // materializó manualmente), respetarlo.
      const props =
        (existingBankTransfer.config_schema as any)?.properties ?? {};
      const hasAccounts = Object.prototype.hasOwnProperty.call(props, 'accounts');
      if (!hasAccounts) {
        await client.system_payment_methods.update({
          where: { id: existingBankTransfer.id },
          data: { config_schema: bankTransferMethod.config_schema },
        });
        methodsUpdated++;
        console.log(
          `   🔄 Updated bank_transfer.config_schema to new shape (accounts[] + legacy)`,
        );
      } else {
        methodsSkipped++;
      }
    } else {
      // Si no existe, se creará en el loop de abajo — nada que hacer acá.
    }
  }

  for (const method of systemMethods) {
    const existing = await client.system_payment_methods.findUnique({
      where: { name: method.name },
      select: { id: true },
    });

    if (existing) {
      methodsSkipped++;
      continue;
    }

    await client.system_payment_methods.create({
      data: method as any,
    });
    methodsCreated++;
  }

  return {
    methodsCreated,
    methodsSkipped,
    methodsUpdated,
  };
}
