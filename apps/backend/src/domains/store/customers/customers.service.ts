import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomBytes } from 'crypto';
import {
  Prisma,
  address_type_enum,
  user_state_enum,
  persona_type_enum,
  order_state_enum,
} from '@prisma/client';

// Local alias mirroring `create-customer.dto.ts`'s own PascalCase alias for
// `persona_type_enum` — the DTO does not export it, so it is redeclared here.
type PersonaType = (typeof persona_type_enum)[keyof typeof persona_type_enum];
import { normalizeWhatsappUsername } from '../../../common/utils/whatsapp-username.util';
import {
  assertStoreWhatsappUsernameFree,
  saveStoreWhatsappUsername,
} from './store-whatsapp-username';
import { storeAddressWhere } from './store-address-where';
import { importRunEntitiesWhere } from '../imports/common/import-run-entities.filter';
import {
  orderBalanceDue,
  pendingBalanceOrderWhere,
} from '../orders/shared/pending-balance.util';
import { COMPLETED_REFUNDS_NET_SELECT } from '../orders/shared/refund-cancelled-lines.util';
import { customerVisibleName } from '../../../common/helpers/customer-display-name.helper';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { recordTriggerEvent } from '../workflows/engine/workflow-trigger.outbox';
import { CreateCustomerDto } from './dto/create-customer.dto';
import { ResolveCustomerDto } from './dto/resolve-customer.dto';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  changesFromPermissions,
  permissionsFromRow,
  recordConsentChanges,
  type ConsentPermissions,
  type ConsentSource,
} from './consent/customer-consent';
import { AuditResource } from '../../../common/audit/audit.service';
import { recordArchive } from '../../../common/audit/archive-audit.util';
import * as bcrypt from 'bcrypt';
import { toTitleCase } from '@common/utils/format.util';
import { emailEquals, normalizeEmail } from '@common/utils/email.util';
import { generateUniqueUsername } from '@common/utils/username.util';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  computeNitDv,
  normalizeNit,
  onlyDigits,
} from '../../../common/utils/nit.util';
import { DIAN_FINAL_CONSUMER_DOCUMENT_NUMBER } from '../invoicing/validators/customer-fiscal-identity.validator';
import { S3Service } from '@common/services/s3.service';
import { signUserAvatar } from '../../auth/helpers/sign-user-avatar.helper';
import {
  CUSTOMER_CONTACT_CHANGED,
  CustomerContactChangedEvent,
} from './customer-contact.events';

/**
 * Columnas de `users` que NUNCA pueden salir por la API de clientes.
 *
 * El módulo lee la tabla `users` completa —los clientes de una tienda SON
 * usuarios— y ninguna de estas consultas declaraba `select` ni `omit`, así que
 * `GET /store/customers` y `GET /store/customers/:id` devolvían la fila entera:
 * el hash bcrypt de la contraseña y el secreto TOTP viajaban al navegador de
 * cualquiera con permiso `customers:read`.
 *
 * Un hash bcrypt no es una contraseña, pero es material para atacarla sin
 * límite de intentos y sin dejar rastro en `failed_login_attempts`; el secreto
 * TOTP directamente permite generar el segundo factor. `locked_until` y
 * `failed_login_attempts` se van con ellos porque describen el estado del
 * candado de la cuenta, que es información de seguridad y no de facturación.
 *
 * Se aplica en el SERVICIO y no en el controlador a propósito: los mismos
 * métodos los consumen checkout, mesas y el buscador del POS, y una limpieza
 * puesta en la capa HTTP dejaría fuera a esos tres caminos.
 *
 * NO se aplica a las consultas internas de autenticación —que sí necesitan el
 * hash— porque ésas viven en `AuthService` sobre su propio cliente Prisma.
 */
const CUSTOMER_PRIVATE_COLUMNS = {
  password: true,
  two_factor_secret: true,
  failed_login_attempts: true,
  locked_until: true,
} as const;

/**
 * Estados de orden que NO cuentan como compra del cliente (QUI-808): una
 * orden cancelada, reembolsada o en borrador no es dinero que el cliente
 * gastó. Lo usan el resumen de la ficha (`findOne`: Pedidos, Gasto total,
 * Última compra) y el saldo abierto del agente (`getOpenBalanceForAgent`).
 */
export const NON_PURCHASE_ORDER_STATES: order_state_enum[] = [
  order_state_enum.cancelled,
  order_state_enum.refunded,
  order_state_enum.draft,
];

/** Lo que `orderBalanceDue` necesita, además del estado y el total. */
const ORDER_BALANCE_SELECT = {
  tip_amount: true,
  remaining_balance: true,
  payment_form: true,
  payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
  refunds: COMPLETED_REFUNDS_NET_SELECT,
} as const;

/**
 * Dirección FISCAL (type `billing`) expuesta junto a la ficha del cliente.
 *
 * Las lecturas de clientes siempre devolvieron `addresses` filtrado a
 * `shipping` (POS, checkout, despacho y Vexi leen `addresses[0]` como
 * dirección de envío) y la de facturación nunca salía. `billing_address` se
 * AGREGA sin tocar `addresses`: Nueva factura precarga con ella la dirección
 * fiscal completa (municipio DANE incluido).
 */
export interface CustomerBillingAddress {
  id: number;
  address_line1: string;
  address_line2: string | null;
  city: string;
  state_province: string | null;
  country_code: string;
  postal_code: string | null;
  municipality_code: string | null;
  phone_number: string | null;
  type: 'billing';
  is_primary: boolean;
}

/**
 * Dirección fiscal capturada en otro flujo (Nueva factura) para persistirla
 * como `billing` del cliente recién creado. Forma neutra: el llamador mapea
 * su propio DTO a ésta para que clientes no dependa de facturación.
 */
export interface InlineCustomerBillingAddressInput {
  address_line1: string;
  city?: string | null;
  state_province?: string | null;
  municipality_code?: string | null;
  country_code?: string | null;
  postal_code?: string | null;
}

/**
 * Include de `addresses` para las lecturas de clientes: shipping (contrato
 * histórico) + billing (para `billing_address`) en UNA sola consulta anidada.
 * Va por la relación `users.addresses` a propósito: una consulta top-level a
 * `addresses` queda store-scoped y perdería las direcciones con
 * `store_id = null`. El `orderBy` es el mismo de siempre para no alterar el
 * orden de `addresses`; el desempate de billing se hace en memoria.
 */
const customerAddressesInclude = (storeId: number | null | undefined) => ({
  where: {
    type: { in: [address_type_enum.shipping, address_type_enum.billing] },
    ...storeAddressWhere(storeId),
  },
  orderBy: { is_primary: 'desc' as const },
});

/**
 * Separa las direcciones leídas con `customerAddressesInclude`:
 * `addresses` queda IDÉNTICO al contrato previo (sólo shipping, mismo orden) y
 * `billing_address` es la billing primaria, si no la más reciente, o `null`.
 */
function withBillingAddress<T extends { addresses?: any[] | null }>(
  user: T,
): T & { billing_address: CustomerBillingAddress | null } {
  const all = Array.isArray(user.addresses) ? user.addresses : [];
  const shipping = all.filter((a) => a?.type === 'shipping');
  const billing = all
    .filter((a) => a?.type === 'billing')
    .sort(
      (a, b) =>
        Number(!!b.is_primary) - Number(!!a.is_primary) ||
        Number(b.id) - Number(a.id),
    )[0];
  return {
    ...user,
    addresses: shipping,
    billing_address: billing
      ? {
          id: billing.id,
          address_line1: billing.address_line1,
          address_line2: billing.address_line2 ?? null,
          city: billing.city,
          state_province: billing.state_province ?? null,
          country_code: billing.country_code,
          postal_code: billing.postal_code ?? null,
          municipality_code: billing.municipality_code ?? null,
          phone_number: billing.phone_number ?? null,
          type: 'billing',
          is_primary: !!billing.is_primary,
        }
      : null,
  };
}

/** Cliente de la organización a la que pertenece la tienda. */
const linkableCustomerWhere = (customerId: number, storeId: number) => ({
  id: customerId,
  organizations: { is: { stores: { some: { id: storeId } } } },
  user_roles: { some: { roles: { name: 'customer' } } },
});

const customerNotInOrganization = () =>
  new VendixHttpException(
    ErrorCodes.CUST_FIND_001,
    'Ese cliente no existe en esta organización.',
  );

/** Campos de la tarifa del cliente que el POS y el detalle de orden necesitan. */
const CUSTOMER_PRICE_TIER_SELECT = {
  id: true,
  name: true,
  kind: true,
  is_active: true,
  discount_percentage: true,
  adjustment_type: true,
  adjustment_value: true,
  amount_scope: true,
} as const;

/**
 * Membresía de ESTA tienda: de ahí sale la tarifa preferencial del cliente y
 * sus permisos de contacto (QUI-1217).
 */
const customerTierInclude = (storeId: number) => ({
  where: { store_id: storeId },
  select: {
    price_tier_id: true,
    whatsapp_consent: true,
    ai_ads_consent: true,
    whatsapp_username: true,
  },
});

/**
 * Aplana `store_users` (filtrado a la tienda) en `price_tier_id` y, cuando se
 * leyeron, los dos permisos del formulario (QUI-1217; `unknown` según la
 * decisión 7C), sin exponer las membresías de otras tiendas.
 */
function withPriceTierId<
  T extends {
    store_users?: {
      price_tier_id: number | null;
      whatsapp_consent?: string;
      ai_ads_consent?: string;
      whatsapp_username?: string | null;
    }[];
  },
>(
  user: T,
): Omit<T, 'store_users'> & {
  price_tier_id: number | null;
  contact_consent?: boolean;
  smart_ads_consent?: boolean;
  whatsapp_username?: string | null;
} {
  const { store_users, ...rest } = user;
  const link = store_users?.[0];
  return {
    ...rest,
    price_tier_id: link?.price_tier_id ?? null,
    // QUI-1257: usuario de WhatsApp del cliente en esta tienda.
    ...(link?.whatsapp_username !== undefined
      ? { whatsapp_username: link.whatsapp_username }
      : {}),
    ...(link?.whatsapp_consent !== undefined && link?.ai_ads_consent !== undefined
      ? permissionsFromRow({
          whatsapp_consent: link.whatsapp_consent,
          ai_ads_consent: link.ai_ads_consent,
        })
      : {}),
  };
}

@Injectable()
export class CustomersService {
  private readonly logger = new Logger(CustomersService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly eventEmitter: EventEmitter2,
    @Optional() private readonly operatingScope?: OperatingScopeService,
    @Optional() private readonly s3Service?: S3Service,
  ) {}

  /**
   * Alcance de la detección de duplicados (S8): si la organización opera por
   * TIENDA, un cliente "ya existe" solo cuando está enlazado a esta tienda;
   * si opera como ORGANIZACIÓN, cuando existe en cualquier tienda de ella.
   * Sin el servicio (tests antiguos) se conserva el comportamiento previo
   * (organización).
   */
  async resolveDuplicateStoreFilter(
    organizationId: number,
    storeId: number,
  ): Promise<number | null> {
    if (!this.operatingScope) return null;
    const scope = await this.operatingScope.getOperatingScope(organizationId);
    return scope === 'STORE' ? storeId : null;
  }

  /**
   * ¿El cliente pertenece al alcance operativo de esta tienda? (S8) Con scope
   * STORE debe estar enlazado a la tienda; con ORGANIZATION basta la org.
   */
  async isCustomerInDuplicateScope(
    organizationId: number,
    storeId: number,
    customerId: number,
  ): Promise<boolean> {
    const scopedStoreId = await this.resolveDuplicateStoreFilter(
      organizationId,
      storeId,
    );
    const found = await this.prisma.users.findFirst({
      where: {
        id: customerId,
        organization_id: organizationId,
        ...(scopedStoreId
          ? { store_users: { some: { store_id: scopedStoreId } } }
          : {}),
      },
      select: { id: true },
    });
    return !!found;
  }

  /**
   * Coincidencias de un cliente por identificación O correo. El documento se
   * busca solo en esta tienda (QUI-1265); el correo, dentro del alcance
   * operativo. Devuelve cada cliente una vez con los datos por los que
   * coincide, primero los que coinciden por documento y los de esta tienda.
   */
  async findCustomerMatchesInScope(
    organizationId: number,
    storeId: number,
    input: {
      document_type?: string | null;
      document_number?: string | null;
      email?: string | null;
    },
  ): Promise<
    {
      id: number;
      display_name: string;
      document_type: string | null;
      document_number: string | null;
      email: string | null;
      in_store: boolean;
      matched_by: ('document' | 'email')[];
    }[]
  > {
    const doc = this.normalizeDocument({
      type: input.document_type ?? null,
      number: input.document_number ?? null,
    });
    const email = this.resolveCustomerEmail(input.email ?? undefined);
    const or: any[] = [];
    if (doc.number) {
      or.push({
        document_number: { equals: doc.number, mode: 'insensitive' },
        ...(doc.type ? { document_type: doc.type } : {}),
        store_users: { some: { store_id: storeId } },
      });
    }
    if (email) or.push({ email: emailEquals(email) });
    if (!or.length) return [];

    const scopedStoreId = await this.resolveDuplicateStoreFilter(
      organizationId,
      storeId,
    );
    const rows = await this.prisma.users.findMany({
      where: {
        organization_id: organizationId,
        state: { not: user_state_enum.archived },
        user_roles: { some: { roles: { name: 'customer' } } },
        ...(scopedStoreId
          ? { store_users: { some: { store_id: scopedStoreId } } }
          : {}),
        OR: or,
      },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        legal_name: true,
        document_type: true,
        document_number: true,
        email: true,
        store_users: { where: { store_id: storeId }, select: { id: true } },
      },
      orderBy: { id: 'asc' },
      take: 10,
    });

    return (rows ?? [])
      .map((u) => {
        const matched_by: ('document' | 'email')[] = [];
        const in_store = (u.store_users ?? []).length > 0;
        if (
          in_store &&
          doc.number &&
          (u.document_number ?? '').toLowerCase() === doc.number.toLowerCase() &&
          (!doc.type || u.document_type === doc.type)
        ) {
          matched_by.push('document');
        }
        if (
          email &&
          (u.email ?? '').trim().toLowerCase() === email.trim().toLowerCase()
        ) {
          matched_by.push('email');
        }
        const name = customerVisibleName(u);
        return {
          id: u.id,
          display_name: name,
          document_type: (u.document_type as string | null) ?? null,
          document_number: u.document_number ?? null,
          email: u.email ?? null,
          in_store,
          matched_by,
        };
      })
      .sort(
        (a, b) =>
          Number(b.matched_by.includes('document')) -
            Number(a.matched_by.includes('document')) ||
          Number(b.in_store) - Number(a.in_store),
      );
  }

  private normalizeOptionalString(
    value?: string | null,
  ): string | null | undefined {
    if (value === undefined) return undefined;
    const normalized = value?.trim();
    return normalized ? normalized : null;
  }

  /**
   * Normalize a Colombian DIAN document pair for both storage and lookup.
   *
   * - Type is uppercased + trimmed (e.g. `cc` → `CC`).
   * - Number is uppercased, trimmed, and stripped of separators (`. - space`).
   *   The trailing verification digit on NITs (`123456789-0`) is preserved as
   *   a single concatenated value so equality lookups work on the stored
   *   value regardless of whether the input used a hyphen.
   */
  private normalizeDocument(input: {
    type?: string | null;
    number?: string | null;
  }): { type: string | null; number: string | null } {
    const type = input.type ? input.type.trim().toUpperCase() : null;
    const number = input.number
      ? input.number
          .trim()
          .toUpperCase()
          .replace(/[\s\-.]/g, '')
      : null;
    return { type, number };
  }

  /**
   * Separa el NIT de su dígito de verificación SIN fundirlos nunca.
   *
   * `normalizeDocument()` borra el guion junto con puntos y espacios, y en un
   * NIT ese guion no es ruido: es la frontera entre el número y su DV. Sobre
   * `900123456-8` deja `9001234568`, y a partir de ahí el número y el DV son
   * indistinguibles — se persiste un `document_number` de 10 dígitos con el DV
   * pegado y un `verification_digit` calculado sobre ese número inflado. En el
   * XML eso sale como `cbc:CompanyID` erróneo con un `@schemeID` que la DIAN
   * recomputa distinto, y el documento se rechaza habiendo gastado el
   * consecutivo.
   *
   * Por eso el número CRUDO (tal como lo escribió el comerciante) es la fuente:
   * si trae guion, la frontera es explícita y manda. Si no lo trae, el número
   * es el NIT íntegro y el DV es el del campo aparte. No se adivina: un NIT sin
   * guion que "parezca" traer el DV pegado se rechaza con un mensaje que lo
   * explica, en vez de recortarle un dígito por suposición.
   */
  private splitNitAndDv(
    rawNumber: string | null | undefined,
    normalizedNumber: string,
    providedDv: string | null | undefined,
  ): { number: string | null; dv: string | null; mismatch: boolean } {
    const raw = (rawNumber ?? '').trim();
    const dv = (providedDv ?? '').trim();
    const nitInput = raw.includes('-')
      ? raw
      : normalizedNumber + (dv ? `-${dv}` : '');
    const result = normalizeNit(nitInput);

    // El número traía el DV pegado Y además vino un DV aparte: si no son el
    // mismo dígito, el comerciante declaró dos verdades distintas.
    const inlineConflict =
      raw.includes('-') &&
      !!dv &&
      result.provided_dv !== null &&
      result.provided_dv !== dv;

    return {
      number: result.number || null,
      dv: result.dv || null,
      mismatch:
        inlineConflict || (result.provided_dv !== null && result.dv_mismatch),
    };
  }

  /** Mensaje de DV que dice cuál es el correcto y por qué pudo fallar. */
  private nitDvMismatchMessage(nit: string, provided: string | null): string {
    const expected = computeNitDv(nit);
    return (
      `El dígito de verificación '${provided ?? ''}' no corresponde al NIT ` +
      `'${nit}': el módulo 11 de la DIAN da '${expected}'. Si escribiste el ` +
      `NIT con el DV pegado, sepáralos: el número va sin DV y el DV en su ` +
      `propio campo.`
    );
  }

  /**
   * Coherencia persona/documento (identidad dual DIAN).
   *
   * `NIT` = persona jurídica; cualquier otro tipo de documento
   * (CC/CE/TI/RC/PA/PEP/PPT/DIE/NUIP) = persona natural. Las dos identidades
   * DIAN son mutuamente excluyentes (`cac:PartyLegalEntity/RegistrationName`
   * vs `cac:Person/FirstName+FamilyName`, ver `vendix-dian-issuer-identity`),
   * y `JuridicaNameRule` ya impide que `legal_name` y `first_name`/`last_name`
   * convivan — pero nunca cruza esa validación contra `document_type`. Sin
   * esta compuerta, un cliente puede quedar `person_type='JURIDICA'` con una
   * cédula (CC) — exactamente el incidente de producción que motivó esta
   * regla: un NIT facturado como persona natural, en reversa.
   *
   * Sólo rechaza cuando AMBOS campos están presentes y en conflicto: un
   * `document_type` ausente no es "un tipo de documento de persona natural",
   * así que no exige NIT incondicionalmente — eso sería una política más
   * amplia, fuera de este alcance. `CUST_VALIDATE_001` es el código de
   * validación de cliente más cercano ya declarado en `error-codes.ts` sin
   * uso previo (los códigos dedicados `CUSTOMER_LEGAL_NAME_REQUIRED` /
   * `CUSTOMER_INVALID_FISCAL_RESPONSIBILITY` son inalcanzables: sólo viven en
   * mensajes de validadores DTO cross-field, que el `ValidationPipe` global
   * colapsa a `SYS_VALIDATION_001` antes de que su código específico llegue
   * al cliente).
   */
  private assertPersonaDocumentCoherence(
    personType: string | null | undefined,
    documentType: string | null | undefined,
  ): void {
    if (personType !== 'JURIDICA') return;
    if (!documentType) return;
    if (documentType === 'NIT') return;
    throw new VendixHttpException(
      ErrorCodes.CUST_VALIDATE_001,
      `person_type 'JURIDICA' requiere document_type 'NIT'; '${documentType}' ` +
        'es un tipo de documento de persona natural y no puede combinarse con ' +
        'persona jurídica.',
      {
        field: 'person_type',
        person_type: personType,
        document_type: documentType,
      },
    );
  }

  /**
   * Resuelve el email que se persistirá en `users.email` al crear/actualizar
   * un cliente. El correo es OPCIONAL: si el cliente no proporcionó uno,
   * devuelve `null` (no se generan placeholders ni correos falsos). El comercio
   * puede crear clientes sin email; la identificación se hace por documento,
   * teléfono o nombre.
   */
  private resolveCustomerEmail(
    email: string | null | undefined,
  ): string | null {
    const trimmed = normalizeEmail(email ?? '');
    return trimmed ? trimmed : null;
  }

  /**
   * Genera un username único. Cuando hay email, deriva el base del local-part;
   * si no hay email, usa un seed alternativo (documento o nombre) y, en última
   * instancia, `cliente`. El contador garantiza unicidad real contra la tabla
   * `users` y el resultado cabe en `@db.VarChar(50)`.
   */
  private async generateUniqueUsername(seed: string | null): Promise<string> {
    const rawBase = seed ? seed.split('@')[0] : '';
    // Eliminar caracteres especiales; tope de 50 caracteres en username.util.
    return generateUniqueUsername(
      rawBase.replace(/[^a-zA-Z0-9]/g, ''),
      async (username) =>
        !!(await this.prisma.users.findUnique({ where: { username } })),
      'cliente',
    );
  }

  private generateTemporaryPassword(length = 10): string {
    const charset =
      'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*';
    let password = '';
    for (let i = 0; i < length; ++i) {
      const randomIndex = Math.floor(Math.random() * charset.length);
      password += charset[randomIndex];
    }
    return password;
  }

  private async generateUnreachablePassword(): Promise<string> {
    const random = randomBytes(32).toString('hex');
    return bcrypt.hash(random, 12);
  }

  /**
   * Build the `users.create` payload for a guest customer (rol `customer`,
   * unreachable password, `pending_verification`, STORE_ECOMMERCE settings).
   * Single source of truth shared by `resolveGuestCustomerForCheckout`
   * (guest ecommerce checkout) and `resolveTableGuestCustomer` (QR dine-in),
   * so the guest-user shape never diverges between the two entry points.
   * `email` is nullable — the diner may identify by name + phone/document only.
   */
  private buildGuestUserData(args: {
    username: string;
    email: string | null;
    hashedPassword: string;
    firstName: string;
    lastName: string;
    phone: string | null;
    documentType: string | null;
    documentNumber: string | null;
    organizationId: number;
    storeId: number;
    customerRoleId: number;
    /**
     * QUI-1227: razón social que el invitado da en «Agregar datos de
     * facturación». Solo con NIT ⇒ persona jurídica, y la factura sale a ese
     * nombre (`legal_name` manda en el adquirente). Con CC/CE/PP/TI se ignora:
     * es una persona natural.
     */
    legalName?: string | null;
    /** Tipo de persona elegido por el invitado; ausente ⇒ se deduce como antes. */
    personType?: 'NATURAL' | 'JURIDICA' | null;
  }) {
    const isNit = args.documentType?.trim().toUpperCase() === 'NIT';
    const legalName = isNit && args.personType !== 'NATURAL' ? args.legalName?.trim().slice(0, 255) || null : null;
    return {
      ...(legalName
        ? { legal_name: legalName, person_type: 'JURIDICA' as const }
        : args.personType === 'NATURAL'
          ? { person_type: 'NATURAL' as const }
          : {}),
      email: this.resolveCustomerEmail(args.email),
      password: args.hashedPassword,
      first_name: args.firstName,
      last_name: args.lastName,
      phone: this.normalizeOptionalString(args.phone),
      document_type: args.documentType as any,
      document_number: args.documentNumber,
      username: args.username,
      email_verified: false,
      state: 'pending_verification' as const,
      organizations: { connect: { id: args.organizationId } },
      user_roles: {
        create: {
          role_id: args.customerRoleId,
        },
      },
      store_users: {
        create: {
          store_id: args.storeId,
        },
      },
      user_settings: {
        create: {
          app_type: 'STORE_ECOMMERCE' as const,
          config: {
            panel_ui: {
              profile: true,
              history: true,
              dashboard: true,
              favorites: true,
              orders: true,
              settings: true,
            },
          },
        },
      },
    };
  }

  async resolveGuestCustomerForCheckout(
    storeId: number,
    guest: {
      first_name?: string | null;
      last_name?: string | null;
      email?: string | null;
      phone?: string | null;
      document_type?: string | null;
      document_number?: string | null;
      legal_name?: string | null;
      person_type?: 'NATURAL' | 'JURIDICA' | null;
    } | null,
    /**
     * `match_by_phone: false` (bookings, D1): the phone is stored on a new
     * customer but never used to find an existing account. An existing
     * account is never rewritten either way.
     */
    options: { match_by_phone?: boolean } = {},
  ): Promise<{
    customer_id: number;
    was_created: boolean;
    was_updated: boolean;
  } | null> {
    if (!guest) return null;

    const normalizedEmail = this.resolveCustomerEmail(guest.email);
    const normalizedPhone = guest.phone?.replace(/\s+/g, '').trim() || null;
    const lookupPhone = options.match_by_phone === false ? null : normalizedPhone;
    const normalizedDoc = this.normalizeDocument({
      type: guest.document_type ?? null,
      number: guest.document_number ?? null,
    });

    if (!normalizedEmail && !lookupPhone) return null;

    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { id: true, organization_id: true },
    });

    if (!store) {
      throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    }

    let existing: { id: number } | null = null;

    if (normalizedEmail) {
      existing = await this.prisma.users.findFirst({
        where: {
          email: emailEquals(normalizedEmail),
          store_users: { some: { store_id: storeId } },
          user_roles: { some: { roles: { name: 'customer' } } },
          // Treat archived customers as "no longer exists" so a guest with
          // the same email/phone can be created fresh instead of attaching
          // to an archived row.
          state: { not: user_state_enum.archived },
        },
        select: { id: true },
      });
    }

    if (!existing && lookupPhone) {
      existing = await this.prisma.users.findFirst({
        where: {
          phone: lookupPhone,
          store_users: { some: { store_id: storeId } },
          user_roles: { some: { roles: { name: 'customer' } } },
          state: { not: user_state_enum.archived },
        },
        select: { id: true },
      });
    }

    if (!existing) {
      if (!normalizedEmail) return null;

      const customerRole = await this.prisma.roles.findFirst({
        where: {
          name: 'customer',
          organization_id: null,
          is_system_role: true,
        },
      });

      if (!customerRole) {
        throw new VendixHttpException(ErrorCodes.CUST_CREATE_001);
      }

      const hashedPassword = await this.generateUnreachablePassword();
      const formattedFirstName =
        toTitleCase(guest.first_name ?? '') || 'Cliente';
      // QUI-1543: la compra pide un solo nombre; sin apellido queda vacío.
      const formattedLastName = toTitleCase(guest.last_name ?? '');

      const buildUserData = (username: string) =>
        this.buildGuestUserData({
          username,
          email: normalizedEmail,
          hashedPassword,
          firstName: formattedFirstName,
          lastName: formattedLastName,
          phone: normalizedPhone,
          documentType: normalizedDoc.type,
          documentNumber: normalizedDoc.number,
          organizationId: store.organization_id,
          storeId: store.id,
          customerRoleId: customerRole.id,
          legalName: guest.legal_name ?? null,
          personType: guest.person_type ?? null,
        });

      let user: {
        id: number;
        first_name: string;
        last_name: string | null;
        email: string | null;
      };
      try {
        const username = await this.generateUniqueUsername(normalizedEmail);
        user = await this.createWithTrigger(store.id, normalizedEmail, (tx) =>
          tx.users.create({
            data: buildUserData(username),
            select: {
              id: true,
              first_name: true,
              last_name: true,
              email: true,
            },
          }),
        );
      } catch (error: any) {
        const isUsernameConflict =
          error?.code === 'P2002' &&
          Array.isArray(error?.meta?.target) &&
          error.meta.target.includes('username');

        if (!isUsernameConflict) throw error;

        const retryUsername =
          await this.generateUniqueUsername(normalizedEmail);
        user = await this.createWithTrigger(store.id, normalizedEmail, (tx) =>
          tx.users.create({
            data: buildUserData(retryUsername),
            select: {
              id: true,
              first_name: true,
              last_name: true,
              email: true,
            },
          }),
        );
      }

      this.eventEmitter.emit('customer.created', {
        store_id: store.id,
        customer_id: user.id,
        first_name: user.first_name,
        last_name: user.last_name,
        email: user.email,
      });

      return {
        customer_id: user.id,
        was_created: true,
        was_updated: false,
      };
    }

    // An anonymous caller only proves it knows an email (or phone): it never
    // rewrites the profile of the customer it matched (name, document, phone).
    // What it typed is kept on the order/booking as its contact instead.
    try {
      await this.linkCustomerToStore(existing.id, storeId);
    } catch {
      // El enlace ya existe o se creó en paralelo; ignorar para mantener idempotencia.
    }

    return {
      customer_id: existing.id,
      was_created: false,
      was_updated: false,
    };
  }

  /**
   * QUI-723 — POS finalize-sale "resolver cliente" flow.
   *
   * Find an existing customer of this store by email (priority) or by exact
   * (document_type, document_number), and create one only if neither matches.
   *
   * Distinct from `resolveGuestCustomerForCheckout`:
   *   1. Match priority is email-first, then document — NOT email/phone.
   *      Email wins because it's globally unique per org; document is the
   *      fallback when the cashier doesn't capture an email.
   *   2. QUI-1265 — the match is STORE-scoped: a document or name of a sister
   *      store is another customer. Only the email, unique per organization,
   *      also looks in the sister stores: that customer is added to this store
   *      (never duplicated) and keeps the data it already had.
   *   3. When the customer exists, updates are CONSERVATIVE: only null/empty
   *      fields on the existing row get filled. We never overwrite data the
   *      cashier previously confirmed ("si el cliente ya existe simplemente
   *      no hay que cambiarle nada" — dev lead spec).
   *   4. When no match is found, we delegate to `create()` so we inherit the
   *      username-uniqueness retry loop, NIT/DV split, password hashing, and
   *      the `customer.created` event.
   *
   * Returns the customer plus audit flags so the frontend can surface a
   * "cliente actualizado / creado" toast.
   */
  async findOrCreateByEmailOrDocument(
    storeId: number,
    dto: ResolveCustomerDto,
  ): Promise<{
    customer: any;
    was_created: boolean;
    was_updated: boolean;
    matched_by: 'email' | 'document' | 'name' | null;
    document_conflict: boolean;
  }> {
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { id: true, organization_id: true },
    });

    if (!store) {
      throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    }

    const effectiveEmail = this.resolveCustomerEmail(dto.email);
    const normalizedDoc = this.normalizeDocument({
      type: dto.document_type ?? null,
      number: dto.document_number ?? null,
    });

    // QUI-1051 — never create a blank customer. The resolve flow needs at
    // least one identifier to look up or to name the new row: an email, a
    // document number, or a non-blank name (first/last or legal name).
    // Without one, the lookup has nothing to match and `create()` would
    // persist a nameless row (seen as a "-" in the customers list). The POS
    // form already blocks this (`canResolve`); this guards direct API calls.
    const hasName = !!(
      dto.first_name?.trim() ||
      dto.last_name?.trim() ||
      dto.legal_name?.trim()
    );
    if (!effectiveEmail && !normalizedDoc.number && !hasName) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        dto.name_only === true
          ? 'El nombre del cliente es obligatorio'
          : 'Ingresa un email, un documento o un nombre para continuar',
        { field: dto.name_only === true ? 'first_name' : 'identifier' },
      );
    }

    // Match 1 — email first (case-insensitive, this store, archived excluded).
    let existing: any = null;
    let matched_by: 'email' | 'document' | 'name' | null = null;
    let fromOtherStore = false;

    const findByEmail = async (email: string, onlyStoreId?: number) => {
      const found = await this.prisma.users.findFirst({
        where: {
          email: emailEquals(email),
          organization_id: store.organization_id,
          user_roles: { some: { roles: { name: 'customer' } } },
          state: { not: user_state_enum.archived },
          ...(onlyStoreId
            ? { store_users: { some: { store_id: onlyStoreId } } }
            : {}),
        },
        omit: CUSTOMER_PRIVATE_COLUMNS,
        include: { addresses: customerAddressesInclude(storeId) },
      });
      return found ? withBillingAddress(found) : null;
    };

    if (effectiveEmail) {
      existing = await findByEmail(effectiveEmail, storeId);
      if (existing) matched_by = 'email';
    }

    // Match 2 — exact (document_type, document_number) only if no email match.
    // The type must match exactly: CC 123 ≠ NIT 123 even when the number
    // string is identical (DIAN fiscal identity).
    if (!existing && normalizedDoc.number && normalizedDoc.type) {
      existing = await this.findByDocumentInOrganization(
        store.organization_id,
        normalizedDoc.number,
        normalizedDoc.type,
        storeId,
      );
      if (existing) matched_by = 'document';
    }

    // Match 3 — the email belongs to a customer of a sister store: add that
    // customer to this store, unless its document is already taken here.
    if (!existing && effectiveEmail) {
      existing = await findByEmail(effectiveEmail);
      if (existing) {
        matched_by = 'email';
        fromOtherStore = true;
        const conflict = await this.linkDocumentConflict(storeId, {
          ...existing,
          organization_id: store.organization_id,
        });
        if (conflict) throw conflict;
      }
    }

    // Match 4 (QUI-734, B.4) — name-only quick-sale. Only when the cashier
    // asks for it (`name_only`) and no email/document matched. Priority is
    // email → document → name. >1 same-name matches is ambiguous → ERR-03 (409).
    if (
      !existing &&
      dto.name_only === true &&
      (dto.first_name?.trim() || dto.last_name?.trim())
    ) {
      const nameIdRows = await this.findNameOnlyMatchIds(
        store.organization_id,
        storeId,
        dto.first_name?.trim() || null,
        dto.last_name?.trim() || null,
      );
      const nameMatches = nameIdRows.length
        ? await this.prisma.users.findMany({
            where: { id: { in: nameIdRows.map((row) => row.id) } },
            omit: CUSTOMER_PRIVATE_COLUMNS,
          })
        : [];
      if (nameMatches.length === 1) {
        existing = nameMatches[0];
        matched_by = 'name';
      } else if (nameMatches.length > 1) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          'Existen varios clientes con ese nombre; usa el email o el documento para identificarlo',
          { kind: 'name' },
        );
      }
      // 0 matches → fall through to create() with first/last name only.
    }

    if (existing) {
      // Overwrite update — see `buildUpdatePayload`. Per dev lead's
      // clarified spec: matching unique identifier → edit OTHER fields
      // (first_name, last_name, phone). Email and document pair are
      // excluded because they're the IDs that drove the match.
      const updateData = this.buildUpdatePayload(
        {
          first_name: existing.first_name,
          last_name: existing.last_name,
          phone: existing.phone,
          person_type: existing.person_type,
          legal_name: existing.legal_name,
          verification_digit: existing.verification_digit,
          tax_regime: existing.tax_regime,
          fiscal_responsibilities: existing.fiscal_responsibilities,
        },
        dto,
      );
      // QUI-1265 — the ficha is shared with the store the customer comes from:
      // only its blanks are filled, what that store saved stays.
      if (fromOtherStore) {
        for (const field of ['first_name', 'last_name', 'phone'] as const) {
          if (existing[field]?.trim()) delete updateData[field];
        }
      }

      // PAVS3 (2026-09-10): el documento SÍ se rellena cuando NO fue el que
      // dirigió el match. Match por email/nombre + documento vacío + cajero
      // trae documento ⇒ backfill (un null no es identidad que proteger).
      // Con documento ya guardado y distinto al traído NO se sobreescribe
      // (podría ser otra persona con el mismo email): se reporta
      // `document_conflict` para que el POS avise. Match por documento ⇒
      // nunca se toca (dirigió el match, ver `buildUpdatePayload`).
      let document_conflict = false;
      if (matched_by === 'email' || matched_by === 'name') {
        const existingDoc = this.normalizeDocument({
          type: existing.document_type ?? null,
          number: existing.document_number ?? null,
        });
        if (!existingDoc.number && normalizedDoc.number && normalizedDoc.type) {
          // Nunca se rellena con el documento de otro cliente de sus tiendas.
          const owner = await this.findByDocumentInOrganization(
            store.organization_id,
            normalizedDoc.number,
            normalizedDoc.type,
            storeId,
            existing.id,
          );
          if (owner && owner.id !== existing.id) {
            document_conflict = true;
          } else {
            updateData.document_type = normalizedDoc.type;
            updateData.document_number = normalizedDoc.number;
          }
        } else if (
          existingDoc.number &&
          normalizedDoc.number &&
          (existingDoc.number !== normalizedDoc.number ||
            (existingDoc.type ?? '') !== (normalizedDoc.type ?? ''))
        ) {
          document_conflict = true;
        }
      }

      // Task 2 safety net: `buildUpdatePayload`'s fill-if-blank completion
      // could otherwise recreate exactly the incoherence `create()`/`update()`
      // block via `assertPersonaDocumentCoherence` — completing
      // `person_type='JURIDICA'` from the incoming payload onto an EXISTING
      // customer whose stored (or just-backfilled) document type is a
      // natural-person type. A live POS checkout must not fail over a
      // pre-existing data-quality gap on an existing customer, so this is a
      // SILENT skip (drop the field, keep the sale moving) — same
      // non-blocking posture as `document_conflict` above, never a 400.
      // Same reasoning for `verification_digit`: it only means something
      // against a NIT.
      const effectiveDocumentTypeForCompletion =
        (updateData.document_type as string | undefined) ??
        existing.document_type ??
        null;
      if (
        updateData.person_type === 'JURIDICA' &&
        effectiveDocumentTypeForCompletion &&
        effectiveDocumentTypeForCompletion !== 'NIT'
      ) {
        delete updateData.person_type;
      }
      if (
        updateData.verification_digit !== undefined &&
        effectiveDocumentTypeForCompletion !== 'NIT'
      ) {
        delete updateData.verification_digit;
      }

      let was_updated = false;
      if (Object.keys(updateData).length > 0) {
        // Race-condition note: two cashiers typing the same email
        // simultaneously could both pass the email lookup, but only one
        // wins the `users.update` (Prisma serializes the writes). The
        // loser hits `email` unique-constraint → the global ValidationPipe
        // surfaces 400, which the frontend already handles. We don't
        // need an explicit transaction here for that race — Prisma's
        // unique index is the safety net.
        //
        // We DO wrap the update + store-link in a transaction so the
        // customer row and its store link stay consistent: either both
        // land or neither does. `store_users.upsert` is idempotent on
        // the (user_id, store_id) composite key — a re-link throws on
        // the unique constraint only when the link was inserted by a
        // concurrent resolve, in which case the cashier already has the
        // customer in their cart. We log + swallow that race rather than
        // fail the resolve.
        try {
          await this.prisma.$transaction([
            this.prisma.users.update({
              where: { id: existing.id },
              data: updateData,
            }),
            this.prisma.store_users.upsert({
              where: {
                store_id_user_id: {
                  user_id: existing.id,
                  store_id: storeId,
                },
              },
              create: { user_id: existing.id, store_id: storeId },
              update: {},
            }),
          ]);
          was_updated = true;
          if (fromOtherStore) this.announceContactChange(storeId, existing.id);
        } catch (linkErr) {
          this.logger.warn(
            `findOrCreateByEmailOrDocument: update+link failed for customer ${existing.id} store ${storeId}`,
            linkErr instanceof Error ? linkErr.stack : String(linkErr),
          );
          // Sin enlace, el cliente de la otra tienda no quedaría disponible.
          if (fromOtherStore) throw linkErr;
        }

        if (was_updated) {
          this.eventEmitter.emit('customer.updated', {
            store_id: store.id,
            customer_id: existing.id,
            email: existing.email,
            first_name: existing.first_name,
            // The fields the update just wrote — what the email should
            // highlight as "ahora sabemos esto de vos".
            updated_fields: Object.keys(updateData),
          });
        }
      } else {
        // No fields to overwrite — still link to the store (idempotent)
        // so a customer that exists in the org but isn't yet linked to
        // THIS store can be used for the sale.
        try {
          await this.prisma.store_users.upsert({
            where: {
              store_id_user_id: {
                user_id: existing.id,
                store_id: storeId,
              },
            },
            create: { user_id: existing.id, store_id: storeId },
            update: {},
          });
          this.announceContactChange(storeId, existing.id);
        } catch (linkErr) {
          this.logger.warn(
            `findOrCreateByEmailOrDocument: store link failed for customer ${existing.id} store ${storeId}`,
            linkErr instanceof Error ? linkErr.stack : String(linkErr),
          );
          // Sin enlace, el cliente de la otra tienda no quedaría disponible.
          if (fromOtherStore) throw linkErr;
        }
      }

      // Merge update data into the returned customer so the response reflects
      // the POST-resolve state. Without this, the frontend would see a stale
      // `customer` when `was_updated: true` (the `existing` snapshot was
      // captured before the update ran).
      const resolved = was_updated
        ? ({ ...existing, ...updateData } as any)
        : existing;

      return {
        customer: resolved,
        was_created: false,
        was_updated,
        matched_by,
        document_conflict,
      };
    }

    // No match — delegate to `create()` so we inherit all its guards
    // (username uniqueness, NIT/DV split, password hashing, customer.created event).
    // QUI-1217: a customer created here comes from the POS unless told otherwise.
    const created = await this.create(storeId, {
      ...dto,
      consent_source: dto.consent_source ?? 'pos',
    });

    return {
      customer: created,
      was_created: true,
      was_updated: false,
      matched_by: null,
      document_conflict: false,
    };
  }

  /**
   * QUI-1052 — IDs de los clientes cuyo nombre coincide, ignorando tildes.
   *
   * Antes se resolvía con `equals` + `mode: 'insensitive'` en Prisma, que
   * pliega mayúsculas pero NO tildes: "Ana Lucia Gomez" creaba un duplicado
   * de "Ana Lucía Gómez" en la caja (único llamador de /customers/resolve;
   * el checkout de la tienda no busca por nombre).
   *
   * La comparación usa `public.immutable_unaccent`, que ya existe en
   * producción desde la migración `20260917113922_pos_search_extensions` y es
   * el mismo criterio del buscador del POS: pliega tildes y PRESERVA ñ/Ñ
   * (decisión F-079), así que "Peña" y "Pena" siguen siendo distintos,
   * igual que en el buscador. Sin migración nueva.
   *
   * Sigue siendo igualdad exacta, no subcadena (QUI-734): "Ana" no matchea
   * "Anabella". Se filtra por organización y tienda (QUI-1265) y se excluyen
   * archivados; el rol `customer` se exige con EXISTS porque un JOIN podía
   * duplicar filas y romper el LIMIT 2.
   */
  private async findNameOnlyMatchIds(
    organizationId: number,
    storeId: number,
    firstName: string | null,
    lastName: string | null,
  ): Promise<Array<{ id: number }>> {
    const predicates: Prisma.Sql[] = [];
    if (firstName) {
      predicates.push(Prisma.sql`AND lower(public.immutable_unaccent(btrim(u.first_name))) =
            lower(public.immutable_unaccent(btrim(${firstName})))`);
    }
    if (lastName) {
      predicates.push(Prisma.sql`AND lower(public.immutable_unaccent(btrim(u.last_name))) =
            lower(public.immutable_unaccent(btrim(${lastName})))`);
    }

    return this.prisma.$queryRaw<Array<{ id: number }>>(Prisma.sql`
      SELECT u.id
      FROM users u
      WHERE u.organization_id = ${organizationId}
        AND u.state <> 'archived'
        AND EXISTS (
          SELECT 1 FROM store_users su
          WHERE su.user_id = u.id AND su.store_id = ${storeId}
        )
        AND EXISTS (
          SELECT 1
          FROM user_roles ur
          JOIN roles r ON r.id = ur.role_id
          WHERE ur.user_id = u.id AND r.name = 'customer'
        )
        ${Prisma.join(predicates, ' ')}
      ORDER BY u.id ASC
      LIMIT 2
    `);
  }

  /**
   * QUI-723 — Build the update payload for `findOrCreateByEmailOrDocument`.
   *
   * Overwrite semantics, scoped to the NON-ID fields. Per the dev lead's
   * clarified spec: "cédula y correo son como un identificador único; si
   * encuentras un cliente con esos dos, sobreescribes los demás campos".
   * Translation: email + (document_type, document_number) ARE the unique
   * identifiers — they're how the lookup matched the row. The "other
   * fields" (first_name, last_name, phone) get overwritten with whatever
   * the cashier typed.
   *
   * Email and the document pair are intentionally NOT written back:
   *   - email: the lookup matched by email (case-insensitive), so the
   *     strings already coincide. Re-writing would also force a useless
   *     unique-constraint check.
   *   - document_type / document_number: these are the OTHER identifier
   *     the lookup might have matched against. Changing them post-match
   *     would create a second unique-key collision (the cashier might
   *     have typed a slightly different number than what's stored, and
   *     that diff is the "second customer" — not a typo to silently fix).
   *
   * DIFF semantics: each incoming value is compared (post-transform for
   * first_name/last_name) against the stored value. If the post-normalize
   * result is identical, the field is OMITTED from the payload. This is
   * critical: `customer.updated` is emitted when the resulting payload is
   * non-empty, which triggers the email listener. Without the diff, a
   * cashier retyping the same data in a future sale would fire a
   * "Actualizamos tus datos" email to a customer whose data didn't
   * actually change.
   */
  private buildUpdatePayload(
    existing: {
      first_name: string | null;
      last_name: string | null;
      phone: string | null;
      person_type?: string | null;
      legal_name?: string | null;
      verification_digit?: string | null;
      tax_regime?: string | null;
      fiscal_responsibilities?: string[] | null;
    },
    incoming: CreateCustomerDto,
  ): Record<string, unknown> {
    const data: Record<string, unknown> = {};

    const maybeWrite = (
      incomingValue: string | null | undefined,
      field: 'first_name' | 'last_name' | 'phone',
      transform: ((s: string) => string) | undefined,
      currentValue: string | null,
    ) => {
      if (!incomingValue) return;
      const trimmed = incomingValue.trim();
      if (!trimmed) return;
      const candidate = transform ? transform(trimmed) : trimmed;
      // Skip writes that wouldn't change the stored value. Treat null as
      // empty so a previously-unset field gets written on first submit
      // (candidate !== '') but a previously-set same value does not
      // (candidate === currentValue).
      if (candidate === (currentValue ?? '')) return;
      data[field] = candidate;
    };

    maybeWrite(
      incoming.first_name,
      'first_name',
      toTitleCase,
      existing.first_name,
    );
    maybeWrite(
      incoming.last_name,
      'last_name',
      toTitleCase,
      existing.last_name,
    );
    maybeWrite(incoming.phone, 'phone', undefined, existing.phone);

    // Task 2 (QUI-728 follow-up) — ficha completion, FILL-IF-BLANK semantics.
    //
    // Distinct on purpose from `maybeWrite` above: those three fields use
    // overwrite-with-diff (whatever the cashier just typed wins). The fiscal
    // ficha fields below must NEVER overwrite an existing, different value —
    // a POS quick-resolve is not the place to silently correct a customer's
    // fiscal identity. They only fill a field the stored row still has
    // blank/null, so a customer resolved by email/document/name at checkout
    // walks away with a more complete ficha instead of one perpetually stuck
    // at whatever the very first sale happened to capture.
    const maybeComplete = <T>(
      incomingValue: T | null | undefined,
      field:
        | 'person_type'
        | 'legal_name'
        | 'verification_digit'
        | 'tax_regime'
        | 'fiscal_responsibilities',
      currentValue: T | null | undefined,
      isBlank: (value: T | null | undefined) => boolean,
    ) => {
      if (incomingValue === undefined || incomingValue === null) return;
      if (!isBlank(currentValue)) return; // already has a value: never overwritten here
      if (isBlank(incomingValue)) return; // nothing useful to fill with
      data[field] = incomingValue;
    };

    const isBlankString = (value: string | null | undefined) =>
      !value || !value.trim();
    const isBlankArray = (value: string[] | null | undefined) =>
      !value || value.length === 0;

    maybeComplete(
      incoming.person_type,
      'person_type',
      existing.person_type,
      isBlankString,
    );
    maybeComplete(
      incoming.legal_name,
      'legal_name',
      existing.legal_name,
      isBlankString,
    );
    maybeComplete(
      incoming.verification_digit,
      'verification_digit',
      existing.verification_digit,
      isBlankString,
    );
    maybeComplete(
      incoming.tax_regime,
      'tax_regime',
      existing.tax_regime,
      isBlankString,
    );
    maybeComplete(
      incoming.fiscal_responsibilities,
      'fiscal_responsibilities',
      existing.fiscal_responsibilities,
      isBlankArray,
    );

    return data;
  }

  /**
   * Resolve (or create) a guest `users` row (rol `customer`) for a diner who
   * identifies at a restaurant table (QR dine-in "cliente presentado").
   *
   * Unlike `resolveGuestCustomerForCheckout`, the email is OPTIONAL: a diner
   * is identified by name plus phone/document. Dedupe order:
   *   1. by email (case-insensitive), when provided;
   *   2. else by phone, when provided;
   *   3. otherwise a fresh guest is created (identified by name only).
   *
   * The created row mirrors the guest-checkout shape via `buildGuestUserData`
   * (unreachable password, `state: 'pending_verification'`,
   * `email_verified: false`, org connect, rol customer, store link,
   * STORE_ECOMMERCE settings). Tenant-safe: uses the same `StorePrismaService`
   * as `resolveGuestCustomerForCheckout`.
   */
  async resolveTableGuestCustomer(
    store_id: number,
    data: {
      first_name: string;
      last_name?: string;
      phone?: string;
      email?: string;
      document_type?: string;
      document_number?: string;
    },
  ): Promise<{ customer_id: number; name: string; was_created: boolean }> {
    const normalizedEmail = this.resolveCustomerEmail(data.email);
    const normalizedPhone = data.phone?.replace(/\s+/g, '').trim() || null;
    const normalizedDoc = this.normalizeDocument({
      type: data.document_type ?? null,
      number: data.document_number ?? null,
    });

    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { id: true, organization_id: true },
    });

    if (!store) {
      throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    }

    // Dedupe against store-scoped customer rows: email first (when present),
    // else phone. A diner without email or phone always creates a fresh row.
    let existing: {
      id: number;
      first_name: string;
      last_name: string | null;
    } | null = null;

    if (normalizedEmail) {
      existing = await this.prisma.users.findFirst({
        where: {
          email: emailEquals(normalizedEmail),
          store_users: { some: { store_id } },
          user_roles: { some: { roles: { name: 'customer' } } },
          // Skip archived rows so a new guest is created instead of attaching
          // to an archived customer with the same email/phone.
          state: { not: user_state_enum.archived },
        },
        select: { id: true, first_name: true, last_name: true },
      });
    }

    if (!existing && normalizedPhone) {
      existing = await this.prisma.users.findFirst({
        where: {
          phone: normalizedPhone,
          store_users: { some: { store_id } },
          user_roles: { some: { roles: { name: 'customer' } } },
          state: { not: user_state_enum.archived },
        },
        select: { id: true, first_name: true, last_name: true },
      });
    }

    if (existing) {
      return {
        customer_id: existing.id,
        name: [existing.first_name, existing.last_name]
          .filter(Boolean)
          .join(' ')
          .trim(),
        was_created: false,
      };
    }

    const customerRole = await this.prisma.roles.findFirst({
      where: { name: 'customer', organization_id: null, is_system_role: true },
    });

    if (!customerRole) {
      throw new VendixHttpException(ErrorCodes.CUST_CREATE_001);
    }

    const hashedPassword = await this.generateUnreachablePassword();
    const formattedFirstName = toTitleCase(data.first_name ?? '') || 'Cliente';
    const formattedLastName = toTitleCase(data.last_name ?? '') || 'Invitado';

    // Username seed: email → phone → document → first name. The while-counter
    // in `generateUniqueUsername` guarantees real uniqueness against `users`.
    const usernameSeed =
      normalizedEmail ??
      normalizedPhone ??
      normalizedDoc.number ??
      formattedFirstName;

    const buildUserData = (username: string) =>
      this.buildGuestUserData({
        username,
        email: normalizedEmail,
        hashedPassword,
        firstName: formattedFirstName,
        lastName: formattedLastName,
        phone: normalizedPhone,
        documentType: normalizedDoc.type,
        documentNumber: normalizedDoc.number,
        organizationId: store.organization_id,
        storeId: store.id,
        customerRoleId: customerRole.id,
      });

    let user: { id: number; first_name: string; last_name: string | null };
    try {
      const username = await this.generateUniqueUsername(usernameSeed);
      user = await this.createWithTrigger(store.id, normalizedEmail, (tx) =>
        tx.users.create({
          data: buildUserData(username),
          select: { id: true, first_name: true, last_name: true },
        }),
      );
    } catch (error: any) {
      const isUsernameConflict =
        error?.code === 'P2002' &&
        Array.isArray(error?.meta?.target) &&
        error.meta.target.includes('username');

      if (!isUsernameConflict) throw error;

      const retryUsername = await this.generateUniqueUsername(usernameSeed);
      user = await this.createWithTrigger(store.id, normalizedEmail, (tx) =>
        tx.users.create({
          data: buildUserData(retryUsername),
          select: { id: true, first_name: true, last_name: true },
        }),
      );
    }

    this.eventEmitter.emit('customer.created', {
      store_id: store.id,
      customer_id: user.id,
      first_name: user.first_name,
      last_name: user.last_name,
      email: normalizedEmail,
    });

    return {
      customer_id: user.id,
      name: [user.first_name, user.last_name].filter(Boolean).join(' ').trim(),
      was_created: true,
    };
  }

  /**
   * `person_type` efectivo al CREAR: el explícito del payload siempre gana; un
   * NIT sin nombre de persona natural se infiere JURIDICA (una NIT sin nombre
   * no puede ser natural). Compartido por `create()` y
   * `resolveInlineCustomer()` para que ambos caminos deriven lo mismo.
   */
  private deriveCreatePersonType(
    dto: CreateCustomerDto,
    normalizedDoc: { type: string | null; number: string | null },
  ): PersonaType | null | undefined {
    if (dto.person_type !== undefined && dto.person_type !== null) {
      return dto.person_type;
    }
    return normalizedDoc.type === 'NIT' &&
      !!normalizedDoc.number &&
      !dto.first_name?.trim() &&
      !dto.last_name?.trim()
      ? ('JURIDICA' as PersonaType)
      : dto.person_type;
  }

  /**
   * Cliente capturado en línea desde otro flujo (Facturas → Nueva factura).
   *
   * Mismo contrato que `create()` —es quien crea—, más dos reglas que el alta
   * en línea necesita y el modal de clientes no:
   *   1. Si ya existe un cliente no archivado en esta tienda con el mismo
   *      (document_type, document_number), se REUTILIZA tal cual (sin pisar su
   *      ficha). El de otra tienda no cuenta (QUI-1265). Reintentar una factura que falló
   *      después de crear el cliente no debe chocar contra su propio cliente.
   *   2. Una persona jurídica (explícita o inferida por NIT sin nombres) exige
   *      razón social: sin ella la factura saldría sin `RegistrationName`.
   * Cualquier otro choque (p. ej. el correo ya es de otro cliente) sale de
   * `create()` como 409 `SYS_CONFLICT_001`, nunca como 500.
   */
  async resolveInlineCustomer(
    storeId: number,
    dto: CreateCustomerDto,
    options?: { billing_address?: InlineCustomerBillingAddressInput | null },
  ): Promise<{ customer_id: number; was_created: boolean }> {
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { id: true, organization_id: true },
    });
    if (!store) {
      throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    }

    const normalizedDoc = this.normalizeDocument({
      type: dto.document_type ?? null,
      number: dto.document_number ?? null,
    });

    if (normalizedDoc.number && normalizedDoc.type) {
      // Un NIT puede llegar con el DV pegado; la ficha guarda el número sin DV.
      const lookupNumber =
        normalizedDoc.type === 'NIT'
          ? (this.splitNitAndDv(
              dto.document_number,
              normalizedDoc.number,
              dto.verification_digit,
            ).number ?? normalizedDoc.number)
          : normalizedDoc.number;
      const existing = await this.findByDocumentInOrganization(
        store.organization_id,
        lookupNumber,
        normalizedDoc.type,
        store.id,
      );
      if (existing) {
        return { customer_id: existing.id, was_created: false };
      }
    }

    const derivedPersonType = this.deriveCreatePersonType(dto, normalizedDoc);
    if (derivedPersonType === 'JURIDICA' && !dto.legal_name?.trim()) {
      throw new VendixHttpException(
        ErrorCodes.CUST_VALIDATE_001,
        'La razón social es obligatoria para un cliente persona jurídica (NIT).',
        { field: 'legal_name' },
      );
    }

    const created = await this.create(store.id, dto);
    // 6b — el cliente NUEVO nace con la dirección fiscal de la factura que lo
    // creó, para que la próxima factura la precargue (`billing_address`). Un
    // cliente existente (rama de arriba) NO se toca: su ficha manda.
    await this.persistInlineBillingAddress(
      store.id,
      created.id,
      options?.billing_address ?? null,
    );
    return { customer_id: created.id, was_created: true };
  }

  /**
   * Graba la dirección fiscal capturada en línea como `billing` primaria del
   * cliente recién creado. Best-effort: la factura ya tiene su propio snapshot
   * `customer_address`, así que un fallo aquí sólo se registra y nunca tumba
   * el flujo que la invocó. Sin `address_line1` no se graba nada.
   */
  private async persistInlineBillingAddress(
    storeId: number,
    userId: number,
    input: InlineCustomerBillingAddressInput | null,
  ): Promise<void> {
    const line1 = this.normalizeOptionalString(input?.address_line1);
    if (!input || !line1) return;
    try {
      const municipality = this.normalizeOptionalString(
        input.municipality_code,
      );
      await this.prisma.addresses.create({
        data: {
          address_line1: line1,
          city: (this.normalizeOptionalString(input.city) ?? '').slice(0, 100),
          state_province:
            this.normalizeOptionalString(input.state_province)?.slice(0, 100) ??
            null,
          country_code: (
            this.normalizeOptionalString(input.country_code) ?? 'CO'
          )
            .toUpperCase()
            .slice(0, 3),
          postal_code:
            this.normalizeOptionalString(input.postal_code)?.slice(0, 20) ??
            null,
          municipality_code:
            municipality && /^\d{5}$/.test(municipality) ? municipality : null,
          type: address_type_enum.billing,
          is_primary: true,
          store_id: storeId,
          organization_id: null,
          user_id: userId,
        },
      });
    } catch (err) {
      this.logger.warn(
        `resolveInlineCustomer: billing address not saved for customer ${userId} store ${storeId}`,
        err instanceof Error ? err.stack : String(err),
      );
    }
  }

  async create(storeId: number, dto: CreateCustomerDto) {
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
    });

    if (!store) {
      throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    }

    const priceTierId = await this.resolveCustomerPriceTierId(
      dto.price_tier_id,
    );

    // Email efectivo para plataforma. El correo es OPCIONAL: si el cliente no
    // proporcionó uno, queda `null` (no se generan placeholders ni correos
    // falsos). La identificación se hace por documento, teléfono o nombre.
    const effectiveEmail = this.resolveCustomerEmail(dto.email);

    // Solo verificamos duplicidad por email cuando realmente hay un email.
    // Sin email no aplica el chequeo de unicidad de correo.
    // D6 — el BLOQUEO por CORREO es por organización: es la llave del login de
    // e-commerce por organización y `users` no tiene índice único. El del
    // DOCUMENTO es por tienda (QUI-1265). El operating_scope (S8) solo decide QUÉ coincidencias se
    // informan (`other_matches`), y se calcula únicamente al haber conflicto.
    const describeMatches = async (id: number, fallback: 'email' | 'document') => {
      // Informativo: si la consulta falla se responde igual el conflicto.
      let scopeMatches: Awaited<
        ReturnType<CustomersService['findCustomerMatchesInScope']>
      > = [];
      try {
        scopeMatches = await this.findCustomerMatchesInScope(
          store.organization_id,
          storeId,
          {
            document_type: dto.document_type ?? null,
            document_number: dto.document_number ?? null,
            email: effectiveEmail,
          },
        );
      } catch {
        scopeMatches = [];
      }
      const own = scopeMatches.find((m) => m.id === id)?.matched_by ?? [];
      return {
        matched_by: own.length ? own : [fallback],
        // Solo lo que la UI necesita: nada de documento/correo de terceros.
        other_matches: scopeMatches
          .filter((m) => m.id !== id && m.in_store)
          .map((m) => ({
            id: m.id,
            display_name: m.display_name,
            matched_by: m.matched_by,
          })),
      };
    };

    if (effectiveEmail) {
      const existingUser = await this.prisma.users.findFirst({
        where: {
          email: emailEquals(effectiveEmail),
          organization_id: store.organization_id,
          // Archived customers are not "in use" — allow re-creating a new
          // customer that re-uses the same email after the old row was
          // archived (mirrors the document dedup filter in
          // findByDocumentInOrganization).
          state: { not: user_state_enum.archived },
        },
        select: {
          id: true,
          first_name: true,
          last_name: true,
          legal_name: true,
          email: true,
          phone: true,
          document_type: true,
          document_number: true,
          verification_digit: true,
          person_type: true,
          tax_regime: true,
          fiscal_responsibilities: true,
          store_users: { where: { store_id: storeId }, select: { store_id: true } },
          user_roles: {
            where: { roles: { name: 'customer' } },
            select: { id: true },
          },
          addresses: {
            where: {
              type: address_type_enum.billing,
              ...storeAddressWhere(storeId),
            },
            orderBy: [{ is_primary: 'desc' }, { id: 'desc' }],
            take: 1,
            select: {
              id: true,
              address_line1: true,
              address_line2: true,
              city: true,
              state_province: true,
              country_code: true,
              postal_code: true,
              municipality_code: true,
              phone_number: true,
              type: true,
              is_primary: true,
            },
          },
        },
      });

      if (existingUser) {
        // QUI-1265 — `in_store: false` deja ofrecer «Agregar a esta tienda».
        // Solo para clientes: un correo de personal no se puede agregar.
        const isCustomer = (existingUser.user_roles ?? []).length > 0;
        const inStore = (existingUser.store_users ?? []).some(
          (link) => link.store_id === storeId,
        );
        const conflict = {
          kind: 'email',
          value: effectiveEmail,
          ...(await describeMatches(existingUser.id, 'email')),
        };
        if (!isCustomer) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'Ese correo ya está en uso en la organización; usa otro.',
            conflict,
          );
        }
        if (!inStore) {
          // Solo lo necesario para ofrecer «Agregar a esta tienda»; la ficha
          // llega en la respuesta de `resolve`, ya enlazado.
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'Ese correo ya es de un cliente de otra tienda de la organización; agrégalo a esta tienda desde Clientes o el POS.',
            {
              ...conflict,
              existing_customer_id: existingUser.id,
              existing_customer: { id: existingUser.id, in_store: false },
            },
          );
        }
        // Pasamos `details.kind` para que el bulk service pueda generar
        // un mensaje específico ("este correo ya está tomado") y NO un
        // genérico "Resource conflict" en inglés.
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          'Ya existe un cliente con ese correo; selecciónalo.',
          {
            ...conflict,
            existing_customer_id: existingUser.id,
            existing_customer_document_number:
              existingUser.document_number ?? null,
            existing_customer_document_type: existingUser.document_type ?? null,
            // Snapshot público explícito: permite seleccionar la ficha,
            // incluso sin documento, sin editar nada.
            // Nunca propagar la fila users cruda (password/TOTP incluidos).
            existing_customer: withBillingAddress({
              id: existingUser.id,
              first_name: existingUser.first_name ?? '',
              last_name: existingUser.last_name ?? '',
              legal_name: existingUser.legal_name ?? null,
              email: existingUser.email ?? null,
              phone: existingUser.phone ?? null,
              document_type: existingUser.document_type ?? null,
              document_number: existingUser.document_number ?? null,
              verification_digit: existingUser.verification_digit ?? null,
              person_type: existingUser.person_type ?? null,
              tax_regime: existingUser.tax_regime ?? null,
              fiscal_responsibilities:
                existingUser.fiscal_responsibilities ?? [],
              addresses: (existingUser.addresses ?? []).filter(
                (address) => address.type === address_type_enum.billing,
              ),
              in_store: true,
            }),
          },
        );
      }
    }

    // Normalize document pair before any DB lookup so uniqueness, storage
    // and downstream queries all share the same canonical form.
    const normalizedDoc = this.normalizeDocument({
      type: dto.document_type ?? null,
      number: dto.document_number ?? null,
    });

    if (normalizedDoc.number && normalizedDoc.type) {
      const existingByDocument = await this.findByDocumentInOrganization(
        store.organization_id,
        normalizedDoc.number,
        normalizedDoc.type,
        storeId,
      );

      if (existingByDocument) {
        // Igual que el caso del email: el `details.kind` permite al bulk
        // service generar la acción sugerida ("usa otro documento") sin
        // hardcodear el copy aquí. `existing_customer` permite a la UI
        // ofrecer "editar cliente" o "agregar como nueva ubicación".
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          this.documentConflictMessage(existingByDocument),
          {
            kind: 'document',
            value: normalizedDoc.number,
            type: normalizedDoc.type,
            ...(await describeMatches(existingByDocument.id, 'document')),
            existing_customer_id: existingByDocument.id,
            // Snapshot público explícito; nunca la fila users cruda.
            existing_customer: {
              id: existingByDocument.id,
              first_name: existingByDocument.first_name ?? '',
              last_name: existingByDocument.last_name ?? '',
              legal_name: existingByDocument.legal_name ?? null,
              email: existingByDocument.email ?? null,
              phone: existingByDocument.phone ?? null,
              document_type: existingByDocument.document_type ?? null,
              document_number: existingByDocument.document_number ?? null,
              person_type: existingByDocument.person_type ?? null,
              in_store: true,
            },
          },
        );
      }
    }

    // Find customer role
    const customerRole = await this.prisma.roles.findFirst({
      where: { name: 'customer', organization_id: null, is_system_role: true },
    });

    if (!customerRole) {
      throw new VendixHttpException(ErrorCodes.CUST_CREATE_001);
    }

    const password = this.generateTemporaryPassword();
    const hashedPassword = await bcrypt.hash(password, 12);
    // Semilla para el username: email si existe, si no documento, si no nombre.
    // El contador del while garantiza unicidad real contra la tabla `users`.
    const usernameSeed =
      effectiveEmail ?? normalizedDoc.number ?? dto.first_name ?? null;
    const username = await this.generateUniqueUsername(usernameSeed);

    // QUI-728 — DIAN Anexo Técnico 19 customer fiscal data. The DTO layer has
    // already validated the cross-field rules (JuridicaNameRule, NitDvMatches,
    // FiscalResponsibilityInCatalogRule); here we only translate the validated
    // payload into the canonical shape the UBL builder expects.
    //
    // Coherencia persona/documento (identidad dual): una NIT es SIEMPRE
    // persona jurídica; un tipo de documento de persona natural
    // (CC/CE/TI/RC/PA/PEP/PPT/DIE/NUIP) nunca puede convivir con
    // `person_type='JURIDICA'` — esa mezcla es la raíz del incidente de
    // producción (NIT facturado como persona natural con cédula). Si llega
    // NIT sin `person_type` explícito y sin nombre de persona natural, se
    // infiere JURIDICA (una NIT sin nombre no puede ser natural); el
    // `person_type` explícito del payload SIEMPRE gana sobre la inferencia.
    const derivedPersonType = this.deriveCreatePersonType(dto, normalizedDoc);
    this.assertPersonaDocumentCoherence(
      derivedPersonType ?? null,
      normalizedDoc.type,
    );
    const isJuridica = derivedPersonType === 'JURIDICA';

    // Persona natural → first/last populated. Persona jurídica → both forced
    // to null so the UBL builder emits `cac:PartyLegalEntity/RegistrationName`
    // instead of `cac:Person/FirstName + FamilyName`.
    const formatted_first_name = isJuridica
      ? null
      : toTitleCase(dto.first_name || '') || null;
    const formatted_last_name = isJuridica
      ? null
      : toTitleCase(dto.last_name || '') || null;
    const formatted_legal_name = isJuridica
      ? dto.legal_name?.trim() || null
      : null;

    // NIT + verification_digit split. If the merchant typed a DV that
    // disagrees with computeNitDv(), DIAN will reject the document after
    // burning a fiscal consecutive; refuse BEFORE persisting. For non-NIT
    // document types we keep the previously-normalized pair (no DV split).
    let finalDocumentType: string | null = normalizedDoc.type;
    let finalDocumentNumber: string | null = normalizedDoc.number;
    let finalVerificationDigit: string | null = null;

    if (normalizedDoc.type === 'NIT' && normalizedDoc.number) {
      const nitResult = this.splitNitAndDv(
        dto.document_number,
        normalizedDoc.number,
        dto.verification_digit,
      );
      finalDocumentNumber = nitResult.number;
      finalVerificationDigit = nitResult.dv;

      if (nitResult.mismatch) {
        throw new VendixHttpException(
          ErrorCodes.CUSTOMER_NIT_DV_MISMATCH,
          this.nitDvMismatchMessage(
            nitResult.number ?? normalizedDoc.number,
            dto.verification_digit ?? null,
          ),
          { field: 'verification_digit' },
        );
      }
    }

    // Create user
    // QUI-1217: the permissions are written in the same transaction that
    // creates the customer: a failure never leaves a customer without them.
    const user = await this.createWithTrigger(store.id, effectiveEmail, async (tx) => {
      const created = await tx.users.create({
          data: {
            email: effectiveEmail,
            password: hashedPassword,
            first_name: formatted_first_name ?? '',
            last_name: formatted_last_name ?? '',
            legal_name: formatted_legal_name,
            phone: this.normalizeOptionalString(dto.phone),
            document_type: finalDocumentType as any,
            document_number: finalDocumentNumber,
            verification_digit: finalVerificationDigit,
            tax_regime: this.normalizeOptionalString(dto.tax_regime) as any,
            person_type: this.normalizeOptionalString(derivedPersonType) as any,
            fiscal_responsibilities: dto.fiscal_responsibilities ?? [],
            ciiu_code:
              dto.ciiu_code !== undefined
                ? this.normalizeOptionalString(dto.ciiu_code)
                : null,
            ...(dto.is_withholding_agent != null
              ? { is_withholding_agent: dto.is_withholding_agent }
              : {}),
            username: username,
            email_verified: false,
            organizations: { connect: { id: store.organization_id } },
            user_roles: {
              create: {
                role_id: customerRole.id,
              },
            },
            store_users: {
              create: {
                store_id: store.id,
                ...(priceTierId != null ? { price_tier_id: priceTierId } : {}),
              },
            },
            user_settings: {
              create: {
                app_type: 'STORE_ECOMMERCE',
                config: {
                  panel_ui: {
                    profile: true,
                    history: true,
                    dashboard: true,
                    favorites: true,
                    orders: true,
                    settings: true,
                  },
                },
              },
            },
          },
          omit: CUSTOMER_PRIVATE_COLUMNS,
          include: {
            user_roles: true,
            store_users: true,
          },
        });
      await this.recordCustomerConsent(
        store.id,
        created.id,
        dto,
        dto.consent_source ?? 'customer_form',
        tx,
      );
      // QUI-1257: misma transacción: si otro lo tiene, el cliente no se crea.
      if (dto.whatsapp_username) {
        await saveStoreWhatsappUsername(tx, store.id, created.id, dto.whatsapp_username);
      }
      return created;
    });

    this.eventEmitter.emit('customer.created', {
      store_id: store.id,
      customer_id: user.id,
      first_name: user.first_name,
      last_name: user.last_name,
      email: user.email,
    });

    return user;
  }

  /**
   * QUI-1217: records the two form permissions of a customer of this store
   * («Permiso para comunicarnos contigo», «Publicidad inteligente a tu
   * medida») with their history. Absent permissions change nothing.
   */
  async recordCustomerConsent(
    storeId: number,
    customerId: number,
    permissions: ConsentPermissions | null | undefined,
    source: ConsentSource,
    db?: Prisma.TransactionClient,
  ): Promise<void> {
    const changes = changesFromPermissions(permissions);
    if (!Object.keys(changes).length) return;
    await recordConsentChanges(db ?? this.prisma.withoutScope(), {
      store_id: storeId,
      customer_id: customerId,
      changes,
      source,
      actor_user_id: RequestContextService.getContext()?.user_id ?? null,
    });
  }

  /**
   * Creates the customer and its `customer.created` workflow trigger in one
   * transaction. Unscoped client: `users` is not a store-scoped model and the
   * store is explicit.
   */
  private createWithTrigger<
    T extends { id: number; first_name: string; last_name: string | null },
  >(
    storeId: number,
    email: string | null | undefined,
    create: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma
      .withoutScope()
      .$transaction(async (tx: Prisma.TransactionClient) => {
        const user = await create(tx);
        await recordTriggerEvent(tx, 'customer.created', {
          store_id: storeId,
          customer_id: user.id,
          first_name: user.first_name,
          last_name: user.last_name,
          email: email ?? null,
        });
        return user;
      });
  }

  /**
   * Segmentos del CRM que existen en ESTA tienda. Un id de otra tienda se
   * descarta en silencio: nunca se evalua ni se filtra con el.
   */
  async segmentsOfStore(storeId: number, segmentIds: number[]) {
    return this.prisma.crm_segments.findMany({
      where: { store_id: storeId, id: { in: segmentIds } },
      select: { id: true, filter: true, is_dynamic: true },
    });
  }

  /**
   * Valores vivos para los filtros del listado (segmento y etiqueta). Solo se
   * devuelve lo que devolveria al menos un cliente de ESTA tienda; si una lista
   * viene vacia, el frontend no pinta ese filtro.
   */
  async filterOptions(storeId: number) {
    const [tags, segments] = await Promise.all([
      this.prisma.crm_tags.findMany({
        where: { store_id: storeId },
        select: {
          id: true,
          name: true,
          color: true,
          group_name: true,
          _count: { select: { customer_tags: true } },
        },
        orderBy: [{ group_name: 'asc' }, { name: 'asc' }],
      }),
      // `last_count` nulo es "nunca contado", no "vacio": se conserva.
      this.prisma.crm_segments.findMany({
        where: {
          store_id: storeId,
          OR: [{ last_count: null }, { last_count: { gt: 0 } }],
        },
        select: { id: true, name: true, last_count: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    return {
      tags: tags
        .filter((tag) => tag._count.customer_tags > 0)
        .map((tag) => ({
          id: tag.id as number,
          name: tag.name as string,
          color: (tag.color ?? null) as string | null,
          group_name: (tag.group_name ?? null) as string | null,
        })),
      segments: segments.map((segment) => ({
        id: segment.id,
        name: segment.name,
        count: segment.last_count,
      })),
    };
  }

  async findAll(
    storeId: number,
    query?: {
      search?: string;
      page?: number;
      limit?: number;
      state_province?: string;
      city?: string;
      /** Etiquetas del CRM: se queda con quien tenga ALGUNA de ellas. */
      tag_ids?: number[];
      /**
       * Clientes que cumplen el/los segmentos elegidos (los resuelve el
       * controlador). `[]` = el filtro no devuelve a nadie; `undefined` = sin
       * filtro. Se aplica aqui, en la consulta, nunca en memoria.
       */
      customer_ids?: number[];
      /**
       * «Ver lo importado»: `public_id` de una importación. Se suma a los demás
       * filtros; una de otra tienda no deja a nadie.
       */
      import_run?: string;
    },
  ) {
    const { search, page = 1, limit = 20 } = query || {};
    const stateProvince = query?.state_province?.trim();
    const city = query?.city?.trim();
    const skip = (page - 1) * limit;

    const where: any = {
      store_users: {
        some: {
          store_id: storeId,
        },
      },
      user_roles: {
        some: {
          roles: {
            name: 'customer',
          },
        },
      },
      // Archived customers must not appear in admin list views. The endpoint
      // does not currently accept an explicit `state` filter, so we hide
      // archived records unconditionally. The single-record endpoints
      // (findOne / findByEmail) keep returning archived rows so admins can
      // edit or restore them.
      state: { not: user_state_enum.archived },
    };

    if (search) {
      // Búsqueda case-insensitive por nombre, email, documento, razón social
      // (jurídica) y teléfono. El scope tenant lo aportan los filtros base de
      // arriba (`store_users.some.store_id` + rol customer): el OR sólo puede
      // matchear clientes de esta tienda.
      const whatsappUsername = /^\s*@?[\w.]+\s*$/.test(search)
        ? normalizeWhatsappUsername(search)
        : null;
      where.OR = [
        { first_name: { contains: search, mode: 'insensitive' } },
        { last_name: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { document_number: { contains: search, mode: 'insensitive' } },
        { legal_name: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search, mode: 'insensitive' } },
        // QUI-1257: usuario de WhatsApp en esta tienda, con o sin «@».
        ...(whatsappUsername
          ? [
              {
                store_users: {
                  some: {
                    store_id: storeId,
                    whatsapp_username: { contains: whatsappUsername },
                  },
                },
              },
            ]
          : []),
        // Nombre de la sede/establecimiento ("Sede Norte"): el buscador de
        // venta muestra una línea por establecimiento y debe encontrarlo por
        // su nombre. Subconsulta EXISTS sobre la relación del propio cliente,
        // así que el scope tenant de arriba sigue aplicando.
        {
          addresses: {
            some: {
              type: address_type_enum.shipping,
              ...storeAddressWhere(storeId),
              label: { contains: search, mode: 'insensitive' },
            },
          },
        },
      ];

      // Nombre completo ("Sebastián Torres", "Torres Sebastián"): con 2+
      // palabras también coincide quien tenga CADA palabra en su nombre o
      // apellido. Se agrega al OR (superconjunto de lo de hoy); el scope
      // tenant de arriba sigue intacto. Mismo patrón que `CrmTasksService.staff`.
      const words = search.trim().split(/\s+/).filter(Boolean);
      if (words.length > 1) {
        where.OR.push({
          AND: words.map((word) => ({
            OR: [
              { first_name: { contains: word, mode: 'insensitive' } },
              { last_name: { contains: word, mode: 'insensitive' } },
            ],
          })),
        });
      }
    }

    // Etiqueta del CRM: relacion directa (`crm_customer_tags`), asi que el
    // filtro va en la consulta y el scope de tienda es explicito: una etiqueta
    // de otra tienda nunca matchea.
    if (query?.tag_ids?.length) {
      where.crm_customer_tags = {
        some: {
          store_id: storeId,
          tag_id: { in: query.tag_ids },
        },
      };
    }

    // Segmento: el controlador ya resolvio los ids con el compilador de reglas.
    // `in: []` no devuelve filas, que es justo lo que se quiere cuando el
    // segmento no tiene a nadie.
    if (query?.customer_ids !== undefined && query.import_run === undefined) {
      where.id = { in: query.customer_ids };
    }

    // En AND: convive con la búsqueda (`OR`). Con un segmento quedan los ids de
    // ambos: dos listas largas no caben en los parámetros de una consulta.
    if (query?.import_run !== undefined) {
      where.AND = [
        await importRunEntitiesWhere(
          this.prisma,
          storeId,
          query.import_run,
          'customers',
          query.customer_ids,
        ),
      ];
    }

    // Location filter: the customer matches when ANY of its addresses
    // (shipping or billing) is in that department/city. Exact,
    // case-insensitive match because the values come from the DANE catalog
    // (a `contains` would match "Santander" inside "Norte de Santander").
    if (stateProvince || city) {
      where.addresses = {
        some: {
          ...storeAddressWhere(storeId),
          ...(stateProvince && {
            state_province: { equals: stateProvince, mode: 'insensitive' },
          }),
          ...(city && { city: { equals: city, mode: 'insensitive' } }),
        },
      };
    }

    const [data, total] = await Promise.all([
      this.prisma.users.findMany({
        where,
        skip,
        take: limit,
        // Último editado primero; `updated_at` arranca igual a `created_at`,
        // así que un cliente nunca editado queda en su orden de creación.
        orderBy: [
          { updated_at: { sort: 'desc', nulls: 'last' } },
          { id: 'desc' },
        ],
        omit: CUSTOMER_PRIVATE_COLUMNS,
        include: {
          addresses: customerAddressesInclude(storeId),
          store_users: customerTierInclude(storeId),
        },
      }),
      this.prisma.users.count({ where }),
    ]);

    return {
      data: data.map((u) => withPriceTierId(withBillingAddress(u))),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Top-N clientes de la tienda ordenados por NÚMERO de órdenes `finished`.
   * Pensado para pre-mostrar en el buscador de clientes del POS.
   *
   * 1. Agrega órdenes finished por `customer_id` (store-scoped, ignora null).
   * 2. Carga los usuarios con la MISMA forma PosCustomer que `findAll`
   *    (rol customer + store link + direcciones shipping primarias).
   * 3. Devuelve el arreglo en el MISMO orden del ranking, cada item con
   *    `order_count` (= _count._all). Sin clientes con órdenes → `[]`.
   */
  async getTopCustomers(storeId: number, limit = 5) {
    const grouped = await this.prisma.orders.groupBy({
      by: ['customer_id'],
      where: {
        store_id: storeId,
        state: 'finished',
        customer_id: { not: null },
      },
      _count: { _all: true, customer_id: true },
      orderBy: { _count: { customer_id: 'desc' } },
      take: limit,
    });

    const ranking = grouped
      .filter((g) => g.customer_id != null)
      .map((g) => ({
        customer_id: g.customer_id as number,
        order_count: g._count._all,
      }));

    if (ranking.length === 0) {
      return [];
    }

    const customerIds = ranking.map((r) => r.customer_id);

    // Misma forma PosCustomer que `findAll`: rol customer + store link +
    // direcciones shipping ordenadas por is_primary. `users` no está scoped
    // por StorePrismaService (getter baseClient), de ahí el filtro manual.
    // Hide archived customers from POS lookup so they don't appear in the
    // top customers list (matches the `findAll` behavior).
    const users = await this.prisma.users.findMany({
      where: {
        id: { in: customerIds },
        store_users: {
          some: {
            store_id: storeId,
          },
        },
        user_roles: {
          some: {
            roles: {
              name: 'customer',
            },
          },
        },
        state: { not: user_state_enum.archived },
      },
      omit: CUSTOMER_PRIVATE_COLUMNS,
      include: {
        addresses: customerAddressesInclude(storeId),
        store_users: customerTierInclude(storeId),
      },
    });

    const usersById = new Map(
      users.map((u) => [u.id, withPriceTierId(withBillingAddress(u))]),
    );

    // Preserva el orden del ranking del groupBy y adjunta order_count.
    return ranking
      .map((r) => {
        const user = usersById.get(r.customer_id);
        if (!user) return null;
        return { ...user, order_count: r.order_count };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }

  async findOne(storeId: number, id: number) {
    const user = await this.prisma.users.findFirst({
      where: {
        id,
        store_users: {
          some: {
            store_id: storeId,
          },
        },
        user_roles: {
          some: {
            roles: {
              name: 'customer',
            },
          },
        },
      },
      omit: CUSTOMER_PRIVATE_COLUMNS,
      include: {
        addresses: customerAddressesInclude(storeId),
        store_users: customerTierInclude(storeId),
      },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.CUST_FIND_001);
    }

    // QUI-808 — card de resumen del cliente (Última compra / Pedidos /
    // Gasto total / Ticket promedio). Solo cuentan las compras: toda orden
    // del cliente en la tienda salvo las de `NON_PURCHASE_ORDER_STATES`
    // (canceladas, reembolsadas y borradores). Dos consultas en paralelo y
    // sin N+1: `groupBy` para Pedidos y Gasto total, y `findFirst` para la
    // última compra válida, de la que salen su fecha y su total.
    // El ticket promedio lo calcula el front como gasto ÷ pedidos.
    const purchaseWhere = {
      store_id: storeId,
      customer_id: id,
      state: { notIn: NON_PURCHASE_ORDER_STATES },
    };
    const [stats, lastPurchase] = await Promise.all([
      this.prisma.orders.groupBy({
        by: ['customer_id'],
        where: purchaseWhere,
        _count: { id: true },
        _sum: { grand_total: true },
      }),
      this.prisma.orders.findFirst({
        where: purchaseWhere,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        select: { created_at: true, grand_total: true },
      }),
    ]);

    const row = stats[0];
    // `avatar_url` persists the S3 key; the detail card renders it as <img>,
    // so expose a signed URL (null without photo or without storage).
    const avatar_url = this.s3Service
      ? (await signUserAvatar(this.s3Service, user)).avatar_url
      : null;
    return {
      ...withPriceTierId(withBillingAddress(user)),
      avatar_url,
      total_orders: row?._count?.id ?? 0,
      total_spend: row?._sum?.grand_total ? Number(row._sum.grand_total) : 0,
      last_order_date: lastPurchase?.created_at ?? null,
      last_order_total: lastPurchase
        ? Number(lastPurchase.grand_total ?? 0)
        : null,
    };
  }

  /**
   * T1 agent reads: narrow projections owned by this service so Vexi tools
   * never touch Prisma directly. `users` is NOT auto-scoped by
   * `StorePrismaService` — callers pass a `where` that already carries the
   * store filter (`store_users.some.store_id` + role customer), same shape as
   * `findAll`/`findOne`. `orders`/`bookings`/`order_items` rely on the scoped
   * client like everywhere else in this service.
   */

  private static readonly AGENT_CARD_SELECT = {
    id: true,
    first_name: true,
    last_name: true,
    email: true,
    phone: true,
    document_type: true,
    document_number: true,
    state: true,
    created_at: true,
  } as const;

  /** `find_customer` SQL pass + fuzzy pool: card projection, newest first. */
  async searchCustomerCardsForAgent(where: any, take: number) {
    return this.prisma.users.findMany({
      where,
      select: { ...CustomersService.AGENT_CARD_SELECT },
      orderBy: { created_at: 'desc' },
      take,
    }) as Promise<any[]>;
  }

  /**
   * Shipping city per customer id. Read through the `users` relation on
   * purpose: a top-level `addresses` query is store-scoped and would silently
   * drop POS-saved addresses with `store_id = null`.
   */
  async findCustomerCitiesForAgent(storeId: number, ids: number[]) {
    return this.prisma.users.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        addresses: {
          where: { type: 'shipping', ...storeAddressWhere(storeId) },
          orderBy: { is_primary: 'desc' },
          take: 1,
          select: { city: true },
        },
      },
    }) as Promise<any[]>;
  }

  /** Display names for segment examples, store-scoped (archived included). */
  async findCustomerNamesForAgent(storeId: number, ids: number[]) {
    return this.prisma.users.findMany({
      where: {
        id: { in: ids },
        store_users: { some: { store_id: storeId } },
        user_roles: { some: { roles: { name: 'customer' } } },
      },
      select: { id: true, first_name: true, last_name: true },
    }) as Promise<any[]>;
  }

  /** Finished-order aggregates per customer id (revenue = `finished` only). */
  async getPurchaseStatsForAgent(customerIds: number[]) {
    if (!customerIds.length) return [];
    return this.prisma.orders.groupBy({
      by: ['customer_id'],
      where: { customer_id: { in: customerIds }, state: 'finished' },
      _count: { _all: true },
      _sum: { grand_total: true },
      _max: { created_at: true },
    }) as Promise<any[]>;
  }

  /** Recent orders for the history card, newest first. */
  async getRecentOrdersForAgent(customerId: number, take: number) {
    return this.prisma.orders.findMany({
      where: { customer_id: customerId },
      orderBy: { created_at: 'desc' },
      take,
      select: {
        id: true,
        order_number: true,
        state: true,
        channel: true,
        grand_total: true,
        total_paid: true,
        ...ORDER_BALANCE_SELECT,
        currency: true,
        created_at: true,
        completed_at: true,
      },
    }) as Promise<any[]>;
  }

  /** Lifetime finished aggregate for the history card. */
  async getFinishedAggregateForAgent(customerId: number) {
    return this.prisma.orders.aggregate({
      where: { customer_id: customerId, state: 'finished' },
      _count: { _all: true },
      _sum: { grand_total: true },
      _max: { created_at: true },
      _min: { created_at: true },
    }) as Promise<any>;
  }

  /**
   * Lo que debe el cliente (sin canceladas ni borradores; de las reembolsadas, solo
   * los intereses que se decidió que siga debiendo, QUI-1398), con el
   * mismo saldo que el detalle de cada orden: `remaining_balance` solo no sirve,
   * nace en 0 en las órdenes POS sin cobrar.
   */
  async getOpenBalanceForAgent(
    customerId: number,
  ): Promise<{ orders: number; amount: number }> {
    const orders = await this.prisma.orders.findMany({
      where: {
        AND: [
          pendingBalanceOrderWhere(),
          { customer_id: customerId, state: { not: order_state_enum.draft } },
        ],
      },
      select: { state: true, grand_total: true, ...ORDER_BALANCE_SELECT },
    });
    const due = orders.map(orderBalanceDue).filter((balance) => balance > 0);
    return { orders: due.length, amount: due.reduce((sum, b) => sum + b, 0) };
  }

  async getBookingsCountForAgent(customerId: number) {
    return this.prisma.bookings.count({ where: { customer_id: customerId } });
  }

  /** Top-5 products by units on finished orders. */
  async getTopProductsForAgent(customerId: number) {
    return this.prisma.order_items.groupBy({
      by: ['product_name'],
      where: { orders: { customer_id: customerId, state: 'finished' } },
      _sum: { quantity: true, total_price: true },
      orderBy: { _sum: { quantity: 'desc' } },
      take: 5,
    }) as Promise<any[]>;
  }

  /** Finished-order population for segmentation (capped at 5000). */
  async getSegmentPopulationForAgent(since: Date) {
    return this.prisma.orders.groupBy({
      by: ['customer_id'],
      where: {
        state: 'finished',
        customer_id: { not: null },
        created_at: { gte: since },
      },
      _count: { _all: true },
      _sum: { grand_total: true },
      _max: { created_at: true },
      orderBy: { _sum: { grand_total: 'desc' } },
      take: 5000,
    }) as Promise<any[]>;
  }

  /**
   * Store currency read off its own orders instead of settings: avoids
   * coupling to `SettingsModule` and matches the recorded amounts.
   */
  async resolveCurrencyFromOrdersForAgent() {
    const latest = await this.prisma.orders.findFirst({
      where: { currency: { not: null } },
      orderBy: { created_at: 'desc' },
      select: { currency: true },
    });
    return latest?.currency ?? null;
  }

  /**
   * Valida la tarifa preferencial que llega en el payload. `undefined` = no se
   * toca; `null` = se quita; un id debe ser una tarifa de cliente
   * (`customer_tier`) de esta tienda (el cliente Prisma ya está escopado).
   */
  private async resolveCustomerPriceTierId(
    value: number | null | undefined,
  ): Promise<number | null | undefined> {
    if (value === undefined || value === null) return value;
    const tier = await this.prisma.price_tiers.findFirst({
      where: { id: value, kind: 'customer_tier' },
      select: { id: true },
    });
    if (!tier) {
      throw new VendixHttpException(ErrorCodes.CUST_PRICE_TIER_001);
    }
    return tier.id;
  }

  /**
   * Tarifa preferencial vigente del cliente en esta tienda, para que el POS y
   * el detalle de la orden pregunten si aplicarla. Una tarifa inactiva no se
   * ofrece (`null`).
   */
  async getCustomerPriceTier(storeId: number, id: number) {
    const membership = await this.prisma.store_users.findUnique({
      where: { store_id_user_id: { store_id: storeId, user_id: id } },
      select: { price_tier: { select: CUSTOMER_PRICE_TIER_SELECT } },
    });
    if (!membership) {
      throw new VendixHttpException(ErrorCodes.CUST_FIND_001);
    }
    const tier = membership.price_tier;
    return {
      price_tier:
        tier && tier.is_active && tier.kind === 'customer_tier' ? tier : null,
    };
  }

  /**
   * Columnas que `update()` necesita del cliente. Con `lean` se leen solo
   * estas en vez de pasar por `findOne()`, que agrega las stats de `orders` y
   * firma el avatar en S3: en la edición masiva eso eran hasta 100
   * agregaciones y 100 firmas por lote.
   */
  private static readonly CUSTOMER_UPDATE_SELECT = {
    id: true,
    organization_id: true,
    email: true,
    document_type: true,
    document_number: true,
    verification_digit: true,
    first_name: true,
    last_name: true,
    person_type: true,
  } as const;

  /**
   * QUI-1255 — «Editar» del cliente desde el checkout del POS.
   *
   * Misma escritura que `update()` (mismas validaciones de documento, correo,
   * NIT↔DV y persona/documento) con una regla más: el registro compartido de
   * «Consumidor final» (documento DIAN 222222222222, único por organización y
   * reutilizado por toda venta sin cliente identificado) no se edita desde la
   * venta. El `PATCH :id` general no la aplica a propósito: «Completar titular»
   * y la ficha del módulo de Clientes sí deben poder tocarlo.
   *
   * La tienda sale SIEMPRE del contexto (`storeId` del JWT): un cliente que no
   * pertenece a ella responde 404 antes de cualquier escritura. Y un cliente
   * real no puede tomar el documento 222222222222 (400
   * `CUST_GENERIC_DOCUMENT_001`).
   */
  async quickEdit(storeId: number, id: number, dto: UpdateCustomerDto) {
    // Tampoco al revés: un cliente real no toma el documento compartido. Sin
    // esto, en una organización sin el registro aún, la venta crearía un
    // segundo «Consumidor final»; con él, el 409 genérico de unicidad no dice
    // la regla. Se valida antes de leer: no depende del cliente.
    if (onlyDigits(dto.document_number) === DIAN_FINAL_CONSUMER_DOCUMENT_NUMBER) {
      throw new VendixHttpException(
        ErrorCodes.CUST_GENERIC_DOCUMENT_001,
        'Ese número es el del «Consumidor final» compartido; usa el documento real del cliente.',
      );
    }

    const customer = await this.prisma.users.findFirst({
      where: {
        id,
        store_users: { some: { store_id: storeId } },
        user_roles: { some: { roles: { name: 'customer' } } },
      },
      select: { id: true, document_number: true },
    });
    if (!customer) {
      throw new VendixHttpException(ErrorCodes.CUST_FIND_001);
    }
    if (
      onlyDigits(customer.document_number) ===
      DIAN_FINAL_CONSUMER_DOCUMENT_NUMBER
    ) {
      throw new VendixHttpException(
        ErrorCodes.CUST_GENERIC_READONLY_001,
        'El cliente «Consumidor final» es compartido por todas las ventas y no se edita desde el POS. Usa «Cambiar» para elegir o crear el cliente real.',
      );
    }
    return this.update(storeId, id, dto);
  }

  async update(
    storeId: number,
    id: number,
    dto: UpdateCustomerDto,
    // Permite que el llamador envuelva la escritura (dos tablas) en una
    // transacción propia, p. ej. la edición masiva.
    tx?: Prisma.TransactionClient,
    options: {
      /**
       * Lectura mínima y sin re-consultar la tarifa. No relaja ninguna
       * validación de escritura: solo evita el trabajo que el llamador ya hizo.
       */
      lean?: boolean;
      /** Tarifa ya resuelta por el llamador (`null` = sin tarifa). */
      resolvedPriceTierId?: number | null;
    } = {},
  ) {
    const db = tx ?? this.prisma;
    const user = options.lean
      ? await this.prisma.users.findFirst({
          where: {
            id,
            store_users: { some: { store_id: storeId } },
            user_roles: { some: { roles: { name: 'customer' } } },
          },
          select: {
            ...CustomersService.CUSTOMER_UPDATE_SELECT,
            // Solo para devolver la tarifa vigente cuando el payload no la
            // toca; `findOne` la aplana con `withPriceTierId`.
            store_users: {
              where: { store_id: storeId },
              select: { price_tier_id: true },
            },
          },
        })
      : await this.findOne(storeId, id);
    if (!user) {
      throw new VendixHttpException(ErrorCodes.CUST_FIND_001);
    }
    const priceTierId =
      options.resolvedPriceTierId !== undefined
        ? options.resolvedPriceTierId
        : await this.resolveCustomerPriceTierId(dto.price_tier_id);
    const effectiveEmail =
      dto.email !== undefined
        ? this.resolveCustomerEmail(dto.email)
        : undefined;

    // Un correo que no cambió no se revalida: si ya estaba repetido de antes,
    // no debe impedir corregir otro dato del cliente (QUI-1267).
    const isChangingEmail =
      !!effectiveEmail && effectiveEmail !== normalizeEmail(user.email ?? '');

    if (isChangingEmail && user.organization_id) {
      const emailConflict = await this.prisma.users.findFirst({
        where: {
          email: emailEquals(effectiveEmail),
          organization_id: user.organization_id,
          id: { not: user.id },
          state: { not: user_state_enum.archived },
        },
        select: {
          id: true,
          user_roles: {
            where: { roles: { name: 'customer' } },
            select: { id: true },
          },
          store_users: { where: { store_id: storeId }, select: { id: true } },
        },
      });
      // QUI-1265 — se dice que es de otra tienda, sin nombrar a la persona.
      if (
        emailConflict?.user_roles?.length &&
        !emailConflict.store_users?.length
      ) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          'Ese correo ya es de un cliente de otra tienda de la organización; usa otro correo.',
          { kind: 'email', value: effectiveEmail },
        );
      }
      if (emailConflict) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          'Ya existe un cliente con este correo en la organización',
          {
            kind: 'email',
            value: effectiveEmail,
          },
        );
      }
    }

    // Effective document pair to validate: payload overrides take precedence;
    // when a payload field is undefined we fall back to the current stored value.
    const effectiveType =
      dto.document_type !== undefined ? dto.document_type : user.document_type;
    const effectiveNumber =
      dto.document_number !== undefined
        ? dto.document_number
        : user.document_number;
    const effectiveVerificationDigit =
      dto.verification_digit !== undefined
        ? dto.verification_digit
        : user.verification_digit;

    const normalizedDoc = this.normalizeDocument({
      type: effectiveType ?? null,
      number: effectiveNumber ?? null,
    });

    // Only check uniqueness when caller actually changes type or number.
    const isChangingDocument =
      dto.document_type !== undefined || dto.document_number !== undefined;

    if (
      isChangingDocument &&
      normalizedDoc.number &&
      normalizedDoc.type &&
      user.organization_id
    ) {
      const conflict = await this.findByDocumentInOrganization(
        user.organization_id,
        normalizedDoc.number,
        normalizedDoc.type,
        storeId,
        user.id,
      );

      if (conflict && conflict.id !== user.id) {
        throw await this.documentConflict(storeId, user.id, conflict);
      }
    }

    // QUI-728 — NIT + verification_digit split. If the merchant typed a DV
    // that disagrees with computeNitDv(), refuse BEFORE persisting.
    //
    // Bug: `nextDocumentNumber` used to start at `undefined` and only got
    // assigned inside the NIT branch below, so for CC/CE/PA/TI/PEP/PPT the
    // normalized number never reached the `prisma.users.update()` call
    // (which only writes `document_number` when the value is `!== undefined`)
    // — the FE kept showing the old number/type. `create()` initializes
    // `finalDocumentNumber = normalizedDoc.number` unconditionally (~1057);
    // mirror that here whenever the caller is actually changing the
    // document, and let the NIT branch overwrite it with the split
    // number+DV. `verification_digit` only applies to NIT, so when the
    // document changes to (or stays) a non-NIT type we clear any DV
    // inherited from a previous NIT classification.
    let nextDocumentNumber: string | null | undefined = isChangingDocument
      ? normalizedDoc.number
      : undefined;
    let nextVerificationDigit: string | null | undefined = isChangingDocument
      ? null
      : undefined;
    if (
      isChangingDocument &&
      normalizedDoc.type === 'NIT' &&
      normalizedDoc.number
    ) {
      const nitResult = this.splitNitAndDv(
        dto.document_number ?? effectiveNumber,
        normalizedDoc.number,
        effectiveVerificationDigit,
      );
      nextDocumentNumber = nitResult.number;
      nextVerificationDigit = nitResult.dv;

      if (nitResult.mismatch) {
        throw new VendixHttpException(
          ErrorCodes.CUSTOMER_NIT_DV_MISMATCH,
          this.nitDvMismatchMessage(
            nitResult.number ?? normalizedDoc.number,
            effectiveVerificationDigit ?? null,
          ),
          { field: 'verification_digit' },
        );
      }
    }

    // QUI-728 — jurídica ↔ legal_name swap on update. When the persona type
    // changes JURIDICA → NATURAL we clear `legal_name`. When it switches the
    // other way we require `legal_name` (validated at DTO layer) and clear
    // first/last names so the UBL builder emits the right branch.
    //
    // Task 1 — coherencia persona/documento: mismo criterio de inferencia que
    // `create()`. Sólo se infiere JURIDICA cuando ESTA llamada cambia el
    // documento a NIT (`isChangingDocument`) y no queda nombre de persona
    // natural (payload o almacenado) — gateado en `isChangingDocument` para
    // no inferir nada a partir de un NIT que ya estaba ahí de antes en un
    // PATCH que sólo toca, por ejemplo, el teléfono. `person_type` explícito
    // del payload siempre gana sobre la inferencia.
    const effectiveFirstName =
      dto.first_name !== undefined ? dto.first_name : user.first_name;
    const effectiveLastName =
      dto.last_name !== undefined ? dto.last_name : user.last_name;
    const derivedPersonType: PersonaType | null | undefined =
      dto.person_type !== undefined
        ? dto.person_type
        : isChangingDocument &&
            normalizedDoc.type === 'NIT' &&
            !!normalizedDoc.number &&
            !effectiveFirstName?.trim() &&
            !effectiveLastName?.trim()
          ? ('JURIDICA' as PersonaType)
          : (user.person_type as PersonaType | null);

    // Sólo se audita la coherencia cuando ESTA petición toca `person_type` o
    // el documento: un PATCH ajeno (teléfono, email) no debe bloquearse por
    // un dato ya incoherente que nadie está tocando ahora.
    if (dto.person_type !== undefined || isChangingDocument) {
      this.assertPersonaDocumentCoherence(
        derivedPersonType ?? null,
        normalizedDoc.type,
      );
    }

    const nextIsJuridica = derivedPersonType === 'JURIDICA';
    const shouldWritePersonType =
      dto.person_type !== undefined ||
      (derivedPersonType ?? null) !== (user.person_type ?? null);

    // Persona switches NATURAL → JURIDICA on update: caller must include
    // `legal_name` (DTO enforces this). We also null first/last so the
    // existing natural name doesn't leak into the jurídica record.
    //
    // QUI-1262: un nombre que no viaja (`undefined`) conserva el guardado; uno
    // vacío o `null` sí lo borra.
    const clearsNames = shouldWritePersonType && nextIsJuridica;
    const nameUpdate = (value: string | null | undefined) =>
      clearsNames ? '' : value === undefined ? undefined : (value ?? '');

    // QUI-1257: se valida antes de escribir para no dejar la edición a medias.
    if (dto.whatsapp_username !== undefined) {
      await assertStoreWhatsappUsernameFree(db, storeId, user.id, dto.whatsapp_username);
    }

    const updated = await db.users.update({
      where: { id: user.id },
      data: {
        first_name: nameUpdate(dto.first_name),
        last_name: nameUpdate(dto.last_name),
        legal_name:
          dto.legal_name !== undefined
            ? dto.legal_name?.trim() || null
            : dto.person_type === 'NATURAL' && user.person_type === 'JURIDICA'
              ? null
              : undefined,
        phone: this.normalizeOptionalString(dto.phone),
        document_number:
          nextDocumentNumber !== undefined ? nextDocumentNumber : undefined,
        document_type:
          dto.document_type !== undefined
            ? (normalizedDoc.type as any)
            : undefined,
        verification_digit:
          nextVerificationDigit !== undefined
            ? nextVerificationDigit
            : undefined,
        tax_regime:
          dto.tax_regime !== undefined
            ? (this.normalizeOptionalString(dto.tax_regime) as any)
            : undefined,
        person_type: shouldWritePersonType
          ? (this.normalizeOptionalString(derivedPersonType) as any)
          : undefined,
        fiscal_responsibilities:
          dto.fiscal_responsibilities !== undefined
            ? dto.fiscal_responsibilities
            : undefined,
        ciiu_code:
          dto.ciiu_code !== undefined
            ? this.normalizeOptionalString(dto.ciiu_code)
            : undefined,
        is_withholding_agent:
          dto.is_withholding_agent !== undefined
            ? dto.is_withholding_agent
            : undefined,
        // Email opcional: si viene en el payload lo normalizamos (null cuando
        // queda vacío, sin placeholders). Si no viene (undefined) no se toca.
        email: effectiveEmail,
        // La columna no tiene @updatedAt: se marca a mano para que el listado
        // pueda ordenarse por el último cliente editado.
        updated_at: new Date(),
      },
      omit: CUSTOMER_PRIVATE_COLUMNS,
    });

    if (priceTierId !== undefined) {
      await db.store_users.update({
        where: { store_id_user_id: { store_id: storeId, user_id: user.id } },
        data: { price_tier_id: priceTierId },
      });
    }
    if (dto.whatsapp_username !== undefined) {
      await saveStoreWhatsappUsername(db, storeId, user.id, dto.whatsapp_username);
    }

    await this.recordCustomerConsent(
      storeId,
      user.id,
      dto,
      dto.consent_source ?? 'customer_form',
      tx,
    );

    // QUI-1256: dentro de la transacción del llamador (`tx`) la fila aún no es
    // visible; ahí avisa quien la confirma (edición masiva).
    if (
      !tx &&
      (dto.phone !== undefined ||
        dto.email !== undefined ||
        dto.whatsapp_username !== undefined)
    ) {
      this.announceContactChange(storeId, user.id);
    }

    const previousPriceTierId =
      (user as { price_tier_id?: number | null }).price_tier_id ??
      (user as { store_users?: Array<{ price_tier_id: number | null }> })
        .store_users?.[0]?.price_tier_id ??
      null;

    return {
      ...updated,
      price_tier_id:
        priceTierId !== undefined ? priceTierId : previousPriceTierId,
      ...(dto.whatsapp_username !== undefined
        ? { whatsapp_username: dto.whatsapp_username }
        : {}),
    };
  }

  async remove(storeId: number, id: number) {
    // Soft archive: `users` is referenced by 30+ tables (orders, sales_orders,
    // invoices, refunds, store_users, user_roles, addresses, etc.) and a hard
    // delete explodes with FK violations as soon as the customer has any
    // history. Archiving keeps the row for audit, accounting and order
    // history, and the existing `state: { not: archived }` filter in `findAll`
    // hides archived customers from admin list views. `findOne` still returns
    // archived rows so admins can view, edit or restore them. This mirrors the
    // pattern in `org-suppliers.service.ts:343` and `org-users.service.ts:432`.
    const user = await this.findOne(storeId, id);

    if (user.state === user_state_enum.archived) {
      return user;
    }

    const archived = await this.prisma.users.update({
      where: { id: user.id },
      data: {
        state: user_state_enum.archived,
        updated_at: new Date(),
      },
      omit: CUSTOMER_PRIVATE_COLUMNS,
    });
    await recordArchive(this.prisma, {
      action: 'CUSTOMER_ARCHIVE',
      resource: 'customers',
      resourceId: user.id,
      storeId,
    });
    return archived;
  }

  /**
   * Cliente con ese documento. Con `onlyStoreId` solo cuenta esa tienda: es la
   * regla de QUI-1265 (la cédula es única por tienda, no por organización) y
   * la que deben usar las búsquedas y validaciones de una tienda.
   */
  async findByDocumentInOrganization(
    organizationId: number,
    documentNumber: string,
    documentType?: string,
    /** Solo clientes enlazados a esta tienda. */
    onlyStoreId?: number,
    /**
     * Cliente al que se le va a poner el documento: se excluye, y se miran
     * también sus otras tiendas. Su ficha es una sola, así que el documento no
     * puede quedar repetido en ninguna de ellas.
     */
    forCustomerId?: number,
  ): Promise<any | null> {
    // Defensive normalization: callers may pass raw user input (POS lookup,
    // legacy clients, etc.). Stored values are normalized, so we must look
    // them up by the same canonical form.
    const normalized = this.normalizeDocument({
      type: documentType ?? null,
      number: documentNumber ?? null,
    });

    if (!normalized.number) {
      return null;
    }

    const where: any = {
      organization_id: organizationId,
      document_number: { equals: normalized.number, mode: 'insensitive' },
      // Treat archived customers as "no longer exists" for create-time dedup
      // so an admin can re-create a customer that was previously archived.
      state: { not: user_state_enum.archived },
      user_roles: {
        some: {
          roles: {
            name: 'customer',
          },
        },
      },
    };

    if (normalized.type) {
      where.document_type = normalized.type;
    }
    if (onlyStoreId) {
      where.store_users = {
        some: forCustomerId
          ? {
              OR: [
                { store_id: onlyStoreId },
                { store: { store_users: { some: { user_id: forCustomerId } } } },
              ],
            }
          : { store_id: onlyStoreId },
      };
    }
    if (forCustomerId) where.id = { not: forCustomerId };

    const user = await this.prisma.users.findFirst({
      where,
      omit: CUSTOMER_PRIVATE_COLUMNS,
      include: {
        user_roles: true,
        // Con tienda, solo su membresía: es también lo que `documentConflict`
        // mira para saber si el dueño del documento está en ella.
        store_users: onlyStoreId ? { where: { store_id: onlyStoreId } } : true,
        addresses: customerAddressesInclude(onlyStoreId),
      },
    });
    return user ? withBillingAddress(user) : null;
  }

  /** ¿La ficha de este cliente tiene exactamente ese tipo y número? */
  async customerHasDocument(
    customerId: number,
    documentType: string,
    documentNumber: string,
  ): Promise<boolean> {
    const doc = this.normalizeDocument({
      type: documentType,
      number: documentNumber,
    });
    if (!doc.type || !doc.number) return false;
    const customer = await this.prisma.users.findFirst({
      where: { id: customerId },
      select: { document_type: true, document_number: true },
    });
    const own = this.normalizeDocument({
      type: customer?.document_type ?? null,
      number: customer?.document_number ?? null,
    });
    return own.type === doc.type && own.number === doc.number;
  }

  private documentConflictMessage(owner: {
    id: number;
    first_name?: string | null;
    last_name?: string | null;
    legal_name?: string | null;
  }): string {
    const name = customerVisibleName(owner);
    return `Ya existe un cliente con este documento en esta tienda: ${name}`;
  }

  /**
   * 409 por documento repetido al editar o agregar un cliente. Si quien lo
   * tiene está en otra tienda que este cliente también usa, se nombra la
   * tienda y no la persona.
   */
  async documentConflict(
    storeId: number,
    customerId: number,
    owner: any,
  ): Promise<VendixHttpException> {
    const inStore = (owner.store_users ?? []).some(
      (link: { store_id: number }) => link.store_id === storeId,
    );
    if (inStore) {
      return new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        this.documentConflictMessage(owner),
        { kind: 'document', existing_customer_id: owner.id },
      );
    }
    const shared = await this.prisma.stores.findFirst({
      where: {
        AND: [
          { store_users: { some: { user_id: owner.id } } },
          { store_users: { some: { user_id: customerId } } },
        ],
      },
      select: { name: true },
    });
    return new VendixHttpException(
      ErrorCodes.SYS_CONFLICT_001,
      `Este cliente también es de la tienda «${shared?.name ?? 'otra tienda'}», donde otro cliente ya tiene este documento`,
      { kind: 'document' },
    );
  }

  /** 409 si el documento de este cliente ya lo tiene otro en la tienda. */
  private async linkDocumentConflict(
    storeId: number,
    customer: {
      id: number;
      organization_id: number | null;
      document_type: string | null;
      document_number: string | null;
    },
  ): Promise<VendixHttpException | null> {
    if (
      !customer.organization_id ||
      !customer.document_number ||
      !customer.document_type
    ) {
      return null;
    }
    const owner = await this.findByDocumentInOrganization(
      customer.organization_id,
      customer.document_number,
      customer.document_type,
      storeId,
      customer.id,
    );
    return owner && owner.id !== customer.id
      ? this.documentConflict(storeId, customer.id, owner)
      : null;
  }

  /**
   * QUI-1265: motivo por el que un cliente de otra tienda no se puede agregar
   * a esta (su documento ya es de otro cliente de aquí); `null` si se puede o
   * si ya está en la tienda. Si no es un cliente de la organización, lo dice.
   * Consultar antes de `linkCustomerToStore`.
   */
  async findStoreLinkConflict(
    customerId: number,
    storeId: number,
  ): Promise<VendixHttpException | null> {
    const customer = await this.prisma.users.findFirst({
      where: linkableCustomerWhere(customerId, storeId),
      select: {
        id: true,
        organization_id: true,
        document_type: true,
        document_number: true,
        store_users: { where: { store_id: storeId }, select: { id: true } },
      },
    });
    if (!customer) return customerNotInOrganization();
    if (customer.store_users.length > 0) return null;
    return this.linkDocumentConflict(storeId, customer);
  }

  /**
   * Organización de una tienda para `upsert_customer`. `stores` NO está
   * scopeado: el filtro por id es obligatorio y va escrito a mano, igual que
   * lo hacía la tool antes del paso 15. Lectura pura.
   */
  async findOrganizationIdByStoreForAgent(
    storeId: number,
  ): Promise<number | null> {
    const store = await this.prisma.stores.findFirst({
      where: { id: storeId },
      select: { organization_id: true },
    });
    return store?.organization_id ?? null;
  }

  /**
   * Conflicto de correo para `upsert_customer` (réplica de lectura de la
   * unicidad que `update`/`create` exigen). `users` NO está scopeado, así que
   * el filtro `organization_id` va escrito a mano; `excludeUserId` excluye al
   * cliente que se está editando. Tolera correos históricos con mayúsculas.
   */
  async findUserByEmailInOrganizationForAgent(
    email: string,
    organizationId: number,
    excludeUserId?: number | null,
  ): Promise<any> {
    return this.prisma.users.findFirst({
      where: {
        email: emailEquals(email),
        organization_id: organizationId,
        ...(excludeUserId ? { NOT: { id: excludeUserId } } : {}),
      },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        user_roles: {
          where: { roles: { name: 'customer' } },
          select: { id: true },
        },
        store_users: { select: { store_id: true } },
      },
    });
  }

  /** 404 si no es un cliente de esta tienda. `detail` personaliza el mensaje. */
  async assertStoreCustomer(
    storeId: number,
    customerId: number,
    detail?: string,
  ): Promise<void> {
    const customer = await this.prisma.users.findFirst({
      where: {
        id: customerId,
        store_users: { some: { store_id: storeId } },
        user_roles: { some: { roles: { name: 'customer' } } },
      },
      select: { id: true },
    });
    if (!customer) throw new VendixHttpException(ErrorCodes.CUST_FIND_001, detail);
  }

  /** Enlaza a un cliente de la organización de la tienda; si no lo es, 404. */
  async linkCustomerToStore(userId: number, storeId: number): Promise<void> {
    const customer = await this.prisma.users.findFirst({
      where: linkableCustomerWhere(userId, storeId),
      select: { id: true },
    });
    if (!customer) throw customerNotInOrganization();

    const existing = await this.prisma.store_users.findFirst({
      where: {
        user_id: userId,
        store_id: storeId,
      },
    });

    if (!existing) {
      await this.prisma.store_users.create({
        data: {
          user_id: userId,
          store_id: storeId,
        },
      });
      this.announceContactChange(storeId, userId);
    }
  }

  /**
   * QUI-1256: avisa que el teléfono o el correo del cliente cambió, o que un
   * cliente de la organización entró a esta tienda, para que la Bandeja vincule
   * sus conversaciones sin cliente. Llamar siempre con la escritura confirmada.
   */
  announceContactChange(storeId: number, customerId: number): void {
    const event: CustomerContactChangedEvent = {
      store_id: storeId,
      customer_id: customerId,
    };
    this.eventEmitter.emit(CUSTOMER_CONTACT_CHANGED, event);
  }

  /**
   * Claim a pre-existing customer account for a store.
   *
   * Used when a customer was created in the POS / backoffice ("customers"
   * module) — state stays at pending_verification with a temp password
   * they don't know — and later tries to sign up on the ecommerce.
   * Instead of returning a generic 409, the register endpoint detects the
   * existing user, returns CUSTOMER_ALREADY_EXISTS_CLAIMABLE, and the
   * password-reset flow calls this method to:
   *   1. Link the user to the new store (linkCustomerToStore, idempotent)
   *   2. Activate the user (state active + email_verified true)
   *
   * Safe to call repeatedly — both sub-operations are idempotent.
   */
  async claimCustomerAccount(
    userId: number,
    storeId: number,
  ): Promise<{ activated: boolean }> {
    await this.linkCustomerToStore(userId, storeId);

    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      select: { state: true, email_verified: true },
    });

    let activated = false;
    // Do NOT re-activate an archived customer. An archived customer is gone
    // for purposes of "this store"; restoring them must be an explicit admin
    // action, not a side effect of the password-reset claim flow.
    if (
      user &&
      user.state !== user_state_enum.archived &&
      (user.state !== 'active' || !user.email_verified)
    ) {
      await this.prisma.users.update({
        where: { id: userId },
        data: {
          state: 'active',
          email_verified: true,
        },
      });
      activated = true;
    }

    return { activated };
  }

  async getStats(storeId: number) {
    try {
      // Get current month start date
      const now = new Date();
      const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);

      // Get all customers for the store
      const where = {
        store_users: {
          some: {
            store_id: storeId,
          },
        },
        user_roles: {
          some: {
            roles: {
              name: 'customer',
            },
          },
        },
        // Mirror findAll: archived customers do not count toward totals,
        // "this month" or "active" stats.
        state: { not: user_state_enum.archived },
      };

      const [totalCustomers, newCustomersThisMonth] = await Promise.all([
        // Total customers count
        this.prisma.users.count({ where }),

        // New customers this month
        this.prisma.users.count({
          where: {
            ...where,
            created_at: {
              gte: currentMonthStart,
            },
          },
        }),
      ]);

      // Calculate active customers (customers who have made at least one order)
      const activeCustomers = await this.prisma.users.count({
        where: {
          ...where,
          orders: {
            some: {
              store_id: storeId,
            },
          },
        },
      });

      // Calculate total revenue from all customer orders
      const revenueResult = await this.prisma.orders.aggregate({
        where: {
          store_id: storeId,
          state: 'finished',
          customer_id: {
            not: null,
          },
        },
        _sum: {
          grand_total: true,
        },
      });

      const totalRevenue = revenueResult._sum.grand_total || 0;

      return {
        total_customers: totalCustomers,
        active_customers: activeCustomers,
        new_customers_this_month: newCustomersThisMonth,
        total_revenue: totalRevenue,
      };
    } catch (error) {
      throw new VendixHttpException(
        ErrorCodes.SYS_INTERNAL_001,
        'Error calculating customer stats',
      );
    }
  }
}
