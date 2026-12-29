import { createHash } from 'node:crypto';
import { DUPLICATE_SOURCE_REASON } from '../contracts/notice-source.contract';
import { neverSendsAccount } from '../payment-validation.types';
import { noticeBankAgrees } from '../services/payment-scoring';
import type { StoreSource } from './notice-source.store';

/** Lo que se guarda de un aviso, sin la tienda ni el correo por el que entró. */
export interface NoticeData {
  status: 'unassigned' | 'untrusted';
  bank: string;
  amount: number | null;
  currency: string;
  occurred_at: Date | null;
  destination_account_last4: string | null;
  payer_name: string | null;
  payer_bank?: string;
  reference: string | null;
  parse_status: string;
  signature_method: string;
  signature_verified: boolean;
  signing_domain: string | null;
  forwarder_authorized: boolean;
  status_reason: string | null;
  unlisted_forwarder_email?: string;
  ses_message_id: string;
  raw_bucket: string | null;
  raw_key: string | null;
  raw_expires_at: Date | null;
  received_at: Date;
}

/**
 * Cuánto vale un aviso frente a otro del mismo pago: el auténtico manda; entre
 * dos sin comprobar, el que no llegó por un correo en pausa o quitado.
 */
const strength = ({ status, status_reason }: { status: string; status_reason: string | null }): number =>
  status !== 'untrusted' ? 2 : status_reason?.startsWith('source_') ? 0 : 1;

export const isStronger = (one: Pick<TwinRow, 'status' | 'status_reason'>, other: Pick<TwinRow, 'status' | 'status_reason'>): boolean =>
  strength(one) > strength(other);

const AUTHENTIC = { signature_verified: true, forwarder_authorized: true } as const;

export interface TwinRow {
  id: number;
  store_id: number;
  status: string;
  status_reason: string | null;
  bank: string | null;
  destination_account_last4: string | null;
  payer_name: string | null;
}

/** Lo que identifica de qué correo y de qué organización es un aviso. */
export type CopySource = Pick<
  StoreSource,
  'id' | 'is_primary' | 'scope' | 'organization_id' | 'store_id' | 'store_ids' | 'linked_store_ids' | 'account_ids'
>;

type PaymentFacts = Pick<TwinRow, 'destination_account_last4' | 'payer_name'>;

const sourceHash = (base: string, sourceId: number) => createHash('sha256').update(`source:${sourceId}\n${base}`).digest('hex');

/**
 * Huella de un correo. La del primero de una tienda es la de siempre; la de los
 * demás, y la de uno compartido, lleva su número, para que la copia quede
 * registrada y no se confunda con un reintento.
 */
export function contentHash(base: string, source: Pick<StoreSource, 'id' | 'is_primary' | 'scope'>): string {
  return source.is_primary && source.scope === 'store' ? base : sourceHash(base, source.id);
}

/** Las huellas que ese correo pudo dejar: el primero cambia la suya al compartirse. */
export function ownHashes(base: string, source: Pick<StoreSource, 'id' | 'is_primary'>): string[] {
  return source.is_primary ? sourceHashes(base, source.id) : [sourceHash(base, source.id)];
}

/** Todas las que pudo dejar, aunque ya no sea el primero de la tienda. Solo para buscar entre los avisos de ese correo. */
export const sourceHashes = (base: string, sourceId: number): string[] => [base, sourceHash(base, sourceId)];

const plain = (name: string) =>
  name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Los bancos recortan el nombre: «JUAN PEREZ» y «JUAN PEREZ GOMEZ» pueden ser la misma persona. */
function samePayer(a: string | null, b: string | null): boolean {
  if (!a || !b) return true;
  const [one, other] = [plain(a), plain(b)];
  return one.startsWith(other) || other.startsWith(one);
}

function sameAccount(twin: PaymentFacts, data: NoticeData): boolean {
  if (twin.destination_account_last4 === data.destination_account_last4) return true;
  // Nequi no dice la cuenta: por un correo se comprobó y por el otro no.
  return neverSendsAccount(data.bank) && (!twin.destination_account_last4 || !data.destination_account_last4);
}

/** Los datos leídos de los dos avisos no se contradicen. */
export const sameFacts = (twin: PaymentFacts, data: NoticeData): boolean =>
  sameAccount(twin, data) && samePayer(twin.payer_name, data.payer_name);

export const isReadable = (data: Pick<NoticeData, 'amount' | 'occurred_at'>): boolean => data.amount != null && !!data.occurred_at;

/** Todas las huellas que un mismo mensaje puede tener en la organización. */
export async function possibleHashes(db: any, organizationId: number, baseHash: string): Promise<string[]> {
  const sources: Array<{ id: number }> = await db.payment_notice_sources.findMany({
    where: { organization_id: organizationId },
    select: { id: true },
  });
  return [baseHash, ...sources.map(({ id }) => sourceHash(baseHash, id))];
}

/** Los avisos del mismo valor de la organización se deciden uno después del otro, lleguen al correo o tienda que lleguen. */
export async function lockPayment(
  tx: any,
  organizationId: number,
  data: Pick<NoticeData, 'bank' | 'amount'>,
  baseHash: string,
): Promise<void> {
  const key = `payment_notice:${organizationId}:${data.bank}:${data.amount ?? baseHash}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}

/**
 * Tiendas ajenas al correo donde el mismo aviso sería el mismo dinero. Con la
 * cuenta leída en los dos basta que coincida; si alguno no la dice (Nequi), la
 * otra tienda tiene que ver una cuenta que avise a este correo.
 */
export async function reachesSameMoney(
  db: any,
  source: CopySource,
  data: NoticeData,
  candidates: Array<{ store_ids: number[]; destination_account_last4: string | null }>,
): Promise<boolean[]> {
  const certain = candidates.map(
    (other) =>
      (!!data.destination_account_last4 && other.destination_account_last4 === data.destination_account_last4) ||
      other.store_ids.some((id) => source.linked_store_ids.includes(id)),
  );
  if (certain.every(Boolean)) return certain;
  const accounts: Array<{
    id: number; store_id: number | null; account_number: string; bank_name: string; bank_code: string | null;
    available_in_all_stores: boolean; store_assignments: Array<{ store_id: number }>;
  }> = await db.bank_accounts.findMany({
    where: { organization_id: source.organization_id },
    select: {
      id: true, store_id: true, account_number: true, bank_name: true, bank_code: true, available_in_all_stores: true,
      store_assignments: { select: { store_id: true } },
    },
  });
  const seenBy = (account: (typeof accounts)[number], storeIds: number[]) =>
    (account.store_id === null && account.available_in_all_stores) ||
    storeIds.some((id) => account.store_id === id || account.store_assignments.some((link) => link.store_id === id));
  const ofBank = accounts.filter((account) => noticeBankAgrees(data.bank, account.bank_name, account.bank_code) === true);
  const chosen = ofBank.filter((account) => source.account_ids.includes(account.id));
  const mine = chosen.length ? chosen : ofBank.filter((account) => seenBy(account, source.linked_store_ids));
  return candidates.map((other, index) => {
    if (certain[index]) return true;
    const last4 = data.destination_account_last4 ?? other.destination_account_last4;
    return mine.some(
      (account) => (!last4 || account.account_number.replace(/\D/g, '').endsWith(last4)) && seenBy(account, other.store_ids),
    );
  });
}

/**
 * El mismo pago, ya recibido por OTRO correo en cualquier tienda de la
 * organización. Un aviso tiene como mucho una copia por correo: dos
 * transferencias iguales de verdad, avisadas a dos correos, son dos avisos con
 * una copia cada uno. `db` va sin alcance de tienda.
 */
export async function findTwin(db: any, source: CopySource, data: NoticeData, baseHash: string): Promise<TwinRow | null> {
  const readable = isReadable(data);
  const trusted = data.status === 'unassigned';
  const stores: Array<{ id: number }> = await db.stores.findMany({
    where: { organization_id: source.organization_id },
    select: { id: true },
  });
  const rows: TwinRow[] = await db.bank_payment_notices.findMany({
    where: {
      store_id: { in: stores.map((store) => store.id) },
      ...(readable
        ? { bank: data.bank, amount: data.amount, occurred_at: data.occurred_at }
        : { content_hash: { in: await possibleHashes(db, source.organization_id, baseHash) } }),
      AND: [
        // `not` no trae los NULL. Para el primero, los de su tienda son suyos; los de otra tienda no.
        {
          OR: [
            { source_id: { not: source.id } },
            source.is_primary ? { source_id: null, store_id: { notIn: source.linked_store_ids } } : { source_id: null },
          ],
        },
        {
          OR: [
            { status: { in: ['unassigned', 'untrusted', 'assigned'] } },
            // Descartado a mano: su copia tampoco es dinero nuevo. Si no se pudo
            // comprobar, descartarlo no dice nada del auténtico que llega después.
            { status: 'discarded', status_reason: 'manual', ...(trusted ? AUTHENTIC : {}) },
          ],
        },
      ],
      // Una copia sin comprobar no ocupa el lugar de la auténtica.
      copies: {
        none: { source_id: source.id, ...(trusted ? AUTHENTIC : {}) },
      },
    },
    orderBy: { id: 'asc' },
    select: { id: true, store_id: true, status: true, status_reason: true, bank: true, destination_account_last4: true, payer_name: true },
  });
  // El mismo mensaje sin leer es el mismo pago, esté donde esté.
  if (!readable) return best(rows);
  const alike = rows.filter((twin) => sameFacts(twin, data));
  const same = await reachesSameMoney(db, source, data, alike.map((twin) => ({ ...twin, store_ids: [twin.store_id] })));
  return best(alike.filter((_, index) => same[index]));
}

const best = (twins: TwinRow[]): TwinRow | null => twins.find((twin) => twin.status !== 'untrusted') ?? twins[0] ?? null;

/** Guarda un aviso como copia de otro: queda registrado y no valida nada. */
export const asCopyOf = (id: number | null) => ({
  status: 'discarded',
  status_reason: DUPLICATE_SOURCE_REASON,
  duplicate_of_notice_id: id,
  discarded_at: new Date(),
});

export interface NoticeToSave {
  storeId: number;
  source: CopySource;
  data: NoticeData;
  baseHash: string;
  /** Huella con la que ya estaba guardado, si no se puede volver a calcular. */
  contentHash?: string;
}

const createNotice = (tx: any, { storeId, source, data, baseHash, contentHash: hash }: NoticeToSave, extra: Record<string, unknown> = {}): Promise<{ id: number }> =>
  tx.bank_payment_notices.create({
    data: { ...data, store_id: storeId, source_id: source.id, content_hash: hash ?? contentHash(baseHash, source), ...extra },
    select: { id: true },
  });

export const saveCopy = (tx: any, notice: NoticeToSave, originalId: number): Promise<{ id: number }> =>
  createNotice(tx, notice, asCopyOf(originalId));

/**
 * Guarda el aviso en la tienda. Si el mismo pago ya llegó por otro correo, solo
 * uno de los dos queda usable en toda la organización: el que más vale
 * (`isStronger`), o el primero. `original_id` es el usable. `tx` va sin alcance de tienda.
 */
export async function saveNotice(tx: any, notice: NoticeToSave): Promise<{ id: number; original_id: number }> {
  const { source, data, baseHash } = notice;
  await lockPayment(tx, source.organization_id, data, baseHash);
  const twin = await findTwin(tx, source, data, baseHash);
  if (twin && !isStronger(data, twin)) {
    return { id: (await saveCopy(tx, notice, twin.id)).id, original_id: twin.id };
  }
  const { id } = await createNotice(tx, notice);
  if (!twin) return { id, original_id: id };

  // Este vale más que el anterior: el usable es este.
  const demoted = await tx.bank_payment_notices.updateMany({
    where: { id: twin.id, store_id: twin.store_id, status: 'untrusted' },
    data: asCopyOf(id),
  });
  if (!demoted.count) {
    // Una persona alcanzó a usar el anterior.
    await tx.bank_payment_notices.update({ where: { id }, data: asCopyOf(twin.id) });
    return { id, original_id: twin.id };
  }
  await tx.bank_payment_notices.updateMany({
    where: { duplicate_of_notice_id: twin.id },
    data: { duplicate_of_notice_id: id },
  });
  return { id, original_id: id };
}
