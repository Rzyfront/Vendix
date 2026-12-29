import { WompiClient } from '../processors/wompi/wompi.client';
import { WompiEnvironment } from '../processors/wompi/wompi.types';
import { AddiClient } from '../processors/addi/addi.client';
import { AddiEnvironment } from '../processors/addi/addi.types';

/** `store_payment_methods.custom_config`, decrypted. */
export type GatewayConfig = Record<string, unknown>;

/** Key of `custom_config` with the last answer of the gateway to these keys. */
export const LAST_CHECK_KEY = 'last_check';
/**
 * Key of `custom_config` with the moment the gateway was disconnected. The keys
 * stay only to confirm payments already on their way, then they are deleted.
 */
export const DISCONNECTED_AT_KEY = 'disconnected_at';
/**
 * Key of `custom_config` with the keys of the accounts it had before. They never
 * charge: they only confirm the payments and refunds that were on their way.
 */
export const PREVIOUS_KEYS_KEY = 'previous_keys';

/** Secrets encrypted, as in `custom_config`. */
export type PreviousKeys = GatewayConfig & { replaced_at: string };

export function previousKeysOf(config: GatewayConfig | null | undefined): PreviousKeys[] {
  const saved = config?.[PREVIOUS_KEYS_KEY];
  return Array.isArray(saved) ? (saved as PreviousKeys[]) : [];
}

/** A payment being prepared while the keys changed was saved after the change, with the old ones. */
const CHANGE_MARGIN_MS = 5 * 60_000;

/** Until when a payment may have started with keys replaced at `replacedAt`. */
export function lastStartWith(replacedAt: Date): Date {
  return new Date(replacedAt.getTime() + CHANGE_MARGIN_MS);
}

export interface GatewayField {
  readonly key: string;
  readonly label: string;
  /** Never sent back to the screen; blank means «keep the saved one» of the same account. */
  readonly secret: boolean;
  readonly placeholder: string;
  readonly help: string;
}

export interface GatewayEnvironment {
  readonly value: string;
  readonly label: string;
  /** Real money moves only in `production`. */
  readonly kind: 'test' | 'production';
}

/** `unreachable` says nothing about the keys: the gateway could not be asked. */
export type GatewayCheck =
  | { result: 'accepted' }
  | { result: 'rejected' | 'unreachable'; message: string };

/**
 * QUI-1405 · Everything Conectores needs to know about one gateway. The screens
 * paint `fields` and `environments` as they come: adding a gateway is adding
 * its entry to `PAYMENT_GATEWAYS`, plus its processor.
 */
export interface PaymentGateway {
  /** `system_payment_methods.type` it charges with. */
  readonly type: string;
  readonly label: string;
  readonly description: string;
  readonly fields: readonly GatewayField[];
  /** Open field that tells one account from another. */
  readonly account_key: string;
  /** What `check` cannot verify, said next to a good result. */
  readonly unchecked_help: string | null;
  readonly environments: readonly GatewayEnvironment[];
  readonly default_environment: string;
  /** Address the store must register in the gateway, without the API host. */
  readonly webhook_path: string | null;
  readonly webhook_help: string | null;
  /** What is wrong with the keys at first sight, without asking the gateway. */
  keysProblem(config: GatewayConfig): string | null;
  /** Asks the gateway whether it takes the keys. Charges and creates nothing. */
  check(config: GatewayConfig): Promise<GatewayCheck>;
}

const CHECK_TIMEOUT_MS = 10_000;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Only a clear refusal is about the keys; the rest is not knowing. */
export function refusedByGateway(error: unknown): boolean {
  const status = Number((error as { statusCode?: number })?.statusCode);
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

async function askGateway(
  label: string,
  ask: () => Promise<unknown>,
  rejected: string,
): Promise<GatewayCheck> {
  try {
    await ask();
    return { result: 'accepted' };
  } catch (error) {
    return refusedByGateway(error)
      ? { result: 'rejected', message: rejected }
      : {
          result: 'unreachable',
          message: `No pudimos comunicarnos con ${label}. Intenta de nuevo en unos minutos.`,
        };
  }
}

const WOMPI: PaymentGateway = {
  type: 'wompi',
  account_key: 'public_key',
  unchecked_help:
    'Los secretos de eventos y de integridad no se pueden comprobar: confirma que sean de la misma cuenta.',
  label: 'Wompi',
  description: 'Nequi, PSE, tarjetas y Bancolombia.',
  fields: [
    {
      key: 'public_key',
      label: 'Llave pública',
      secret: false,
      placeholder: 'pub_prod_… o pub_test_…',
      help: 'En Wompi: Desarrolladores › Llaves del API.',
    },
    {
      key: 'private_key',
      label: 'Llave privada',
      secret: true,
      placeholder: 'prv_prod_… o prv_test_…',
      help: 'En Wompi: Desarrolladores › Llaves del API.',
    },
    {
      key: 'events_secret',
      label: 'Secreto de eventos',
      secret: true,
      placeholder: 'prod_events_… o test_events_…',
      help: 'En Wompi: Desarrolladores › Secretos para integración técnica.',
    },
    {
      key: 'integrity_secret',
      label: 'Secreto de integridad',
      secret: true,
      placeholder: 'prod_integrity_… o test_integrity_…',
      help: 'En Wompi: Desarrolladores › Secretos para integración técnica.',
    },
  ],
  environments: [
    { value: WompiEnvironment.SANDBOX, label: 'Pruebas', kind: 'test' },
    { value: WompiEnvironment.PRODUCTION, label: 'Producción', kind: 'production' },
  ],
  default_environment: WompiEnvironment.SANDBOX,
  webhook_path: '/store/webhooks/wompi',
  webhook_help: 'Pégala en Wompi: Configuraciones avanzadas › Seguimiento de transacciones.',

  keysProblem(config) {
    const production = config.environment === WompiEnvironment.PRODUCTION;
    const [own, other] = production ? ['prod', 'test'] : ['test', 'prod'];
    const place = production ? 'producción' : 'pruebas';
    if (!text(config.public_key).startsWith(`pub_${own}_`)) {
      return `La llave pública de ${place} empieza por pub_${own}_.`;
    }
    if (!text(config.private_key).startsWith(`prv_${own}_`)) {
      return `La llave privada de ${place} empieza por prv_${own}_.`;
    }
    // Old accounts have secrets without a prefix: only the wrong one is refused.
    if (text(config.events_secret).startsWith(`${other}_`)) {
      return `El secreto de eventos no es el de ${place}.`;
    }
    if (text(config.integrity_secret).startsWith(`${other}_`)) {
      return `El secreto de integridad no es el de ${place}.`;
    }
    return null;
  },

  async check(config) {
    const client = new WompiClient({
      public_key: text(config.public_key),
      private_key: text(config.private_key),
      events_secret: text(config.events_secret),
      integrity_secret: text(config.integrity_secret),
      environment: config.environment as WompiEnvironment,
    });
    const publicKey = await askGateway(
      this.label,
      () => client.getAcceptanceTokens(CHECK_TIMEOUT_MS),
      'Wompi no reconoce la llave pública.',
    );
    if (publicKey.result !== 'accepted') return publicKey;
    // An unknown reference answers an empty list when the key is good.
    return askGateway(
      this.label,
      () => client.getTransactionsByReference('vendix-connector-check', CHECK_TIMEOUT_MS),
      'Wompi rechazó la llave privada.',
    );
  },
};

const ADDI: PaymentGateway = {
  type: 'addi',
  account_key: 'client_id',
  unchecked_help:
    'El usuario y la contraseña de notificación no se pueden comprobar: confirma que sean los de tu portal de aliados. Sin ellos ningún pago se confirma.',
  label: 'Addi',
  description: 'El cliente paga a cuotas y tú recibes la venta completa. Solo en la tienda en línea y en los enlaces de pago.',
  fields: [
    {
      key: 'client_id',
      label: 'Client ID',
      secret: false,
      placeholder: 'Client ID de tu comercio',
      help: 'En el portal de aliados de Addi: Integraciones.',
    },
    {
      key: 'client_secret',
      label: 'Client Secret',
      secret: true,
      placeholder: 'Client Secret de tu comercio',
      help: 'En el portal de aliados de Addi: Integraciones.',
    },
    {
      key: 'ally_slug',
      label: 'Nombre del comercio en Addi (ally slug)',
      secret: false,
      placeholder: 'mi-tienda-ecommerce',
      help: 'Te lo entrega Addi junto con las llaves. Con él se consultan tu mínimo y tu máximo.',
    },
    {
      key: 'callback_user',
      label: 'Usuario de notificación',
      secret: false,
      placeholder: 'Usuario',
      help: 'En el portal de aliados: Integraciones › Credenciales de notificación.',
    },
    {
      key: 'callback_password',
      label: 'Contraseña de notificación',
      secret: true,
      placeholder: 'Contraseña',
      help: 'En el portal de aliados: Integraciones › Credenciales de notificación.',
    },
  ],
  environments: [
    { value: AddiEnvironment.SANDBOX, label: 'Pruebas', kind: 'test' },
    { value: AddiEnvironment.PRODUCTION, label: 'Producción', kind: 'production' },
  ],
  default_environment: AddiEnvironment.SANDBOX,
  // Each request tells Addi where to send its notice: there is nothing to register.
  webhook_path: null,
  webhook_help: null,

  keysProblem(config) {
    return /\s/.test(text(config.ally_slug).trim())
      ? 'El nombre del comercio en Addi (ally slug) no lleva espacios.'
      : null;
  },

  async check(config) {
    const client = new AddiClient({
      client_id: text(config.client_id),
      client_secret: text(config.client_secret),
      ally_slug: text(config.ally_slug),
      callback_user: text(config.callback_user),
      callback_password: text(config.callback_password),
      environment: config.environment as AddiEnvironment,
    });
    const keys = await askGateway(
      this.label,
      () => client.getToken(),
      'Addi no reconoce el Client ID o el Client Secret.',
    );
    if (keys.result !== 'accepted') return keys;
    let active = true;
    const ally = await askGateway(
      this.label,
      async () => {
        active = (await client.getAllyConfig(100_000)).isActiveAlly !== false;
      },
      'Addi no encuentra ese nombre de comercio (ally slug).',
    );
    if (ally.result !== 'accepted' || active) return ally;
    return { result: 'rejected', message: 'Addi tiene este comercio inactivo. Escríbele a soporte_aliados@addi.com.' };
  },
};

/** Gateways of Conectores › Pagos, in the order they are shown. */
export const PAYMENT_GATEWAYS: readonly PaymentGateway[] = [WOMPI, ADDI];

export function findPaymentGateway(type?: string | null): PaymentGateway | undefined {
  return PAYMENT_GATEWAYS.find((gateway) => gateway.type === type);
}

/**
 * Method types whose `custom_config` holds keys of an outside account. Nobody
 * who only charges receives it, not even masked.
 */
const TYPES_WITH_KEYS = new Set(['card', 'paypal', ...PAYMENT_GATEWAYS.map(({ type }) => type)]);

export function holdsGatewayKeys(type?: string | null): boolean {
  return TYPES_WITH_KEYS.has(type ?? '');
}

export type GatewayStatus = 'connected' | 'problem' | 'disconnected';

/** A masked value saved by mistake («****1234») is not a key. */
const isMissing = (value: unknown): boolean => !text(value).trim() || text(value).startsWith('****');

/** Fields that still have to be written. */
export function missingFields(gateway: PaymentGateway, config: GatewayConfig): GatewayField[] {
  return gateway.fields.filter(({ key }) => isMissing(config[key]));
}

export function environmentOf(gateway: PaymentGateway, config: GatewayConfig): GatewayEnvironment {
  const value = config.environment || gateway.default_environment;
  return (
    gateway.environments.find((environment) => environment.value === value) ??
    gateway.environments[0]
  );
}

/** How the connection of a store is, from its decrypted configuration alone. */
export function gatewayStatus(
  gateway: PaymentGateway,
  config: GatewayConfig | null | undefined,
): { status: GatewayStatus; problem: string | null } {
  if (!config || config[DISCONNECTED_AT_KEY]) return { status: 'disconnected', problem: null };
  const missing = missingFields(gateway, config);
  if (missing.length === gateway.fields.length) return { status: 'disconnected', problem: null };
  const lastCheck = config[LAST_CHECK_KEY] as { ok?: boolean; message?: string } | undefined;
  const problem = missing.length
    ? `Falta: ${missing.map(({ label }) => label.toLowerCase()).join(', ')}.`
    : (gateway.keysProblem({ ...config, environment: environmentOf(gateway, config).value }) ??
      (lastCheck?.ok === false ? (lastCheck.message ?? 'La última prueba falló.') : null));
  return { status: problem ? 'problem' : 'connected', problem };
}
