import {
  contentHash,
  CopySource,
  findTwin,
  isReadable,
  lockPayment,
  NoticeData,
  NoticeToSave,
  possibleHashes,
  reachesSameMoney,
  sameFacts,
  saveCopy,
  saveNotice,
} from './notice-copies';
import { SOURCE_RELATIONS, StoreSource, toStoreSource } from './notice-source.store';

export type HoldReason = 'no_sale' | 'several_stores' | 'several_accounts' | 'unreadable';

/** Lo que se guarda para poder registrar el aviso en la tienda elegida. */
export interface HeldNotice extends Omit<NoticeData, 'occurred_at' | 'raw_expires_at' | 'received_at'> {
  occurred_at: string | null;
  raw_expires_at: string | null;
  received_at: string;
  base_hash: string;
  recipient_proven: boolean;
  /** Solo en `status = duplicate`: el aviso en espera del que es copia. */
  copy_of?: number;
}

export interface Delivery {
  source: StoreSource;
  data: NoticeData;
  baseHash: string;
  recipientProven: boolean;
}

/** Un aviso en espera con el correo por el que entró. */
export interface HeldRow {
  id: number;
  source_id: number;
  status: string;
  notice: HeldNotice;
  delivery: Delivery;
}

export interface HeldTwin extends HeldRow {
  /** Los mismos pagos que llegaron después por otros correos. */
  copies: HeldRow[];
}

const WITH_SOURCE = { source: { include: SOURCE_RELATIONS } } as const;

const isTrusted = (notice: Pick<NoticeData, 'status'>) => notice.status === 'unassigned';

export function toHeldRow(row: any): HeldRow {
  const notice = row.notice as HeldNotice;
  const { base_hash, recipient_proven, copy_of: _copyOf, ...data } = notice;
  const date = (value: string | null) => (value ? new Date(value) : null);
  return {
    id: row.id,
    source_id: row.source_id,
    status: row.status,
    notice,
    delivery: {
      source: toStoreSource(row.source),
      baseHash: base_hash,
      recipientProven: recipient_proven,
      data: {
        ...data,
        occurred_at: date(data.occurred_at),
        raw_expires_at: date(data.raw_expires_at),
        received_at: new Date(data.received_at),
      },
    },
  };
}

export async function readHeld(db: any, id: number): Promise<HeldRow> {
  return toHeldRow(await db.payment_notice_holds.findUniqueOrThrow({ where: { id }, include: WITH_SOURCE }));
}

/** El mismo pago, que ya esperaba tienda por OTRO correo. Una copia por correo, igual que `findTwin`. */
export async function findHeldTwin(db: any, source: CopySource, data: NoticeData, baseHash: string): Promise<HeldTwin | null> {
  const readable = isReadable(data);
  const rows: HeldRow[] = (
    await db.payment_notice_holds.findMany({
      where: {
        organization_id: source.organization_id,
        status: { in: ['pending', 'discarded', 'duplicate'] },
        ...(readable
          ? { occurred_at: data.occurred_at }
          : { content_hash: { in: await possibleHashes(db, source.organization_id, baseHash) } }),
      },
      include: WITH_SOURCE,
      orderBy: { id: 'asc' },
    })
  ).map(toHeldRow);
  const alike: HeldTwin[] = rows
    .filter((row) => row.status !== 'duplicate' && row.source_id !== source.id)
    // Descartar uno que no se pudo comprobar no descarta el auténtico que llega después.
    .filter((row) => row.status !== 'discarded' || isTrusted(row.notice) || !isTrusted(data))
    .filter(
      ({ notice }) =>
        !readable || (notice.bank === data.bank && Number(notice.amount) === Number(data.amount) && sameFacts(notice, data)),
    )
    .map((row) => ({ ...row, copies: rows.filter((copy) => copy.status === 'duplicate' && copy.notice.copy_of === row.id) }))
    // Una copia sin comprobar no ocupa el lugar de la auténtica.
    .filter(
      ({ copies }) =>
        !copies.some(
          (copy) =>
            copy.source_id === source.id &&
            (!isTrusted(data) || (copy.notice.signature_verified && copy.notice.forwarder_authorized)),
        ),
    );
  const same = readable
    ? await reachesSameMoney(
        db,
        source,
        data,
        alike.map(({ notice, delivery }) => ({
          store_ids: delivery.source.linked_store_ids,
          destination_account_last4: notice.destination_account_last4,
        })),
      )
    : alike.map(() => true);
  const twins = alike.filter((_, index) => same[index]);
  return twins.find((twin) => twin.status === 'discarded' || isTrusted(twin.notice)) ?? twins[0] ?? null;
}

/**
 * Con qué se junta un aviso nuevo. Manda el que ya está en una tienda, salvo que
 * no se haya podido comprobar y el que espera sí. Se llama con el candado puesto.
 */
export async function findOriginal(db: any, source: CopySource, data: NoticeData, baseHash: string) {
  const notice = await findTwin(db, source, data, baseHash);
  const held = await findHeldTwin(db, source, data, baseHash);
  const heldWins = !!held && (!notice || (notice.status === 'untrusted' && isTrusted(held.notice)));
  return heldWins ? { held, notice: null } : { held: null, notice };
}

/** El que espera no cambia y el nuevo es su copia: ya se descartó a mano, o es auténtico y el nuevo no. */
export const heldPrevails = (held: HeldRow, data: NoticeData): boolean =>
  held.status === 'discarded' || (isTrusted(held.notice) && !isTrusted(data));

export const canReplaceHeld = (held: HeldRow, data: NoticeData): boolean =>
  held.status === 'pending' && !isTrusted(held.notice) && isTrusted(data);

export async function createHold(
  tx: any,
  { source, data, baseHash, recipientProven }: Delivery,
  hold: { reason: HoldReason; candidates: number[]; copyOf?: number },
): Promise<number> {
  const notice: HeldNotice = {
    ...data,
    occurred_at: data.occurred_at?.toISOString() ?? null,
    raw_expires_at: data.raw_expires_at?.toISOString() ?? null,
    received_at: data.received_at.toISOString(),
    base_hash: baseHash,
    recipient_proven: recipientProven,
    ...(hold.copyOf != null ? { copy_of: hold.copyOf } : {}),
  };
  const { id } = await tx.payment_notice_holds.create({
    data: {
      organization_id: source.organization_id,
      source_id: source.id,
      status: hold.copyOf != null ? 'duplicate' : 'pending',
      reason: hold.reason,
      candidate_store_ids: hold.candidates,
      occurred_at: data.occurred_at,
      received_at: data.received_at,
      notice,
      ses_message_id: data.ses_message_id,
      content_hash: contentHash(baseHash, source),
    },
    select: { id: true },
  });
  return id;
}

/** El mismo pago ya espera por otro correo: se registra y no se pregunta otra vez. */
export const joinHeld = (tx: any, delivery: Delivery, held: HeldRow): Promise<number> =>
  createHold(tx, delivery, { reason: 'several_stores', candidates: delivery.source.store_ids, copyOf: held.id });

/** El nuevo sí se pudo comprobar: pregunta él, y el anterior queda como copia. */
export async function replaceHeld(tx: any, held: HeldTwin, newId: number): Promise<void> {
  for (const row of [held, ...held.copies]) {
    await tx.payment_notice_holds.update({
      where: { id: row.id },
      data: { status: 'duplicate', notice: { ...row.notice, copy_of: newId } },
    });
  }
}

/** Las copias que esperaban con un aviso. */
export async function copiesOf(tx: any, organizationId: number, holdId: number): Promise<HeldRow[]> {
  const rows = await tx.payment_notice_holds.findMany({
    where: { organization_id: organizationId, status: 'duplicate', notice: { path: ['copy_of'], equals: holdId } },
    include: WITH_SOURCE,
    orderBy: { id: 'asc' },
  });
  return rows.map(toHeldRow);
}

/** El pago ya tiene tienda: lo que esperaba queda registrado como copia de ese aviso, en una tienda de su correo. */
export async function settleHeld(tx: any, rows: HeldRow[], originalId: number, storeId: number): Promise<void> {
  for (const row of rows) {
    const { source, data, baseHash } = row.delivery;
    const home = source.linked_store_ids.includes(storeId) ? storeId : (source.store_id ?? source.linked_store_ids[0] ?? storeId);
    const { id } = await saveCopy(tx, { storeId: home, source, data, baseHash }, originalId);
    await tx.payment_notice_holds.update({
      where: { id: row.id },
      data: { status: 'assigned', resolved_store_id: home, resolved_notice_id: id, resolved_at: new Date() },
    });
  }
}

/**
 * Un aviso de un correo de UNA tienda. Va a esa tienda aunque el mismo pago
 * estuviera esperando por un correo compartido: el que esperaba pasa a ser su
 * copia, igual que si hubiera llegado después. `null`: quedó como copia de uno
 * en espera.
 */
export async function saveFromStoreMail(tx: any, notice: NoticeToSave & { source: StoreSource }): Promise<number | null> {
  const { source, data, baseHash, storeId } = notice;
  await lockPayment(tx, source.organization_id, data, baseHash);
  const { held } = await findOriginal(tx, source, data, baseHash);
  if (held && heldPrevails(held, data)) {
    await joinHeld(tx, { source, data, baseHash, recipientProven: false }, held);
    return null;
  }
  const saved = await saveNotice(tx, notice);
  if (held) await settleHeld(tx, [held, ...held.copies], saved.original_id, storeId);
  return saved.id;
}
