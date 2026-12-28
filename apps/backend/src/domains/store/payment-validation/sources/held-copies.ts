import {
  asCopyOf,
  contentHash,
  CopySource,
  findTwin,
  isReadable,
  isStronger,
  lockPayment,
  NoticeData,
  NoticeToSave,
  possibleHashes,
  reachesSameMoney,
  sameFacts,
  saveCopy,
  saveNotice,
  TwinRow,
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
  /** Ya estaba guardado en una tienda: al repartirlo se usa esa misma fila. */
  notice_id?: number;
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
  reason: string;
  candidate_store_ids: number[];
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
  const { base_hash, recipient_proven, copy_of: _copyOf, notice_id: _noticeId, ...data } = notice;
  const date = (value: string | null) => (value ? new Date(value) : null);
  return {
    id: row.id,
    source_id: row.source_id,
    status: row.status,
    reason: row.reason,
    candidate_store_ids: row.candidate_store_ids,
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

const canReplaceHeld = (held: HeldRow, data: NoticeData): boolean =>
  held.status === 'pending' && !isTrusted(held.notice) && isTrusted(data);

export async function createHold(
  tx: any,
  { source, data, baseHash, recipientProven }: Delivery,
  hold: { reason: HoldReason; candidates: number[]; copyOf?: number },
  saved?: { notice_id: number; content_hash: string },
): Promise<number> {
  const notice: HeldNotice = {
    ...data,
    occurred_at: data.occurred_at?.toISOString() ?? null,
    raw_expires_at: data.raw_expires_at?.toISOString() ?? null,
    received_at: data.received_at.toISOString(),
    base_hash: baseHash,
    recipient_proven: recipientProven,
    ...(hold.copyOf != null ? { copy_of: hold.copyOf } : {}),
    ...(saved ? { notice_id: saved.notice_id } : {}),
  };
  const row = {
    organization_id: source.organization_id,
    source_id: source.id,
    status: hold.copyOf != null ? 'duplicate' : 'pending',
    reason: hold.reason,
    candidate_store_ids: hold.candidates,
    occurred_at: data.occurred_at,
    received_at: data.received_at,
    notice,
    ses_message_id: data.ses_message_id,
    content_hash: saved?.content_hash ?? contentHash(baseHash, source),
  };
  const select = { id: true };
  if (!saved) return (await tx.payment_notice_holds.create({ data: row, select })).id;
  // Uno ya repartido pudo esperar antes: es la misma espera, otra vez abierta.
  const { id } = await tx.payment_notice_holds.upsert({
    where: { source_id_ses_message_id: { source_id: source.id, ses_message_id: data.ses_message_id } },
    create: row,
    update: { ...row, resolved_store_id: null, resolved_notice_id: null, resolved_at: null },
    select,
  });
  return id;
}

/** El mismo pago ya espera por otro correo: se registra y no se pregunta otra vez. */
const joinHeld = (tx: any, delivery: Delivery, held: HeldRow): Promise<number> =>
  createHold(tx, delivery, { reason: 'several_stores', candidates: delivery.source.store_ids, copyOf: held.id });

/** El nuevo sí se pudo comprobar: pregunta él, y el anterior queda como copia. */
async function replaceHeld(tx: any, held: HeldTwin, newId: number): Promise<void> {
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
    const { store_id, id } = await settleOne(tx, row, originalId, storeId);
    await tx.payment_notice_holds.update({
      where: { id: row.id },
      data: { status: 'assigned', resolved_store_id: store_id, resolved_notice_id: id, resolved_at: new Date() },
    });
  }
}

async function settleOne(tx: any, row: HeldRow, originalId: number, storeId: number): Promise<{ id: number; store_id: number }> {
  const { source, data, baseHash } = row.delivery;
  const select = { id: true, store_id: true };
  if (row.notice.notice_id != null) {
    return tx.bank_payment_notices.update({ where: { id: row.notice.notice_id }, data: asCopyOf(originalId), select });
  }
  const home = source.linked_store_ids.includes(storeId) ? storeId : (source.store_id ?? source.linked_store_ids[0] ?? storeId);
  // Un solo mensaje enviado a dos direcciones: la tienda ya lo tiene, no hay copia que guardar.
  const same = await tx.bank_payment_notices.findFirst({ where: { store_id: home, ses_message_id: data.ses_message_id }, select });
  return same ?? { ...(await saveCopy(tx, { storeId: home, source, data, baseHash }, originalId)), store_id: home };
}

/** El que se guarda en la tienda elegida: el que más vale de los que entraron por un correo suyo. */
export function rowFor(rows: HeldRow[], storeId: number): HeldRow {
  const own = rows.filter((row) => row.delivery.source.linked_store_ids.includes(storeId));
  return own.reduce((best, row) => (isStronger(row.notice, best.notice) ? row : best), own[0] ?? rows[0]);
}

/**
 * Tiendas que pueden quedarse con lo que avisa cada correo: activas y con el
 * correo escuchando. La de un correo propio necesita además su asistente
 * encendido; en uno compartido, la apagada también dice si la venta es suya.
 */
export async function votersOf(db: any, sources: StoreSource[]): Promise<number[]> {
  const listening = sources.filter((source) => source.status === 'active' || source.status === 'pending');
  const own = listening.filter((source) => source.scope === 'store').flatMap((source) => source.store_ids);
  const voters = new Set(listening.filter((source) => source.scope !== 'store').flatMap((source) => source.store_ids));
  if (own.length) {
    const active: Array<{ id: number }> = await db.stores.findMany({ where: { id: { in: own }, is_active: true }, select: { id: true } });
    const on: Array<{ store_id: number }> = await db.payment_assistant_settings.findMany({
      where: { store_id: { in: own }, enabled: true, notices_email_enabled: true },
      select: { store_id: true },
    });
    const enabled = new Set(on.map((row) => row.store_id));
    for (const { id } of active) if (own.includes(id) && enabled.has(id)) voters.add(id);
  }
  return [...voters].sort((a, b) => a - b);
}

/** `id`: el aviso guardado. `hold_id`: la espera que hay que repartir al terminar la transacción. */
export interface Saved {
  id: number | null;
  hold_id?: number;
}

/**
 * El mismo pago por correos de tiendas distintas: llegar primero no dice de quién
 * es la venta. Si el nuevo trae una tienda que no se había tenido en cuenta, el
 * pago queda en espera con todas y se reparte como el de un correo compartido.
 * `null`: no hay nada que repartir.
 */
export async function regroup(
  tx: any,
  delivery: Delivery,
  { held, notice: twin }: { held: HeldTwin | null; notice: TwinRow | null },
): Promise<Saved | null> {
  const { source, data } = delivery;
  if (held) {
    if (held.status === 'discarded') {
      await joinHeld(tx, delivery, held);
      return { id: null };
    }
    const before = await votersOf(tx, [held, ...held.copies].map((row) => row.delivery.source));
    const added = (await votersOf(tx, [source])).filter((id) => !before.includes(id));
    const waiting = { reason: 'no_sale' as const, candidates: [...before, ...added].sort((a, b) => a - b) };
    if (canReplaceHeld(held, data)) {
      const id = await createHold(tx, delivery, waiting);
      await replaceHeld(tx, held, id);
      return { id: null, hold_id: id };
    }
    await joinHeld(tx, delivery, held);
    if (!added.length) return { id: null };
    await tx.payment_notice_holds.update({
      where: { id: held.id },
      data: { reason: waiting.reason, candidate_store_ids: waiting.candidates },
    });
    return { id: null, hold_id: held.id };
  }
  if (!twin || !['unassigned', 'untrusted'].includes(twin.status)) return null;

  const rows = await savedRows(tx, source.organization_id, twin, delivery.baseHash);
  if (!rows) return null;
  const before = await votersOf(tx, rows.map((row) => row.delivery.source));
  const mine = await votersOf(tx, [source]);
  // Desde una tienda desactivada o un correo en pausa no se le quita a la que sí lo recibe.
  if (!mine.length && before.length) {
    return source.store_id == null ? null : { id: (await saveCopy(tx, { storeId: source.store_id, ...delivery }, twin.id)).id };
  }
  const added = mine.filter((id) => !before.includes(id));
  const candidates = [...before, ...added].sort((a, b) => a - b);
  if (!added.length || candidates.every((id) => id === twin.store_id)) return null;
  // Una persona ya dijo de qué tienda es.
  const chosen = await tx.payment_notice_holds.findFirst({
    where: {
      organization_id: source.organization_id,
      resolved_notice_id: { in: rows.map((row) => row.notice_id) },
      resolved_by_user_id: { not: null },
    },
    select: { id: true },
  });
  if (chosen) return null;
  const freed = await tx.bank_payment_notices.updateMany({
    where: { id: twin.id, store_id: twin.store_id, status: twin.status },
    data: asCopyOf(null),
  });
  // Alguien alcanzó a usarlo.
  if (!freed.count) return null;

  const hold = { reason: 'no_sale' as const, candidates };
  const [first, ...copies] = rows;
  let id: number;
  if (isStronger(twin, data)) {
    id = await createHold(tx, first.delivery, hold, first);
    await createHold(tx, delivery, { ...hold, copyOf: id });
  } else {
    id = await createHold(tx, delivery, hold);
    await createHold(tx, first.delivery, { ...hold, copyOf: id }, first);
  }
  for (const copy of copies) await createHold(tx, copy.delivery, { ...hold, copyOf: id }, copy);
  return { id: null, hold_id: id };
}

/** Un aviso que ya está en una tienda. */
interface SavedRow {
  notice_id: number;
  content_hash: string;
  delivery: Delivery;
}

/** El aviso usable y sus copias, como llegaron. `null` si no se sabe por cuál correo entró. */
async function savedRows(tx: any, organizationId: number, twin: TwinRow, baseHash: string): Promise<SavedRow[] | null> {
  const rows: any[] = await tx.bank_payment_notices.findMany({
    where: { OR: [{ id: twin.id }, { duplicate_of_notice_id: twin.id }] },
    include: WITH_SOURCE,
  });
  const saved: SavedRow[] = [];
  for (const row of rows.sort((a, b) => Number(b.id === twin.id) - Number(a.id === twin.id) || a.id - b.id)) {
    const source =
      row.source ??
      // Llegó antes de tener varios correos: es del primero de su tienda.
      (await tx.payment_notice_sources.findFirst({
        where: { store_id: row.store_id, organization_id: organizationId, is_primary: true },
        include: SOURCE_RELATIONS,
      }));
    if (!source) {
      if (row.id === twin.id) return null;
      continue;
    }
    // A una copia se le cambió el estado: el suyo sale de lo que se comprobó al recibirla.
    const isCopy = row.id !== twin.id;
    const silenced = source.status === 'paused' || source.status === 'removed';
    const trusted = isCopy
      ? row.signature_verified && row.forwarder_authorized && !silenced
      : row.status === 'unassigned';
    const copyReason = silenced ? `source_${source.status}` : row.signature_verified ? 'forwarder_not_authorized' : 'unsigned';
    saved.push({
      notice_id: row.id,
      content_hash: row.content_hash,
      delivery: {
        source: toStoreSource(source),
        baseHash,
        recipientProven: !!row.destination_account_last4,
        data: {
          status: trusted ? 'unassigned' : 'untrusted',
          bank: row.bank,
          amount: row.amount == null ? null : Number(row.amount),
          currency: row.currency,
          occurred_at: row.occurred_at,
          destination_account_last4: row.destination_account_last4,
          payer_name: row.payer_name,
          ...(row.payer_bank ? { payer_bank: row.payer_bank } : {}),
          reference: row.reference,
          parse_status: row.parse_status,
          signature_method: row.signature_method,
          signature_verified: row.signature_verified,
          signing_domain: row.signing_domain,
          forwarder_authorized: row.forwarder_authorized,
          status_reason: trusted ? null : isCopy ? copyReason : row.status_reason,
          ...(row.unlisted_forwarder_email ? { unlisted_forwarder_email: row.unlisted_forwarder_email } : {}),
          ses_message_id: row.ses_message_id,
          raw_bucket: row.raw_bucket,
          raw_key: row.raw_key,
          raw_expires_at: row.raw_expires_at,
          received_at: row.received_at,
        },
      },
    });
  }
  return saved;
}

/**
 * Un aviso de un correo de UNA tienda. Va a esa tienda, salvo que el mismo pago
 * ya haya llegado por el correo de otra (`regroup`).
 */
export async function saveFromStoreMail(
  tx: any,
  notice: NoticeToSave & { source: StoreSource; recipientProven: boolean },
): Promise<Saved> {
  const { source, data, baseHash } = notice;
  await lockPayment(tx, source.organization_id, data, baseHash);
  const grouped = await regroup(tx, notice, await findOriginal(tx, source, data, baseHash));
  return grouped ?? { id: (await saveNotice(tx, notice)).id };
}
