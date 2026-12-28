import { randomBytes } from 'node:crypto';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { NoticeSourceStatus } from '../contracts/notice-source.contract';
import { PAYMENT_MAILBOX_PREFIX, SIGNER_PENDING_BANKS } from '../payment-validation.types';
import type { SourceAccounts } from '../services/recipient-account.util';

/** Un correo que avisa, como lo ve UNA tienda. */
export interface StoreSource {
  id: number;
  organization_id: number;
  scope: 'store' | 'organization';
  store_id: number | null;
  name: string;
  email: string | null;
  status: NoticeSourceStatus;
  is_primary: boolean;
  mailbox_local_part: string;
  mailbox_domain: string;
  mailbox_rotated_at: Date | null;
  confirmed_at: Date | null;
  last_notice_at: Date | null;
  gmail_code_encrypted: string | null;
  gmail_code_received_at: Date | null;
  gmail_code_expires_at: Date | null;
  connection_guide: unknown;
  /** Tiendas que atiende. Si es de la organización, solo las activas: una desactivada no vota ni recibe. */
  store_ids: number[];
  /** Todas las que tiene puestas, también las desactivadas. */
  linked_store_ids: number[];
  account_ids: number[];
}

export const SOURCE_RELATIONS = {
  stores: { select: { store_id: true, store: { select: { is_active: true } } }, orderBy: { store_id: 'asc' } },
  accounts: { select: { bank_account_id: true }, orderBy: { id: 'asc' } },
} as const;

type SourceRow = Omit<StoreSource, 'store_ids' | 'linked_store_ids' | 'account_ids'> & {
  stores?: Array<{ store_id: number; store?: { is_active: boolean } }>;
  accounts?: Array<{ bank_account_id: number }>;
};

export function toStoreSource({ stores, accounts, ...row }: SourceRow): StoreSource {
  const links = stores ?? [];
  const serving = row.scope === 'organization' ? links.filter((link) => link.store?.is_active !== false) : links;
  return {
    ...row,
    store_ids: serving.map((link) => link.store_id),
    linked_store_ids: links.map((link) => link.store_id),
    account_ids: (accounts ?? []).map((link) => link.bank_account_id),
  };
}

/** El cliente de la tienda o una transacción. */
export type SourceDb = Pick<StorePrismaService, 'payment_notice_source_stores'>;

/**
 * Todos los correos que sirven a la tienda, también los quitados. Se leen por
 * `payment_notice_source_stores`, que lleva `store_id`: así nunca sale uno de
 * otra tienda.
 */
export const storeSources = (db: SourceDb, storeId: number): Promise<StoreSource[]> => readSources(db, storeId);

/** Los de varias tiendas. `db` va sin alcance: quien llama ya sabe que son de un mismo correo. */
const sourcesOfStores = (db: unknown, storeIds: number[]): Promise<StoreSource[]> => readSources(db as SourceDb, { in: storeIds });

async function readSources(db: SourceDb, storeId: number | { in: number[] }): Promise<StoreSource[]> {
  const rows = (await db.payment_notice_source_stores.findMany({
    where: { store_id: storeId },
    include: { source: { include: SOURCE_RELATIONS } },
    orderBy: { source_id: 'asc' },
  })) as Array<{ source: SourceRow }>;
  return rows.map(({ source }) => toStoreSource(source));
}

export const isListed = (source: Pick<StoreSource, 'status'>) => source.status !== 'removed';

/** El correo de una petición que no dice cuál: el primero de la tienda; si no tiene, el de la organización. */
export function defaultSource(sources: StoreSource[]): StoreSource | null {
  const listed = sources.filter(isListed);
  return listed.find((source) => source.scope === 'store') ?? listed[0] ?? null;
}

/** El correo pedido. 404 si no sirve a la tienda o ya se quitó. */
export function pickSource(sources: StoreSource[], id?: number | null): StoreSource | null {
  if (id == null) return defaultSource(sources);
  const found = sources.find((source) => source.id === id && isListed(source));
  if (!found) throw new VendixHttpException(ErrorCodes.PAYVAL_SOURCE_NOT_FOUND);
  return found;
}

/**
 * Los avisos que entraron por un correo. Los que llegaron antes de tener varios
 * no lo dicen: son del primero de la tienda.
 */
export function noticesOf(source: Pick<StoreSource, 'id' | 'is_primary'>): Record<string, unknown> {
  return source.is_primary ? { OR: [{ source_id: source.id }, { source_id: null }] } : { source_id: source.id };
}

/**
 * Las cuentas de un correo y las que avisan a los demás. `sources` son los de la
 * tienda actual; si el correo atiende a varias, se leen también los de las otras.
 * Un correo que no es de la tienda no tiene ninguna. Las de uno quitado siguen
 * siendo de otro: quitarlo no puede volver dudosas las de los que quedan.
 */
export async function sourceAccounts(
  prisma: Pick<StorePrismaService, 'withoutScope'>,
  sources: StoreSource[],
  id: number,
): Promise<SourceAccounts> {
  const source = sources.find((each) => each.id === id);
  const storeIds = source?.linked_store_ids ?? [];
  const all = storeIds.length > 1 ? await sourcesOfStores(prisma.withoutScope(), storeIds) : sources;
  return {
    own: source?.account_ids ?? [],
    others: all.filter((each) => each.id !== id).flatMap((each) => each.account_ids),
    store_ids: storeIds,
  };
}

export function newMailboxLocalPart(): string {
  return `${PAYMENT_MAILBOX_PREFIX}${randomBytes(16).toString('hex')}`;
}

/** Cambios de la configuración o de los correos de una tienda van en fila. */
export async function lockAssistant(
  tx: { $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown> },
  storeId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payment_assistant_settings:${storeId}`}))`;
}

/** Los datos de conexión de la configuración de antes, con el nombre que tienen en el correo. */
const MAIL_FIELDS: Record<string, string> = {
  mailbox_local_part: 'mailbox_local_part',
  mailbox_domain: 'mailbox_domain',
  mailbox_rotated_at: 'mailbox_rotated_at',
  authorized_forwarder_email: 'email',
  gmail_code_encrypted: 'gmail_code_encrypted',
  gmail_code_received_at: 'gmail_code_received_at',
  gmail_code_expires_at: 'gmail_code_expires_at',
  connection_guide: 'connection_guide',
};

/** Separa lo que es de un correo de lo que es de toda la tienda. */
export function splitMailFields(data: Record<string, unknown>): {
  mail: Record<string, unknown>;
  general: Record<string, unknown>;
} {
  const mail: Record<string, unknown> = {};
  const general: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (MAIL_FIELDS[key]) mail[MAIL_FIELDS[key]] = value;
    else general[key] = value;
  }
  return { mail, general };
}

/** El correo con los nombres de la configuración de antes. */
export function asSettingsFields(source: StoreSource): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(MAIL_FIELDS).map(([old, name]) => [old, (source as unknown as Record<string, unknown>)[name] ?? null]),
  );
}

interface PrimaryDb {
  payment_notice_sources: { create(args: unknown): Promise<SourceRow> };
  bank_payment_notices: { findFirst(args: unknown): Promise<{ received_at: Date } | null> };
}

/** «Correo principal»: la conexión que estaba en la configuración de la tienda, tal cual. */
export async function createPrimarySource(
  tx: PrimaryDb,
  args: { storeId: number; organizationId: number; settings: Record<string, any>; accountIds: number[]; isFirst: boolean },
): Promise<StoreSource> {
  const { settings } = args;
  // `last_notice_at` de antes también cambiaba con avisos sin comprobar: no prueba la conexión.
  const authentic =
    args.isFirst && settings.authorized_forwarder_email && settings.last_notice_at
      ? await tx.bank_payment_notices.findFirst({
          where: {
            store_id: args.storeId,
            forwarder_authorized: true,
            OR: [{ signature_verified: true }, { bank: { in: SIGNER_PENDING_BANKS } }],
          },
          orderBy: { received_at: 'desc' },
          select: { received_at: true },
        })
      : null;
  const confirmed = authentic?.received_at ?? null;
  const row = await tx.payment_notice_sources.create({
    data: {
      organization_id: args.organizationId,
      scope: 'store',
      store_id: args.storeId,
      name: 'Correo principal',
      email: settings.authorized_forwarder_email ?? null,
      status: confirmed ? 'active' : 'pending',
      is_primary: args.isFirst,
      mailbox_local_part: settings.mailbox_local_part,
      mailbox_domain: settings.mailbox_domain,
      mailbox_rotated_at: settings.mailbox_rotated_at ?? null,
      confirmed_at: confirmed,
      last_notice_at: confirmed,
      gmail_code_encrypted: settings.gmail_code_encrypted ?? null,
      gmail_code_received_at: settings.gmail_code_received_at ?? null,
      gmail_code_expires_at: settings.gmail_code_expires_at ?? null,
      ...(settings.connection_guide ? { connection_guide: settings.connection_guide } : {}),
      stores: { create: [{ store_id: args.storeId }] },
      accounts: { create: args.accountIds.map((bank_account_id) => ({ bank_account_id })) },
    },
    include: SOURCE_RELATIONS,
  });
  return toStoreSource(row);
}

/**
 * Cuentas que cruza la tienda después de cambiar las de un correo: las nuevas,
 * más las que ya cruzaba, menos las que solo avisaban a este correo.
 */
export function mergedDestinationIds(
  stored: number[],
  before: number[],
  after: number[],
  otherSources: StoreSource[],
): number[] {
  const others = new Set(otherSources.filter(isListed).flatMap((source) => source.account_ids));
  const kept = stored.filter((id) => !before.includes(id) || others.has(id));
  return [...new Set([...kept, ...after])];
}

/** Guarda las cuentas que cruza la tienda. */
export async function saveDestinationIds(tx: any, storeId: number, settingsId: number, ids: number[]): Promise<void> {
  await tx.payment_assistant_destination_accounts.deleteMany({ where: { store_id: storeId, settings_id: settingsId } });
  if (!ids.length) return;
  await tx.payment_assistant_destination_accounts.createMany({
    data: ids.map((bank_account_id) => ({ store_id: storeId, settings_id: settingsId, bank_account_id })),
  });
}

/**
 * Un correo está una sola vez en la lista de cada tienda: con dos direcciones,
 * todo le llegaría repetido. Si está en otra tienda, dice en cuál: en la lista de
 * `currentStoreId` no se ve.
 */
export async function assertEmailFreeIn(
  tx: any,
  sourceId: number | null,
  email: string,
  storeIds: number[],
  currentStoreId: number,
): Promise<void> {
  const linkIn = (store_id: number | { in: number[] }): Promise<{ store_id: number; store: { name: string } } | null> =>
    tx.payment_notice_source_stores.findFirst({
      where: {
        store_id,
        source: {
          ...(sourceId != null ? { id: { not: sourceId } } : {}),
          email: { equals: email, mode: 'insensitive' },
          status: { not: 'removed' },
        },
      },
      select: { store_id: true, store: { select: { name: true } } },
    });
  const taken = await linkIn({ in: storeIds });
  if (!taken) return;
  if (taken.store_id === currentStoreId || (await linkIn(currentStoreId))) {
    throw new VendixHttpException(ErrorCodes.PAYVAL_SOURCE_EMAIL_TAKEN);
  }
  throw new VendixHttpException(
    ErrorCodes.PAYVAL_SOURCE_EMAIL_TAKEN,
    `Ese correo ya está conectado en la tienda «${taken.store.name}». Quítalo primero allá y vuelve a intentarlo aquí.`,
  );
}

/** Cambia las cuentas de un correo. */
export async function saveSourceAccounts(tx: any, sourceId: number, ids: number[]): Promise<void> {
  await tx.payment_notice_source_accounts.deleteMany({ where: { source_id: sourceId, bank_account_id: { notIn: ids } } });
  if (!ids.length) return;
  await tx.payment_notice_source_accounts.createMany({
    data: ids.map((bank_account_id) => ({ source_id: sourceId, bank_account_id })),
    skipDuplicates: true,
  });
}
