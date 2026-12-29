import { Prisma, user_state_enum } from '@prisma/client';
import { NON_PURCHASE_ORDER_STATES } from './customers.service';
import { OPEN_RECEIVABLE_STATUSES } from './crm/shared/open-receivables';
import { pendingBalanceOrderWhere } from '../orders/shared/pending-balance.util';
import { storeAddressWhere } from './store-address-where';
import {
  WITHOUT_FILTER_VALUE,
  type BulkCustomerFilters,
  type MissingContactField,
} from './dto/bulk-edit-customers.dto';

type Where = Prisma.usersWhereInput;
type InstantRange = { gte?: Date; lte?: Date };

/** Tipos de dirección que el panel usa para ciudad/departamento. */
export const LIST_ADDRESS_TYPES = ['billing', 'shipping'] as const;

/** Nombre del rol que identifica a un cliente de la tienda. */
export const CUSTOMER_ROLE_NAME = 'customer';

/** Compras del cliente en la tienda: las mismas que cuenta su ficha (QUI-808). */
export const purchaseWhere = (storeId: number): Prisma.ordersWhereInput => ({
  store_id: storeId,
  state: { notIn: NON_PURCHASE_ORDER_STATES },
});

/**
 * Debe dinero en esta tienda: una cuenta por cobrar abierta, una compra «Sin
 * pagar» (la misma definición del filtro de órdenes, QUI-1314) o un plan separé
 * con saldo (lo que ese módulo suma como por cobrar). Lo usan el filtro y el
 * aviso al desactivar, para que nunca digan cosas distintas.
 */
export const debtWhere = (storeId: number): Where => ({
  OR: [
    {
      accounts_receivable_as_customer: {
        some: {
          store_id: storeId,
          status: { in: OPEN_RECEIVABLE_STATUSES },
          balance: { gt: 0 },
        },
      },
    },
    {
      orders: {
        some: { AND: [purchaseWhere(storeId), pendingBalanceOrderWhere()] },
      },
    },
    {
      layaway_plans_as_customer: {
        some: {
          store_id: storeId,
          state: { in: ['active', 'overdue'] },
          remaining_amount: { gt: 0 },
        },
      },
    },
  ],
});

/**
 * Tiene saldo a favor: plata en su billetera de esta tienda, o un sobrante de
 * pago en línea «Por conciliar». Este último vive en el pago, así que quien
 * llama trae ya resueltos esos clientes.
 */
export const creditWhere = (
  storeId: number,
  surplusCustomerIds: number[] = [],
): Where => {
  const wallet: Where = {
    wallets: { some: { store_id: storeId, balance: { gt: 0 } } },
  };
  return surplusCustomerIds.length
    ? { OR: [wallet, { id: { in: surplusCustomerIds } }] }
    : wallet;
};

/** Lo que el servicio resuelve antes, porque necesita consultar la base. */
export interface ResolvedFilterRanges {
  created?: InstantRange;
  last_purchase?: InstantRange;
  /** Clientes por monto comprado: solo estos, o todos menos estos. */
  spent?: { in: number[] } | { notIn: number[] };
  /** Clientes con sobrante de pago en línea «Por conciliar». */
  surplus_customers?: number[];
}

/**
 * Condiciones del panel masivo (QUI-1411). Es la única traducción de los
 * filtros: la usan el listado y «Seleccionar los N del filtro», así que los dos
 * toman exactamente a los mismos clientes.
 */
export function bulkCustomerFilterWhere(
  storeId: number,
  filters: BulkCustomerFilters,
  resolved: ResolvedFilterRanges = {},
): Where[] {
  const and: Where[] = [
    // El scope de tienda y el rol NO son opcionales: sin ellos el panel podría
    // listar usuarios de otra tienda o personal de la propia.
    { store_users: { some: { store_id: storeId } } },
    { user_roles: { some: { roles: { name: CUSTOMER_ROLE_NAME } } } },
    { state: { not: user_state_enum.archived } },
  ];
  const add = (where: Where | undefined) => {
    if (where) and.push(where);
  };

  if (filters.state?.length) {
    add({ state: { in: filters.state as user_state_enum[] } });
  }

  const search = filters.search?.trim();
  if (search) {
    const contains = { contains: search, mode: 'insensitive' as const };
    add({
      OR: [
        { first_name: contains },
        { last_name: contains },
        { legal_name: contains },
        { email: contains },
        { document_number: contains },
        { phone: contains },
      ],
    });
  }

  // Etiquetas. El scope de tienda es explícito: una etiqueta de otra tienda
  // nunca coincide aunque el id exista.
  if (filters.tag_ids?.length) {
    const tagged = (ids: number[]): Where => ({
      crm_customer_tags: { some: { store_id: storeId, tag_id: { in: ids } } },
    });
    if (filters.tag_match === 'all') {
      filters.tag_ids.forEach((id) => add(tagged([id])));
    } else {
      add(tagged(filters.tag_ids));
    }
  }

  // Segmentos, ya resueltos a ids por el controlador. `in: []` no devuelve a
  // nadie, que es lo que se quiere con un segmento vacío.
  if (filters.customer_ids !== undefined) {
    add({ id: { in: filters.customer_ids } });
  }
  // Lectura acotada por id (fichas de los seleccionados).
  if (filters.ids?.length) add({ id: { in: filters.ids } });

  if (filters.price_tier_id?.length || filters.without_price_tier) {
    const tiers: Prisma.store_usersWhereInput[] = [];
    if (filters.price_tier_id?.length) {
      tiers.push({ price_tier_id: { in: filters.price_tier_id } });
    }
    if (filters.without_price_tier) tiers.push({ price_tier_id: null });
    add({ store_users: { some: { store_id: storeId, OR: tiers } } });
  }

  const at = (match: Prisma.addressesWhereInput[]): Where => ({
    addresses: {
      some: {
        type: { in: [...LIST_ADDRESS_TYPES] },
        ...storeAddressWhere(storeId),
        AND: [{ OR: match }],
      },
    },
  });
  if (filters.city?.length) {
    const cities = filters.city.map((city) => ({ city: sameText(city) }));
    if (filters.city_match === 'all') cities.forEach((city) => add(at([city])));
    else add(at(cities));
  }
  if (filters.state_province?.length) {
    add(
      at(
        filters.state_province.map((name) => ({
          state_province: sameText(name),
        })),
      ),
    );
  }

  if (resolved.created) add({ created_at: resolved.created });

  add(oneOfOrEmpty('person_type', filters.person_type));
  add(oneOfOrEmpty('tax_regime', filters.tax_regime));
  add(oneOfOrEmpty('document_type', filters.document_type));

  if (filters.source?.length) {
    const sources = filters.source.filter((v) => v !== WITHOUT_FILTER_VALUE);
    const options: Prisma.store_usersWhereInput[] = [];
    if (sources.length) options.push({ crm_source: { in: sources } });
    if (sources.length < filters.source.length) {
      options.push({ crm_source: null });
    }
    add({ store_users: { some: { store_id: storeId, OR: options } } });
  }

  if (filters.missing?.length) {
    const missing = filters.missing.map(
      (field) => MISSING_WHERE[field as MissingContactField],
    );
    if (filters.missing_match === 'all') missing.forEach(add);
    else add({ OR: missing });
  }

  // Última compra: hay una en el rango y ninguna posterior a «hasta».
  if (resolved.last_purchase) {
    const { lte } = resolved.last_purchase;
    add({
      orders: {
        some: { ...purchaseWhere(storeId), created_at: resolved.last_purchase },
        ...(lte && {
          none: { ...purchaseWhere(storeId), created_at: { gt: lte } },
        }),
      },
    });
  }
  if (filters.has_purchases !== undefined) {
    add({
      orders: filters.has_purchases
        ? { some: purchaseWhere(storeId) }
        : { none: purchaseWhere(storeId) },
    });
  }
  if (resolved.spent) add({ id: resolved.spent });

  if (filters.has_debt !== undefined) {
    add(filters.has_debt ? debtWhere(storeId) : { NOT: debtWhere(storeId) });
  }
  if (filters.has_credit !== undefined) {
    const credit = creditWhere(storeId, resolved.surplus_customers);
    add(filters.has_credit ? credit : { NOT: credit });
  }

  return and;
}

const sameText = (value: string) => ({
  equals: value.trim(),
  mode: 'insensitive' as const,
});

/**
 * Correos de relleno de los clientes creados sin correo (importación de
 * miembros, fila de clientes): los mismos que `membership-access` trata así.
 */
const PLACEHOLDER_EMAIL_DOMAINS = ['@noemail.local', '@placeholder.vendix.com'];

const MISSING_WHERE: Record<MissingContactField, Where> = {
  email: {
    OR: [
      { email: null },
      { email: '' },
      ...PLACEHOLDER_EMAIL_DOMAINS.map((domain) => ({
        email: { endsWith: domain, mode: 'insensitive' as const },
      })),
    ],
  },
  phone: { OR: [{ phone: null }, { phone: '' }] },
  document: { OR: [{ document_number: null }, { document_number: '' }] },
};

/** Uno de estos valores; `none` = el dato está vacío. */
function oneOfOrEmpty(
  field: 'person_type' | 'tax_regime' | 'document_type',
  values: string[] | undefined,
): Where | undefined {
  if (!values?.length) return undefined;
  const chosen = values.filter((value) => value !== WITHOUT_FILTER_VALUE);
  const options: Where[] = [];
  if (chosen.length) options.push({ [field]: { in: chosen } });
  if (chosen.length < values.length) options.push({ [field]: null });
  return { OR: options };
}
