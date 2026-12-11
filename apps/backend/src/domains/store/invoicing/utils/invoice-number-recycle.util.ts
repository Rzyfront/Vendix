import { Logger } from '@nestjs/common';
import type { FiscalDocumentType } from '../fiscal-document-requirements';
import { sameIssuerEntityIds } from './same-issuer-numbering.util';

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
  /**
   * Documento descartado que SÍ salió hacia la DIAN sin respuesta cierta
   * (timeout, error de transmisión): queda `pending_review`, nunca disponible.
   */
  'discarded_dian_unknown',
  /** P7 · La DIAN rechazó el documento por número ya usado: queda `burned`. */
  'dian_duplicate_number',
] as const;

export type NumberRecycleReason = (typeof NUMBER_RECYCLE_REASONS)[number];

/**
 * Estado del registro.
 * - `available`: se reutiliza antes de avanzar el cursor de su resolución.
 * - `reused`: lo tomó otro documento (`reused_by_document_id`).
 * - `pending_review`: el documento salió hacia la DIAN y no hay certeza de lo
 *   que la DIAN tiene; NO se reutiliza hasta una revisión manual.
 * - `burned`: P7 · la DIAN ya tiene ese prefijo+número (aceptado en otra
 *   resolución/tienda/sistema); nunca se vuelve a emitir.
 */
export const NUMBER_RECYCLE_STATUSES = [
  'available',
  'reused',
  'pending_review',
  'burned',
] as const;
export type NumberRecycleStatus = (typeof NUMBER_RECYCLE_STATUSES)[number];

/** Registros que impiden emitir ese prefijo+número en la organización. */
export const BLOCKING_RECYCLE_STATUSES: NumberRecycleStatus[] = [
  'available',
  'pending_review',
  'burned',
];

/** Quién liberó: un usuario (`released_by_user_id`) o el sistema. */
export type NumberReleasedBy = 'user' | 'system';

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

/** Estados del ledger (`fiscal_transmissions`) que prueban que NO salió. */
const NOT_SUBMITTED_LEDGER = new Set<string>([
  'draft',
  'queued',
  'signing',
  'signed',
  'cancelled',
]);

/**
 * Veredicto de GetStatus consultado justo antes de descartar: `accepted` o
 * `rejected` solo con respuesta legible de la DIAN; cualquier otra cosa es
 * `unknown` (sin certeza).
 */
export type DianVerdict = 'accepted' | 'rejected' | 'unknown';

/** GetStatus · documento validado por la DIAN. */
export const DIAN_STATUS_CODE_ACCEPTED = '00';
/** GetStatus · documento con errores de validación (rechazo explícito). */
export const DIAN_STATUS_CODE_REJECTED = '99';
/**
 * GetStatus · «documento no encontrado». Hoy NO da certeza: se trata como
 * `unknown` (regla «sin certeza no se libera»). Rafael puede decidir más
 * adelante tratarlo como certeza de «la DIAN no lo recibió».
 */
export const DIAN_STATUS_CODE_NOT_FOUND = '66';
/** GetStatus · «en proceso de validación»: la DIAN aún puede aceptarlo. */
export const DIAN_STATUS_CODE_IN_PROCESS = '98';

export interface DianStatusLike {
  status?: string | null;
  provider_data?: unknown;
}

/**
 * Veredicto de una respuesta de GetStatus por CÓDIGO, con lista blanca
 * (revisión r2, hallazgo 1). `DianDirectProvider.checkStatus` reporta
 * `rejected` para todo lo que no sea `IsValid`/`00` —incluidos el 66 «no
 * encontrado» y el 98 «en proceso»—, así que su `status` no sirve para liberar
 * un número.
 * - `accepted`: `status === 'accepted'` o código 00 (bloquea, nunca libera).
 * - `rejected`: SOLO código 99 con errores de validación.
 * - `unknown`: 66, 98, cualquier otro código, cuerpo sin código, timeout,
 *   parseo ilegible o sin respuesta.
 */
export function dianVerdictFromStatus(
  status: DianStatusLike | null | undefined,
): DianVerdict {
  if (!status) return 'unknown';
  const data = (status.provider_data ?? {}) as {
    dian_status_code?: unknown;
    dian_errors?: unknown;
    rule_messages?: unknown;
    timed_out?: unknown;
  };
  if (data.timed_out === true) return 'unknown';
  const code =
    typeof data.dian_status_code === 'string' ? data.dian_status_code.trim() : null;
  if (status.status === 'accepted' || code === DIAN_STATUS_CODE_ACCEPTED) {
    return 'accepted';
  }
  if (code !== DIAN_STATUS_CODE_REJECTED) return 'unknown';
  const has_errors =
    (Array.isArray(data.dian_errors) && data.dian_errors.length > 0) ||
    (Array.isArray(data.rule_messages) &&
      data.rule_messages.some(
        (m: any) => m && typeof m === 'object' && m.severity === 'rechazo',
      ));
  return has_errors ? 'rejected' : 'unknown';
}

export interface DiscardEvidence {
  /**
   * `transmission_status` de cada fila del ledger del documento, ORDENADAS de
   * la más antigua a la más reciente (`updated_at`, `id`). La última manda.
   */
  ledger_statuses?: Array<string | null | undefined>;
  /** GetStatus consultado para resolver la duda (precisión 3b de Rafael). */
  dian_verdict?: DianVerdict | null;
}

/**
 * ¿El documento salió alguna vez hacia la DIAN? Mira la fila Y el ledger de
 * transmisiones: un timeout deja la factura en `validated` pero el ledger en
 * `submitted`/`error`, y ese documento SÍ pudo llegar a la DIAN.
 */
export function documentLeftForDian(
  doc: ReleasableDocument,
  evidence: DiscardEvidence = {},
): boolean {
  if (
    !NEVER_SENT_TRANSMISSION.has(doc.transmission_status) ||
    !NEVER_SENT_SEND.has(doc.send_status) ||
    !NEVER_SENT_DIAN.has(doc.dian_status)
  ) {
    return true;
  }
  return (evidence.ledger_statuses ?? []).some(
    (s) => s != null && !NOT_SUBMITTED_LEDGER.has(s),
  );
}

/**
 * Qué pasa con el número de un documento que se descarta (R5 + precisiones de
 * Rafael del 10-dic + regla 4 «nunca reciclar algo que la DIAN tenga o pueda
 * tener»):
 * - `available`: nunca salió hacia la DIAN; o salió y hay CERTEZA de rechazo
 *   definitivo: la ÚLTIMA fila del ledger está en `rejected` (nada en vuelo ni
 *   con error después) Y GetStatus respondió rechazo explícito (99 con
 *   errores). La fila de `invoices` sola nunca decide: puede estar
 *   desactualizada (un reenvío con timeout solo toca el ledger).
 * - `pending_review`: salió y falta cualquiera de las dos certezas.
 * - `never`: aceptado por la DIAN (en la fila, en el ledger o por GetStatus).
 */
export function classifyDiscardedNumber(
  doc: ReleasableDocument | null | undefined,
  reason: NumberRecycleReason,
  evidence: DiscardEvidence = {},
): 'available' | 'pending_review' | 'never' {
  if (reason === 'document_creation_failed') return 'available';
  if (!doc) return 'never';
  const ledger = evidence.ledger_statuses ?? [];
  if (
    doc.status === 'accepted' ||
    doc.transmission_status === 'accepted' ||
    doc.dian_status === 'accepted' ||
    ledger.includes('accepted') ||
    evidence.dian_verdict === 'accepted'
  ) {
    return 'never';
  }
  if (!documentLeftForDian(doc, evidence)) {
    // Un «rechazo anulado» sin rastro de envío no existe: algo no cuadra.
    return reason === 'dian_rejected_voided' ? 'pending_review' : 'available';
  }
  const last_ledger = ledger.length ? ledger[ledger.length - 1] : null;
  const ledger_rejected = last_ledger === 'rejected';
  return ledger_rejected && evidence.dian_verdict === 'rejected'
    ? 'available'
    : 'pending_review';
}

/**
 * ¿El número de este documento vuelve a la bolsa por `reason`? Atajo de
 * {@link classifyDiscardedNumber} (solo `available` libera).
 */
export function canReleaseDocumentNumber(
  doc: ReleasableDocument | null | undefined,
  reason: NumberRecycleReason,
  evidence: DiscardEvidence = {},
): boolean {
  return classifyDiscardedNumber(doc, reason, evidence) === 'available';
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
  /** `available` (por defecto) o `pending_review` (no se reutiliza). */
  status?: Extract<NumberRecycleStatus, 'available' | 'pending_review'>;
  /** Usuario que descartó el documento; sin usuario lo liberó el sistema. */
  released_by_user_id?: number | null;
  /** Detalle libre para la auditoría (p. ej. el veredicto de la DIAN). */
  note?: string | null;
}

/**
 * P7 · ¿Ese prefijo+número ya está tomado por el EMISOR FISCAL (entidad
 * contable)? La DIAN numera por (NIT, prefijo): un número que aceptó con un
 * prefijo —desde cualquier resolución, tienda o serie compartida de la misma
 * entidad— queda quemado en ese prefijo. Cuenta como tomado: cualquier
 * documento de la entidad con ese número (aceptado, pendiente, rechazado que se
 * corrige o descartado que lo conserva) y cualquier registro abierto
 * (disponible, en revisión o quemado). Devuelve los números tomados de
 * `[from, to]`.
 *
 * Alcance por EMISOR (NIT), NO por organización (decisión de Rafael,
 * 11-dic-2026): dos tiendas con NIT distinto pueden compartir prefijo y cada
 * una numera 1, 2, 3… sin saltarse los números de la otra. Las entidades
 * hermanas con el MISMO NIT (`sameIssuerEntityIds`) sí se leen juntas: si sus
 * rangos se cruzan (dato heredado o carrera), ninguna emite un número que la
 * otra ya emitió, quemó o reservó. Sin NIT legible, solo la propia entidad.
 */
export async function takenNumbersForIssuer(
  client: any,
  params: {
    accounting_entity_id: number;
    /** Ya calculado por el llamador (evita releer el NIT en cada ventana). */
    issuer_entity_ids?: number[];
    prefix: string | null | undefined;
    from: number;
    to: number;
    /** Registro propio que se está evaluando (no se cuenta a sí mismo). */
    exclude_recycle_id?: number | null;
    /** Documento propio que se está evaluando. */
    exclude_document_id?: number | null;
    /** Reserva de la propia resolución (no se cuenta a sí misma). */
    exclude_resolution_id?: number | null;
  },
): Promise<Set<number>> {
  const prefix = params.prefix ?? '';
  const taken = new Set<number>();
  if (params.to < params.from) return taken;
  const names: string[] = [];
  for (let n = params.from; n <= params.to; n++) names.push(`${prefix}${n}`);
  const issuer = {
    in:
      params.issuer_entity_ids ??
      (await sameIssuerEntityIds(client, {
        accounting_entity_id: params.accounting_entity_id,
      })),
  };
  const docs: Array<{ invoice_number: string | null }> =
    (await client.invoices.findMany({
      where: {
        accounting_entity_id: issuer,
        invoice_number: { in: names },
        ...(params.exclude_document_id != null
          ? { id: { not: params.exclude_document_id } }
          : {}),
      },
      select: { invoice_number: true },
    })) ?? [];
  for (const d of docs) {
    const n = consecutiveOf(d.invoice_number, prefix);
    if (n != null) taken.add(n);
  }
  if (client.invoice_number_recycles) {
    const records: Array<{ number: number }> =
      (await client.invoice_number_recycles.findMany({
        where: {
          accounting_entity_id: issuer,
          prefix,
          number: { gte: params.from, lte: params.to },
          status: { in: BLOCKING_RECYCLE_STATUSES },
          ...(params.exclude_recycle_id != null
            ? { id: { not: params.exclude_recycle_id } }
            : {}),
        },
        select: { number: true },
      })) ?? [];
    for (const r of records) taken.add(r.number);
  }
  // r3 · P0: la reserva del emisor es la garantía dura de que dos
  // resoluciones con el mismo prefijo no entregan el mismo número. Aquí se lee
  // para no proponer un número que otra transacción ya reservó.
  if (typeof client.invoice_number_reservations?.findMany === 'function') {
    const reserved: Array<{ number: number }> =
      (await client.invoice_number_reservations.findMany({
        where: {
          accounting_entity_id: issuer,
          prefix,
          number: { gte: params.from, lte: params.to },
          ...(params.exclude_resolution_id != null
            ? { resolution_id: { not: params.exclude_resolution_id } }
            : {}),
        },
        select: { number: true },
      })) ?? [];
    for (const r of reserved) taken.add(r.number);
  }
  return taken;
}

/**
 * r3 · P0 · Suelta la reserva del emisor de un prefijo+número que va a volver a
 * la bolsa. Sin esto, el número liberado seguiría "reservado" y el generador lo
 * saltaría para siempre.
 */
export async function dropInvoiceNumberReservation(
  client: any,
  input: { accounting_entity_id: number; prefix: string | null | undefined; number: number },
): Promise<void> {
  if (typeof client?.invoice_number_reservations?.deleteMany !== 'function') return;
  await client.invoice_number_reservations.deleteMany({
    where: {
      accounting_entity_id: input.accounting_entity_id,
      prefix: input.prefix ?? '',
      number: input.number,
    },
  });
}

/**
 * Registra el número liberado. Devuelve el id del registro o `null` si no se
 * registró (fuera de rango, nunca asignado, ya registrado, otro documento del
 * EMISOR lo tiene o está quemado). Nunca lanza por un duplicado: el índice
 * único parcial ya garantiza que un número no esté abierto dos veces.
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
  // P7 · Defensa por (emisor, prefijo): ningún OTRO documento de la entidad
  // puede tener ese número y no puede estar quemado ni ya abierto.
  const taken = await takenNumbersForIssuer(client, {
    accounting_entity_id: input.accounting_entity_id,
    prefix: resolution.prefix,
    from: number,
    to: number,
    exclude_document_id: opts.exclude_document_id ?? null,
    // La reserva de ESTA resolución es la del número que estamos soltando.
    exclude_resolution_id: input.resolution_id,
  });
  if (taken.has(number)) {
    logger.warn(
      `Not releasing ${input.invoice_number}: another document or record of accounting entity ${input.accounting_entity_id} holds it`,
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
        status: input.status ?? 'available',
        source_document_id: input.source_document_id ?? null,
        released_by: input.released_by_user_id != null ? 'user' : 'system',
        released_by_user_id: input.released_by_user_id ?? null,
        note: input.note ?? null,
      },
      select: { id: true },
    });
    // r3 · P0 · el número vuelve a la bolsa: la reserva del emisor tiene que
    // soltarse o el generador lo seguiría saltando.
    if ((input.status ?? 'available') === 'available') {
      await dropInvoiceNumberReservation(client, {
        accounting_entity_id: input.accounting_entity_id,
        prefix: resolution.prefix,
        number,
      });
    }
    logger.log(
      `Released ${input.invoice_number} (resolution #${input.resolution_id}, reason ${input.reason}, ` +
        `status ${input.status ?? 'available'})`,
    );
    return created.id;
  } catch (error: any) {
    if (error?.code === 'P2002') return null; // ya estaba registrado
    throw error;
  }
}

/**
 * P7b · Marca QUEMADO un prefijo+número que la DIAN ya tiene (rechazo por
 * número duplicado). Queda registrado con el documento que lo intentó y el
 * motivo; nunca vuelve a emitirse en el emisor (entidad contable). Idempotente: si ya hay
 * un registro abierto de ese número en la resolución, lo convierte en quemado.
 */
export async function burnInvoiceNumber(
  client: any,
  input: Omit<ReleaseNumberInput, 'reason' | 'status'> & { note?: string | null },
): Promise<number | null> {
  const resolution = await client.invoice_resolutions.findUnique({
    where: { id: input.resolution_id },
    select: { id: true, prefix: true },
  });
  if (!resolution) return null;
  const number = consecutiveOf(input.invoice_number, resolution.prefix);
  if (number == null) return null;
  const open = await client.invoice_number_recycles.findFirst({
    where: {
      resolution_id: input.resolution_id,
      number,
      reused_at: null,
    },
    select: { id: true, status: true },
  });
  if (open) {
    if (open.status !== 'burned') {
      await client.invoice_number_recycles.update({
        where: { id: open.id },
        data: { status: 'burned', reason: 'dian_duplicate_number', note: input.note ?? null },
      });
    }
    return open.id;
  }
  const created = await client.invoice_number_recycles.create({
    data: {
      organization_id: input.organization_id,
      accounting_entity_id: input.accounting_entity_id,
      store_id: input.store_id,
      resolution_id: input.resolution_id,
      document_type: input.document_type as FiscalDocumentType,
      prefix: resolution.prefix ?? '',
      number,
      reason: 'dian_duplicate_number',
      status: 'burned',
      source_document_id: input.source_document_id ?? null,
      released_by: input.released_by_user_id != null ? 'user' : 'system',
      released_by_user_id: input.released_by_user_id ?? null,
      note: input.note ?? null,
    },
    select: { id: true },
  });
  logger.warn(
    `Burned ${input.invoice_number} (resolution #${input.resolution_id}): the DIAN already holds that number`,
  );
  return created.id;
}

/**
 * Regla 3 · Reserva de un prefijo+número en el EMISOR FISCAL (revisión r2,
 * hallazgo 2). Corre en la MISMA transacción que mueve el cursor: el índice
 * único `(accounting_entity_id, prefix, number)` de
 * `invoice_number_reservations` es lo que impide que dos resoluciones de la
 * misma entidad con el mismo prefijo (dos tiendas en modo ORGANIZATION, o una
 * serie heredada y una nueva) entreguen el mismo número a la vez, aunque los
 * documentos se inserten después en otra transacción. Dos entidades (NIT
 * distinto) con el mismo prefijo numeran cada una aparte.
 *
 * `INSERT … ON CONFLICT DO NOTHING` (`createMany` + `skipDuplicates`): un
 * choque NO aborta la transacción; si la otra transacción aún no confirmó,
 * Postgres espera a que termine y entonces decide.
 * - `reserved`: el número es de quien llama.
 * - `own`: ya estaba reservado por ESTA resolución (un reciclado que vuelve a
 *   salir de la resolución que lo emitió).
 * - `conflict`: lo tiene otra resolución del emisor: saltar al
 *   siguiente, nunca error al cajero.
 */
export async function reserveInvoiceNumber(
  tx: any,
  input: {
    organization_id: number;
    accounting_entity_id: number;
    store_id: number | null;
    resolution_id: number;
    document_type: FiscalDocumentType | string;
    prefix: string | null | undefined;
    number: number;
  },
): Promise<'reserved' | 'own' | 'conflict'> {
  // Dobles de prueba (sin el modelo): no hay reserva que hacer. Con el cliente
  // real el modelo SIEMPRE existe (migración 20270307090300): si faltara, es
  // un despliegue a medias y hay que fallar, no seguir a ciegas y arriesgar un
  // número duplicado.
  if (typeof tx?.invoice_number_reservations?.createMany !== 'function') {
    if (tx?.invoice_number_reservations !== undefined || tx?.$queryRaw !== undefined) {
      throw new Error('invoice_number_reservations no está disponible: falta la migración 20270307090300');
    }
    return 'reserved';
  }
  const prefix = input.prefix ?? '';
  const created = await tx.invoice_number_reservations.createMany({
    data: [
      {
        organization_id: input.organization_id,
        accounting_entity_id: input.accounting_entity_id,
        store_id: input.store_id,
        resolution_id: input.resolution_id,
        document_type: input.document_type as FiscalDocumentType,
        prefix,
        number: input.number,
      },
    ],
    skipDuplicates: true,
  });
  if (created.count === 1) return 'reserved';
  const holder = await tx.invoice_number_reservations.findFirst({
    where: { accounting_entity_id: input.accounting_entity_id, prefix, number: input.number },
    select: { resolution_id: true },
  });
  return holder?.resolution_id === input.resolution_id ? 'own' : 'conflict';
}

/** Máximo de registros a revisar por asignación (bucle acotado). */
export const MAX_RECYCLE_PROBES = 10;

/**
 * Toma el número reciclado MÁS BAJO disponible de la resolución, dentro de su
 * rango. Corre bajo el candado de la resolución del generador; el `updateMany`
 * con `status: 'available'` y `count === 1` hace la toma atómica aunque otro
 * camino se salte el candado. La resolución ya viene filtrada como activa y
 * vigente: los reciclados de una resolución vencida no se ofrecen nunca.
 *
 * P7 · Antes de devolverlo se cruza por (emisor, prefijo): si otro documento
 * de la entidad lo tiene o el número está quemado/en revisión en cualquier
 * resolución de la entidad, el registro se cierra y se prueba el siguiente.
 */
export async function takeRecycledNumber(
  tx: any,
  resolution: {
    id: number;
    accounting_entity_id: number;
    prefix: string | null;
    range_from: number;
    range_to: number;
    document_type?: string | null;
  },
  now: Date,
  organization_id: number,
  store_id: number | null = null,
): Promise<{ number: number; recycle_id: number } | null> {
  if (!tx.invoice_number_recycles) return null;
  // r2·7 · Un reciclado que no se puede reutilizar se cierra como `burned` con
  // una nota que nombra lo que lo bloquea; nunca como `reused` sin documento.
  const closeBlocked = (id: number, note: string) =>
    tx.invoice_number_recycles.update({
      where: { id },
      data: { status: 'burned', reused_at: null, note: note.slice(0, 500) },
    });
  // Mismo NIT = mismo emisor ante la DIAN: el número no puede estar en un
  // documento de ninguna entidad hermana con ese NIT.
  const issuer_entity_ids = await sameIssuerEntityIds(tx, {
    organization_id,
    accounting_entity_id: resolution.accounting_entity_id,
  });
  for (let probe = 0; probe < MAX_RECYCLE_PROBES; probe++) {
    const candidate = await tx.invoice_number_recycles.findFirst({
      where: {
        resolution_id: resolution.id,
        status: 'available',
        number: { gte: resolution.range_from, lte: resolution.range_to },
      },
      orderBy: { number: 'asc' },
      select: { id: true, number: true },
    });
    if (!candidate) return null;
    const claimed = await tx.invoice_number_recycles.updateMany({
      where: { id: candidate.id, status: 'available' },
      data: { status: 'reused', reused_at: now },
    });
    if (claimed.count !== 1) continue; // otro lo tomó: el siguiente
    const invoice_number = `${resolution.prefix ?? ''}${candidate.number}`;
    const holder = await tx.invoices.findFirst({
      where: { accounting_entity_id: { in: issuer_entity_ids }, invoice_number },
      select: { id: true },
    });
    if (holder) {
      // Nunca dos documentos con el mismo número.
      logger.warn(
        `Recycled ${invoice_number} is held by document #${holder.id}; closing the record instead of reusing it`,
      );
      await closeBlocked(candidate.id, `blocked: document #${holder.id} holds ${invoice_number}`);
      continue;
    }
    const blocked = await takenNumbersForIssuer(tx, {
      accounting_entity_id: resolution.accounting_entity_id,
      issuer_entity_ids,
      prefix: resolution.prefix,
      from: candidate.number,
      to: candidate.number,
      exclude_recycle_id: candidate.id,
      exclude_resolution_id: resolution.id,
    });
    if (blocked.has(candidate.number)) {
      // Quemado o en revisión en otra resolución con el mismo prefijo: no se
      // reutiliza nunca.
      logger.warn(
        `Recycled ${invoice_number} is burned or under review elsewhere in accounting entity ${resolution.accounting_entity_id}; not reusing it`,
      );
      await closeBlocked(
        candidate.id,
        `blocked: another record of accounting entity ${resolution.accounting_entity_id} holds ${invoice_number} (burned or pending_review)`,
      );
      continue;
    }
    const reservation = await reserveInvoiceNumber(tx, {
      organization_id,
      accounting_entity_id: resolution.accounting_entity_id,
      store_id,
      resolution_id: resolution.id,
      document_type: resolution.document_type ?? 'sales_invoice',
      prefix: resolution.prefix,
      number: candidate.number,
    });
    if (reservation === 'conflict') {
      logger.warn(
        `Recycled ${invoice_number} is reserved by another resolution of accounting entity ${resolution.accounting_entity_id}; not reusing it`,
      );
      await closeBlocked(
        candidate.id,
        `blocked: ${invoice_number} is reserved by another resolution of accounting entity ${resolution.accounting_entity_id}`,
      );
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
    where: { id: recycle_id, status: 'reused', reused_by_document_id: null },
    data: { status: 'available', reused_at: null },
  });
}

/**
 * Descarta el número de un documento que se borra, descarta o anula (R5b):
 * - `available`: lo libera y, si el documento sigue existiendo
 *   (descartado/anulado), le quita el número en la MISMA transacción para que
 *   el único `(tienda|entidad, tipo, número)` no impida reutilizarlo.
 * - `pending_review`: lo registra para revisión manual SIN liberarlo; el
 *   documento conserva su número.
 * - `never`: no hace nada (aceptado por la DIAN).
 * El número original queda trazado (prefijo, número, `source_document_id`,
 * quién y cuándo).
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
  opts: {
    document_survives: boolean;
    evidence?: DiscardEvidence;
    released_by_user_id?: number | null;
  },
): Promise<number | null> {
  if (!doc.invoice_number || doc.resolution_id == null) return null;
  const outcome = classifyDiscardedNumber(doc, reason, opts.evidence);
  if (outcome === 'never') return null;
  const document_type = (doc.fiscal_document_type ??
    doc.invoice_type ??
    'sales_invoice') as FiscalDocumentType;
  const base = {
    organization_id: doc.organization_id,
    accounting_entity_id: doc.accounting_entity_id,
    store_id: doc.store_id,
    resolution_id: doc.resolution_id,
    document_type,
    invoice_number: doc.invoice_number,
    source_document_id: doc.id,
    released_by_user_id: opts.released_by_user_id ?? null,
  };
  if (outcome === 'pending_review') {
    // El documento conserva su número (la DIAN pudo haberlo recibido); el
    // registro solo lo deja visible para la revisión manual.
    return releaseInvoiceNumber(
      tx,
      {
        ...base,
        reason: 'discarded_dian_unknown',
        status: 'pending_review',
        note: `dian_verdict=${opts.evidence?.dian_verdict ?? 'not_queried'}`,
      },
      { exclude_document_id: doc.id },
    );
  }
  const recycle_id = await releaseInvoiceNumber(
    tx,
    { ...base, reason },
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
