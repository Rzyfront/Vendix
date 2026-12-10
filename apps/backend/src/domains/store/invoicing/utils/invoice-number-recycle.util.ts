import { Logger } from '@nestjs/common';
import type { FiscalDocumentType } from '../fiscal-document-requirements';

/**
 * R5 · Recuperar huecos de numeración (Rafael, 2026-12-10: «si por algún motivo
 * se corrompió alguno por error al facturar, poder usarlo después»).
 *
 * Un consecutivo vuelve a la bolsa (`invoice_number_recycles`) SOLO cuando el
 * documento que lo tenía se descarta del todo sin que la DIAN lo aceptara. La
 * regla DIAN manda: un documento rechazado se CORRIGE y se REENVÍA con el MISMO
 * número (el reenvío nunca pide número nuevo); solo si se anula en vez de
 * corregirse su número se libera.
 *
 * Nunca se libera un número aceptado por la DIAN ni uno en estado pendiente,
 * desconocido, en cola, en contingencia o con error de transmisión: mientras
 * haya duda de lo que la DIAN tiene, el número no se toca.
 */

const logger = new Logger('InvoiceNumberRecycle');

export const NUMBER_RECYCLE_REASONS = [
  /** El número se tomó y la transacción que creaba el documento falló. */
  'document_creation_failed',
  /** Borrador (nunca enviado) borrado. */
  'draft_deleted',
  /** Borrador/validado (nunca enviado) descartado. */
  'cancelled_before_send',
  /** Rechazo DEFINITIVO de la DIAN que se anula en vez de corregirse. */
  'dian_rejected_voided',
] as const;

export type NumberRecycleReason = (typeof NUMBER_RECYCLE_REASONS)[number];

/** Estados de transmisión que prueban que el documento nunca salió. */
const NEVER_SENT_TRANSMISSION = new Set<string | null | undefined>([
  undefined,
  null,
  'draft',
]);
const NEVER_SENT_SEND = new Set<string | null | undefined>([
  undefined,
  null,
  'not_applicable',
  'pending',
]);
const NEVER_SENT_DIAN = new Set<string | null | undefined>([
  undefined,
  null,
  'not_applicable',
]);

export interface ReleasableDocument {
  status?: string | null;
  transmission_status?: string | null;
  dian_status?: string | null;
  send_status?: string | null;
}

/**
 * ¿El número de este documento se puede liberar por `reason`? Fuente única de
 * la regla de arriba. `document_creation_failed` no tiene documento que mirar.
 */
export function canReleaseDocumentNumber(
  doc: ReleasableDocument | null | undefined,
  reason: NumberRecycleReason,
): boolean {
  if (reason === 'document_creation_failed') return true;
  if (!doc) return false;
  // Aceptado por la DIAN: jamás.
  if (
    doc.status === 'accepted' ||
    doc.transmission_status === 'accepted' ||
    doc.dian_status === 'accepted'
  ) {
    return false;
  }
  if (reason === 'dian_rejected_voided') {
    // Solo un rechazo DEFINITIVO (la DIAN respondió «rechazado»), nunca un
    // error de transmisión, timeout, contingencia o estado pendiente.
    return doc.dian_status === 'rejected' && doc.transmission_status === 'rejected';
  }
  // Borrado/descartado: tiene que demostrarse que nunca salió hacia la DIAN.
  return (
    NEVER_SENT_TRANSMISSION.has(doc.transmission_status) &&
    NEVER_SENT_SEND.has(doc.send_status) &&
    NEVER_SENT_DIAN.has(doc.dian_status)
  );
}

/** Consecutivo numérico de `invoice_number` dado el prefijo de su resolución. */
export function consecutiveOf(
  invoice_number: string | null | undefined,
  prefix: string | null | undefined,
): number | null {
  if (!invoice_number) return null;
  const p = prefix ?? '';
  if (!invoice_number.startsWith(p)) return null;
  const digits = invoice_number.slice(p.length);
  if (!/^\d+$/.test(digits)) return null;
  const n = Number(digits);
  return Number.isSafeInteger(n) ? n : null;
}

export interface ReleaseNumberInput {
  organization_id: number;
  accounting_entity_id: number;
  store_id: number | null;
  resolution_id: number;
  document_type: FiscalDocumentType | string;
  invoice_number: string;
  reason: NumberRecycleReason;
  source_document_id?: number | null;
}

/**
 * Registra el número como disponible. Devuelve el id del registro o `null` si
 * no se liberó (fuera de rango, nunca asignado, ya disponible o hay un
 * documento vivo con ese número en la entidad). Nunca lanza por un duplicado:
 * el índice único parcial ya garantiza que un número no esté dos veces.
 */
export async function releaseInvoiceNumber(
  client: any,
  input: ReleaseNumberInput,
  opts: { exclude_document_id?: number | null } = {},
): Promise<number | null> {
  const resolution = await client.invoice_resolutions.findUnique({
    where: { id: input.resolution_id },
    select: {
      id: true,
      prefix: true,
      range_from: true,
      range_to: true,
      current_number: true,
    },
  });
  if (!resolution) return null;
  const number = consecutiveOf(input.invoice_number, resolution.prefix);
  if (
    number == null ||
    number < resolution.range_from ||
    number > resolution.range_to ||
    number > resolution.current_number
  ) {
    logger.warn(
      `Not releasing ${input.invoice_number} (resolution #${input.resolution_id}): outside the allocated range`,
    );
    return null;
  }
  // Defensa: ningún OTRO documento de la entidad puede tener ese número.
  const holder = await client.invoices.findFirst({
    where: {
      accounting_entity_id: input.accounting_entity_id,
      invoice_number: input.invoice_number,
      ...(opts.exclude_document_id != null
        ? { id: { not: opts.exclude_document_id } }
        : {}),
    },
    select: { id: true },
  });
  if (holder) {
    logger.warn(
      `Not releasing ${input.invoice_number}: document #${holder.id} still holds it`,
    );
    return null;
  }
  try {
    const created = await client.invoice_number_recycles.create({
      data: {
        organization_id: input.organization_id,
        accounting_entity_id: input.accounting_entity_id,
        store_id: input.store_id,
        resolution_id: input.resolution_id,
        document_type: input.document_type as FiscalDocumentType,
        prefix: resolution.prefix ?? '',
        number,
        reason: input.reason,
        source_document_id: input.source_document_id ?? null,
      },
      select: { id: true },
    });
    logger.log(
      `Released ${input.invoice_number} (resolution #${input.resolution_id}, reason ${input.reason})`,
    );
    return created.id;
  } catch (error: any) {
    if (error?.code === 'P2002') return null; // ya estaba disponible
    throw error;
  }
}

/** Máximo de registros a revisar por asignación (bucle acotado). */
export const MAX_RECYCLE_PROBES = 10;

/**
 * Toma el número reciclado MÁS BAJO disponible de la resolución, dentro de su
 * rango. Corre bajo el candado de la resolución del generador; el `updateMany`
 * con `reused_at: null` y `count === 1` hace la toma atómica aunque otro camino
 * se salte el candado. La resolución ya viene filtrada como activa y vigente:
 * los reciclados de una resolución vencida no se ofrecen nunca.
 */
export async function takeRecycledNumber(
  tx: any,
  resolution: {
    id: number;
    accounting_entity_id: number;
    prefix: string | null;
    range_from: number;
    range_to: number;
  },
  now: Date,
): Promise<{ number: number; recycle_id: number } | null> {
  if (!tx.invoice_number_recycles) return null;
  for (let probe = 0; probe < MAX_RECYCLE_PROBES; probe++) {
    const candidate = await tx.invoice_number_recycles.findFirst({
      where: {
        resolution_id: resolution.id,
        reused_at: null,
        number: { gte: resolution.range_from, lte: resolution.range_to },
      },
      orderBy: { number: 'asc' },
      select: { id: true, number: true },
    });
    if (!candidate) return null;
    const claimed = await tx.invoice_number_recycles.updateMany({
      where: { id: candidate.id, reused_at: null },
      data: { reused_at: now },
    });
    if (claimed.count !== 1) continue; // otro lo tomó: el siguiente
    const invoice_number = `${resolution.prefix ?? ''}${candidate.number}`;
    const holder = await tx.invoices.findFirst({
      where: {
        accounting_entity_id: resolution.accounting_entity_id,
        invoice_number,
      },
      select: { id: true },
    });
    if (holder) {
      // Nunca dos documentos con el mismo número: el registro queda cerrado
      // apuntando al documento que ya lo tiene.
      logger.warn(
        `Recycled ${invoice_number} is held by document #${holder.id}; closing the record instead of reusing it`,
      );
      await tx.invoice_number_recycles.update({
        where: { id: candidate.id },
        data: { reused_by_document_id: holder.id },
      });
      continue;
    }
    return { number: candidate.number, recycle_id: candidate.id };
  }
  return null;
}

/** Anota en qué documento se reutilizó el número (trazabilidad). */
export async function linkRecycledNumber(
  client: any,
  recycle_id: number | null | undefined,
  document_id: number,
): Promise<void> {
  if (recycle_id == null) return;
  await client.invoice_number_recycles.updateMany({
    where: { id: recycle_id, reused_by_document_id: null },
    data: { reused_by_document_id: document_id },
  });
}

/**
 * Devuelve a la bolsa un reciclado que se tomó para un documento que no llegó a
 * crearse (el número vuelve a estar disponible).
 */
export async function restoreRecycledNumber(
  client: any,
  recycle_id: number,
): Promise<void> {
  await client.invoice_number_recycles.updateMany({
    where: { id: recycle_id, reused_by_document_id: null },
    data: { reused_at: null },
  });
}

/**
 * Descarta el número de un documento que se borra, descarta o anula (R5b):
 * si la regla lo permite lo libera y, como el documento sigue existiendo
 * (descartado/anulado), le quita el número en la MISMA transacción para que el
 * único `(tienda|entidad, tipo, número)` no impida reutilizarlo. El número
 * original queda trazado en `invoice_number_recycles` (prefijo, número y
 * `source_document_id`).
 */
export async function releaseDiscardedDocumentNumber(
  tx: any,
  doc: ReleasableDocument & {
    id: number;
    organization_id: number;
    accounting_entity_id: number;
    store_id: number | null;
    resolution_id: number | null;
    invoice_number: string | null;
    fiscal_document_type?: string | null;
    invoice_type?: string | null;
  },
  reason: NumberRecycleReason,
  opts: { document_survives: boolean },
): Promise<number | null> {
  if (!doc.invoice_number || doc.resolution_id == null) return null;
  if (!canReleaseDocumentNumber(doc, reason)) return null;
  const recycle_id = await releaseInvoiceNumber(
    tx,
    {
      organization_id: doc.organization_id,
      accounting_entity_id: doc.accounting_entity_id,
      store_id: doc.store_id,
      resolution_id: doc.resolution_id,
      document_type: (doc.fiscal_document_type ??
        doc.invoice_type ??
        'sales_invoice') as FiscalDocumentType,
      invoice_number: doc.invoice_number,
      reason,
      source_document_id: doc.id,
    },
    { exclude_document_id: doc.id },
  );
  if (recycle_id != null && opts.document_survives) {
    await tx.invoices.update({
      where: { id: doc.id },
      data: { invoice_number: null },
    });
  }
  return recycle_id;
}
