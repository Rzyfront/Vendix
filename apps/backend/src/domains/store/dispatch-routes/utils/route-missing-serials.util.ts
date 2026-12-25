import { Prisma, serial_status_enum } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import type { DispatchNoteFlowService } from '../../dispatch-notes/dispatch-note-flow/dispatch-note-flow.service';
import type { ConfirmDispatchNoteItemSerialsDto } from '../../dispatch-notes/dto/confirm-dispatch-note.dto';
import { returnedUnitsByLine } from './quick-close.util';

interface SerialNoteItem {
  id: number;
  product_id: number;
  product_variant_id?: number | null;
  location_id?: number | null;
  sales_order_item_id?: number | null;
  dispatched_quantity: number;
  unit_price?: unknown;
  product?: { name?: string | null; requires_serial_numbers?: boolean | null } | null;
  product_variant?: { name?: string | null } | null;
}

export interface SerialNote {
  id: number;
  dispatch_number: string;
  status: string;
  order_id?: number | null;
  sales_order_id?: number | null;
  dispatch_location_id?: number | null;
  dispatch_note_items?: SerialNoteItem[];
}

export interface SerialStop {
  status: string;
  dispatch_note?: SerialNote | null;
  return_dispatch_note?: { id: number; status: string } | null;
}

/** `leaving`: units about to go out. `closing`: units that already stayed out. */
export type SerialStage = 'leaving' | 'closing';

/** A line that went (or goes) out without saying which units. */
export interface MissingSerialLine {
  dispatch_note_item_id: number;
  dispatch_note_id: number;
  dispatch_number: string;
  product_id: number;
  product_variant_id: number | null;
  product_name: string;
  location_id: number | null;
  /** Serials that are missing (same name the capture modal already uses). */
  dispatched_quantity: number;
  target: serial_status_enum;
}

const OPEN_STOPS = ['pending', 'in_progress'];
const DELIVERED_STOPS = ['delivered', 'partial'];

const needsSerial = (item: SerialNoteItem) =>
  item.product?.requires_serial_numbers === true;

const noteNeedsSerials = (note: SerialNote | null | undefined): boolean =>
  (note?.dispatch_note_items ?? []).some(needsSerial);

export const stopsNeedSerials = (stops: ReadonlyArray<SerialStop>): boolean =>
  stops.some((stop) => noteNeedsSerials(stop.dispatch_note));

/**
 * Lines of these stops whose units have no serial yet. Without serialized
 * products it reads nothing. A line whose order already sold its serials (it was
 * delivered on its own) is never asked again.
 */
export async function findMissingSerialLines(
  tx: Prisma.TransactionClient,
  stops: ReadonlyArray<SerialStop>,
  stage: SerialStage,
): Promise<MissingSerialLine[]> {
  const leaving = stage === 'leaving';
  const own = stops.filter(
    (stop) =>
      noteNeedsSerials(stop.dispatch_note) &&
      (leaving ? OPEN_STOPS : DELIVERED_STOPS).includes(stop.status) &&
      (leaving ? ['draft', 'confirmed'] : ['delivered', 'invoiced']).includes(
        stop.dispatch_note!.status,
      ),
  );
  if (own.length === 0) return [];

  // A voided return brought nothing back: its units stayed out.
  const return_ids = leaving
    ? []
    : own.flatMap(({ return_dispatch_note: ret }) =>
        ret && ret.status !== 'voided' ? [ret.id] : [],
      );
  const returned =
    return_ids.length > 0
      ? await tx.dispatch_note_items.findMany({
          where: { dispatch_note_id: { in: return_ids } },
          orderBy: { id: 'asc' },
          include: {
            product: { select: { name: true, requires_serial_numbers: true } },
            product_variant: { select: { name: true } },
          },
        })
      : [];

  const items = own.flatMap((stop) => stop.dispatch_note!.dispatch_note_items ?? []);
  const linked = new Map<number, number>();
  for (const link of await tx.sales_document_serials.findMany({
    where: {
      document_item_type: 'dispatch_note_item',
      document_item_id: { in: [...items, ...returned].map((item) => item.id) },
    },
    select: { document_item_id: true },
  })) {
    linked.set(link.document_item_id, (linked.get(link.document_item_id) ?? 0) + 1);
  }
  const order_item_ids = own.flatMap(({ dispatch_note: note }) =>
    note!.order_id && !note!.sales_order_id
      ? (note!.dispatch_note_items ?? []).flatMap((item) =>
          item.sales_order_item_id ? [item.sales_order_item_id] : [],
        )
      : [],
  );
  const sold = new Set(
    order_item_ids.length > 0
      ? (
          await tx.sales_document_serials.findMany({
            where: {
              document_item_type: 'order_item',
              document_item_id: { in: order_item_ids },
            },
            select: { document_item_id: true },
          })
        ).map((link) => link.document_item_id)
      : [],
  );

  const missing: MissingSerialLine[] = [];
  for (const stop of own) {
    const note = stop.dispatch_note!;
    const covered = (item: SerialNoteItem) =>
      !!note.order_id &&
      !note.sales_order_id &&
      item.sales_order_item_id != null &&
      sold.has(item.sales_order_item_id);
    const add = (
      item: SerialNoteItem,
      units: number,
      target: serial_status_enum,
      suffix = '',
    ) => {
      if (!needsSerial(item) || !(units > 0)) return;
      const variant = item.product_variant?.name;
      const name = item.product?.name ?? `Producto #${item.product_id}`;
      missing.push({
        dispatch_note_item_id: item.id,
        dispatch_note_id: note.id,
        dispatch_number: note.dispatch_number,
        product_id: item.product_id,
        product_variant_id: item.product_variant_id ?? null,
        product_name: `${variant ? `${name} · ${variant}` : name}${suffix}`,
        location_id: item.location_id ?? note.dispatch_location_id ?? null,
        dispatched_quantity: units,
        target,
      });
    };
    const back = returned.filter(
      (item) => item.dispatch_note_id === stop.return_dispatch_note?.id,
    );
    // Lines sold with the order stay out of the count, and so do their returns.
    const lines = (note.dispatch_note_items ?? []).filter((item) => !covered(item));
    const units_back = returnedUnitsByLine(
      lines,
      back.filter((item) => !covered(item)),
    );
    // The return does not say which of two equal lines it came from, so a line
    // may look short while its twin has serials to spare: they are counted
    // together, per product and variant.
    const twin = (item: SerialNoteItem) =>
      `${item.product_id}:${item.product_variant_id ?? ''}`;
    const without_serial = (item: SerialNoteItem) =>
      Number(item.dispatched_quantity) -
      (units_back.get(item.id) ?? 0) -
      (linked.get(item.id) ?? 0);
    const spare = new Map<string, number>();
    for (const item of lines) {
      const extra = Math.max(-without_serial(item), 0);
      spare.set(twin(item), (spare.get(twin(item)) ?? 0) + extra);
    }
    for (const item of lines) {
      const short = Math.max(without_serial(item), 0);
      const used = Math.min(short, spare.get(twin(item)) ?? 0);
      spare.set(twin(item), (spare.get(twin(item)) ?? 0) - used);
      add(
        item,
        short - used,
        leaving ? serial_status_enum.reserved : serial_status_enum.sold,
      );
    }
    // Discarded units left the stock too, but nobody bought them.
    for (const item of back) {
      if (item.return_disposition !== 'discard' || covered(item)) continue;
      add(
        item,
        Number(item.dispatched_quantity) - (linked.get(item.id) ?? 0),
        serial_status_enum.damaged,
        ' (desechado)',
      );
    }
  }
  if (missing.some((line) => line.location_id == null)) {
    const main = await tx.inventory_locations.findFirst({
      where: { is_active: true },
      orderBy: [{ is_default: 'desc' }, { id: 'asc' }],
      select: { id: true },
    });
    for (const line of missing) line.location_id ??= main?.id ?? null;
  }
  return missing;
}

/** How many different serials were given for a line. */
const givenCount = (input?: ConfirmDispatchNoteItemSerialsDto): number =>
  new Set(input?.serial_ids ?? []).size +
  new Set((input?.serial_numbers ?? []).map((s) => s.trim()).filter(Boolean)).size;

/**
 * Serials in stock the person can pick for these lines. They travel with the
 * error because who drives the route may not read the serials module. One flat
 * list: lines of the same product share it.
 */
const findAvailableSerials = (
  tx: Prisma.TransactionClient,
  lines: ReadonlyArray<MissingSerialLine>,
) =>
  tx.inventory_serial_numbers.findMany({
    where: {
      status: serial_status_enum.in_stock,
      OR: lines
        .filter((line) => line.location_id != null)
        .map(({ product_id, product_variant_id, location_id }) => ({
          product_id,
          product_variant_id,
          location_id: location_id!,
        })),
    },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      serial_number: true,
      product_id: true,
      product_variant_id: true,
      location_id: true,
    },
  });

/**
 * Binds the given serials to the lines that miss them, with the same rules as
 * the remisión confirm. If any line is short, throws `SERIAL_REQUIRED_001` with
 * the lines (`details.serial_lines`) and what can be picked for them
 * (`details.available_serials`) so the screen can ask for them. A rejected
 * serial carries the same details, so the capture opens again.
 */
export async function assignMissingSerials(
  tx: Prisma.TransactionClient,
  noteFlow: Pick<DispatchNoteFlowService, 'assignLineSerialsInTx'>,
  lines: ReadonlyArray<MissingSerialLine>,
  item_serials: ReadonlyArray<ConfirmDispatchNoteItemSerialsDto> | undefined,
): Promise<void> {
  if (lines.length === 0) return;
  const inputs = new Map(
    (item_serials ?? []).map((input) => [input.dispatch_note_item_id, input]),
  );
  // Read before binding: a failed bind may leave the transaction unusable.
  const details = {
    serial_lines: lines.map(({ target: _target, ...line }) => line),
    available_serials: await findAvailableSerials(tx, lines),
  };
  const short = lines.some(
    (line) =>
      givenCount(inputs.get(line.dispatch_note_item_id)) !== line.dispatched_quantity,
  );
  if (short) {
    const list = lines
      .map((l) => `${l.product_name} (${l.dispatched_quantity}) en ${l.dispatch_number}`)
      .join(', ');
    throw new VendixHttpException(
      ErrorCodes.SERIAL_REQUIRED_001,
      `Faltan los números de serie de: ${list}. Elígelos en Despacho › Rutas.`,
      details,
    );
  }
  for (const line of lines) {
    try {
      await noteFlow.assignLineSerialsInTx(
        tx,
        { ...line, id: line.dispatch_note_item_id },
        line.location_id!,
        line.dispatched_quantity,
        inputs.get(line.dispatch_note_item_id),
        line.target,
      );
    } catch (err) {
      const code = err instanceof VendixHttpException ? err.errorCode : null;
      const known = [
        ErrorCodes.SERIAL_REQUIRED_001,
        ErrorCodes.SERIAL_DUP_001,
        ErrorCodes.INV_VALIDATE_001,
      ].find((entry) => entry.code === code);
      if (!known) throw err;
      throw new VendixHttpException(
        known,
        `Un número de serie de «${line.product_name}» ya no está disponible o es de otro producto. Elige otro.`,
        { ...details, rejected_item_id: line.dispatch_note_item_id },
      );
    }
  }
}
