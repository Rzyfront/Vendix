import { createHash } from 'node:crypto';
import { DUPLICATE_SOURCE_REASON } from '../contracts/notice-source.contract';
import { neverSendsAccount } from '../payment-validation.types';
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

interface TwinRow {
  id: number;
  status: string;
  bank: string | null;
  destination_account_last4: string | null;
  payer_name: string | null;
}

/**
 * Huella de un correo. La del primero es la de siempre; la de los demás lleva
 * su número, para que la copia quede registrada y no se confunda con un reintento.
 */
export function contentHash(base: string, source: Pick<StoreSource, 'id' | 'is_primary'>): string {
  return source.is_primary ? base : createHash('sha256').update(`source:${source.id}\n${base}`).digest('hex');
}

const plain = (name: string) =>
  name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Los bancos recortan el nombre: «JUAN PEREZ» y «JUAN PEREZ GOMEZ» pueden ser la misma persona. */
function samePayer(a: string | null, b: string | null): boolean {
  if (!a || !b) return true;
  const [one, other] = [plain(a), plain(b)];
  return one.startsWith(other) || other.startsWith(one);
}

function sameAccount(twin: TwinRow, data: NoticeData): boolean {
  if (twin.destination_account_last4 === data.destination_account_last4) return true;
  // Nequi no dice la cuenta: por un correo se comprobó y por el otro no.
  return neverSendsAccount(data.bank) && (!twin.destination_account_last4 || !data.destination_account_last4);
}

/**
 * El mismo pago, ya recibido por OTRO correo. Un aviso tiene como mucho una
 * copia por correo: dos transferencias iguales de verdad, avisadas a dos
 * correos, son dos avisos con una copia cada uno.
 */
export async function findTwin(
  db: any,
  storeId: number,
  source: Pick<StoreSource, 'id' | 'is_primary'>,
  data: NoticeData,
  hashes: string[],
): Promise<TwinRow | null> {
  const readable = data.amount != null && !!data.occurred_at;
  const trusted = data.status === 'unassigned';
  const rows: TwinRow[] = await db.bank_payment_notices.findMany({
    where: {
      store_id: storeId,
      ...(readable
        ? { bank: data.bank, amount: data.amount, occurred_at: data.occurred_at }
        : { content_hash: { in: hashes } }),
      AND: [
        // `not` no trae los NULL: para el primero, esos avisos son suyos.
        source.is_primary
          ? { source_id: { not: source.id } }
          : { OR: [{ source_id: null }, { source_id: { not: source.id } }] },
        {
          OR: [
            { status: { in: ['unassigned', 'untrusted', 'assigned'] } },
            // Descartado a mano: su copia tampoco es dinero nuevo.
            { status: 'discarded', status_reason: 'manual' },
          ],
        },
      ],
      // Una copia sin comprobar no ocupa el lugar de la auténtica.
      copies: {
        none: { source_id: source.id, ...(trusted ? { signature_verified: true, forwarder_authorized: true } : {}) },
      },
    },
    orderBy: { id: 'asc' },
    select: { id: true, status: true, bank: true, destination_account_last4: true, payer_name: true },
  });
  const twins = rows.filter((twin) => !readable || (sameAccount(twin, data) && samePayer(twin.payer_name, data.payer_name)));
  return twins.find((twin) => twin.status !== 'untrusted') ?? twins[0] ?? null;
}

/**
 * Guarda el aviso en la tienda. Si el mismo pago ya llegó por otro correo, solo
 * uno de los dos queda usable: el auténtico, o el primero. El candado por valor
 * hace que dos correos que llegan a la vez se decidan uno después del otro.
 */
export async function saveNotice(
  tx: any,
  args: { storeId: number; source: Pick<StoreSource, 'id' | 'is_primary'>; sources: StoreSource[]; data: NoticeData; baseHash: string },
): Promise<{ id: number; duplicate: boolean }> {
  const { storeId, source, data, baseHash } = args;
  const row = { ...data, store_id: storeId, source_id: source.id, content_hash: contentHash(baseHash, source) };
  const create = (extra: Record<string, unknown> = {}): Promise<{ id: number }> =>
    tx.bank_payment_notices.create({ data: { ...row, ...extra }, select: { id: true } });
  const asCopyOf = (id: number) => ({
    status: 'discarded',
    status_reason: DUPLICATE_SOURCE_REASON,
    duplicate_of_notice_id: id,
    discarded_at: new Date(),
  });

  const lockKey = `payment_notice:${storeId}:${data.bank}:${data.amount ?? baseHash}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
  const hashes = [baseHash, ...args.sources.map((other) => contentHash(baseHash, other))];
  const twin = await findTwin(tx, storeId, source, data, hashes);
  if (!twin) return { id: (await create()).id, duplicate: false };
  if (twin.status !== 'untrusted' || data.status === 'untrusted') {
    return { id: (await create(asCopyOf(twin.id))).id, duplicate: true };
  }

  // Este sí se pudo comprobar y el anterior no: el usable es este.
  const { id } = await create();
  const demoted = await tx.bank_payment_notices.updateMany({
    where: { id: twin.id, store_id: storeId, status: 'untrusted' },
    data: asCopyOf(id),
  });
  if (!demoted.count) {
    // Una persona alcanzó a usar el anterior.
    await tx.bank_payment_notices.update({ where: { id }, data: asCopyOf(twin.id) });
    return { id, duplicate: true };
  }
  await tx.bank_payment_notices.updateMany({
    where: { store_id: storeId, duplicate_of_notice_id: twin.id },
    data: { duplicate_of_notice_id: id },
  });
  return { id, duplicate: false };
}
