import { withJobOrigin, JobOriginSource } from '../../../../common/queue/job-origin';
import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AutoEntryEventData } from './auto-entry.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../../common/errors/error-codes';

export const ACCOUNTING_ENTRY_RETRY_QUEUE = 'accounting-entry-retry';

/**
 * QUI-1419 — inicio del mensaje de un asiento que espera a otro (el pago de un gasto,
 * a su aprobación). No se reintenta solo: se reintenta cuando entra el que espera.
 */
export const WAITS_FOR_ENTRY = 'WAITS_FOR_ENTRY';

export interface AccountingEntryRetryJob {
  failure_id: number;
}

/**
 * CP-PURCHASE-TRANSPARENCY C.9 — los CUATRO caminos por los que una operación
 * de negocio se completa SIN asiento contable y sin que nadie lance.
 *
 * Antes de este paso los cuatro eran indistinguibles: `postAutoEntry` devolvía
 * `null`, el listener imprimía «Auto-entry created» igual y
 * `accounting_entry_failures` quedaba vacía. Medido contra la base de
 * desarrollo: 21 de 79 recepciones sin asiento y CERO filas de fallo.
 *
 * El prefijo importa: `SKIPPED_*` marca una omisión que NO se re-encola sola
 * (a diferencia de un fallo real, que sí encola reintento). Reintentar una
 * omisión legítima —el flujo está apagado a propósito— sería ruido.
 *
 * - `SKIPPED_ZERO_AMOUNT`     el monto del evento es cero o negativo: no hay
 *                              nada que contabilizar. Omisión correcta, pero
 *                              tiene que ser visible para poder cuadrar conteos.
 * - `SKIPPED_FLOW_DISABLED`   el subflujo contable está apagado para la
 *                              organización/tienda (decisión de configuración).
 * - `SKIPPED_AREA_INACTIVE`   el área fiscal `accounting` está inactiva
 *                              (red de seguridad de `postAutoEntry`).
 * - `SKIPPED_MISSING_MAPPING` menos de dos líneas válidas: falta la clave de
 *                              mapeo o la cuenta PUC. Es un DEFECTO de
 *                              configuración contable, no una decisión.
 * - `SKIPPED_PARTIAL_COVERAGE_UNSCALABLE` factura de una orden a medio
 *                              pagar cuyo asiento no se puede escalar al saldo
 *                              no cubierto (asiento de entrada descuadrado o
 *                              retención mayor que el saldo). Postearla
 *                              completa duplicaría lo ya reconocido por los
 *                              pagos; requiere revisión manual.
 * - `DETECTED_TAX_MISMATCH`   F-111 (CP-pos-exclusive-tax-double-charge) —
 *                              EXCEPCIÓN deliberada al contrato `SKIPPED_*`
 *                              de arriba: acá NO se omitió nada, el asiento
 *                              SÍ se creó y la línea de impuesto SÍ se
 *                              emitió con el monto declarado (la venta no se
 *                              bloquea, decisión del dueño del producto).
 *                              `AutoEntryService.resolveTaxLines` la usa
 *                              cuando el impuesto declarado (`tax_amount`,
 *                              escrito por el resolver de impuestos) se
 *                              desvía más de `TAX_MISMATCH_TOLERANCE_CENTS`
 *                              del impuesto esperado (`tax_rate ×
 *                              taxable_amount`, ambos escritos por el
 *                              escritor de la línea de venta) — dos fuentes
 *                              independientes que en el defecto real
 *                              (IVA exclusivo aplicado dos veces) divergen.
 *                              Se reusa `recordSkip` (nunca `recordFailure`)
 *                              porque tampoco corresponde encolar un
 *                              reintento: no hay nada que reintentar, el
 *                              asiento ya quedó posteado y balanceado.
 * - `DETECTED_ENTITY_ACCOUNT_FALLBACK` r3 H6 — misma excepción que la
 *                              anterior: el asiento SÍ se creó, pero la
 *                              cuenta propia de la entidad (p. ej. categoría
 *                              de gasto, compartida por toda la organización)
 *                              no es auxiliar activa en el PUC de la entidad
 *                              contable de esta tienda, así que la línea fue
 *                              al mapeo por defecto. Queda visible en la
 *                              bandeja para que el contador cree la cuenta o
 *                              corrija la de la entidad; no hay reintento
 *                              que hacer.
 * - `DETECTED_DEFAULT_EQUIVALENT` D3 — informativo: la cuenta del sistema de
 *                              una clave significa otra cosa en el plan y el
 *                              asiento usó la única cuenta equivalente del
 *                              plan. Una fila por clave y entidad contable (`source_id` =
 *                              `accounting_entity.id` del asiento).
 * - `DETECTED_ACCOUNT_SUSPENSE` P1 = B — el asiento SÍ se creó, pero una
 *                              línea fue a la transitoria «Partidas por
 *                              Clasificar» (289590) porque su cuenta no
 *                              corresponde al concepto en el plan (o no
 *                              recibe movimientos). El detalle dice el flujo,
 *                              la clave, el motivo y cómo reclasificar. Sin
 *                              reintento: hay que reclasificar con un asiento
 *                              manual y elegir la cuenta en Mapeos.
 * - `SKIPPED_SELF_WITHHOLDING_REVERSAL_FAILED` R6 — la reversa de la
 *                              autorretención de una factura (nota crédito,
 *                              reembolso o devolución) no se pudo preparar o
 *                              postear. El asiento de la nota/reembolso sigue
 *                              su curso; hay que reclasificar la autorretención
 *                              con un asiento manual. Sin reintento.
 * - `DETECTED_DEFAULT_ACCOUNT_NAME_MISMATCH` H1 r10 — histórico (filas viejas);
 *                              ya no se emite.
 * - `SKIPPED_ORIGIN_UNPOSTED` u3-21 (Q23 = B) — abono registrado en Cartera
 *                              sobre una CxC cuyo débito a la cartera no está
 *                              en contabilidad (venta a crédito sin
 *                              `credit_sale.created` ni factura, u origen que
 *                              no se puede comprobar). El abono quedó
 *                              registrado; asentarlo acreditaría una cartera
 *                              nunca debitada. Sin reintento automático.
 *                              QUI-1399: también el pago o la cancelación de
 *                              un anticipo cuya entrega se omitió.
 */
export type AutoEntrySkipCause =
  | 'SKIPPED_ZERO_AMOUNT'
  | 'SKIPPED_FLOW_DISABLED'
  | 'SKIPPED_AREA_INACTIVE'
  | 'SKIPPED_MISSING_MAPPING'
  | 'SKIPPED_SALE_COST_NOT_BOOKED'
  | 'SKIPPED_PARTIAL_COVERAGE_UNSCALABLE'
  | 'SKIPPED_SELF_WITHHOLDING_REVERSAL_FAILED'
  | 'SKIPPED_ORIGIN_UNPOSTED'
  | 'DETECTED_TAX_MISMATCH'
  | 'DETECTED_ENTITY_ACCOUNT_FALLBACK'
  | 'DETECTED_DEFAULT_ACCOUNT_NAME_MISMATCH'
  | 'DETECTED_DEFAULT_EQUIVALENT'
  | 'DETECTED_ACCOUNT_SUSPENSE';

/** QUI-1440 — un documento con un asiento por libro tiene una fila por libro. */
function sameBook(event: unknown): Prisma.accounting_entry_failuresWhereInput {
  const { one_per_book, accounting_entity_id } = (event ?? {}) as Partial<AutoEntryEventData>;
  return one_per_book && accounting_entity_id
    ? { event_payload: { path: ['accounting_entity_id'], equals: accounting_entity_id } }
    : {};
}

/** Contexto mínimo para dejar rastro de una omisión sin asiento. */
export interface AutoEntrySkipRecord {
  organization_id: number;
  store_id?: number | null;
  /** `source_type` del asiento que NO se creó (p.ej. `purchase_order.received`). */
  source_type: string;
  /** Id del hecho de negocio omitido (recepción, ajuste, factura…). */
  source_id?: number | null;
  cause: AutoEntrySkipCause;
  /** Detalle legible: qué se evaluó y con qué resultado. */
  detail: string;
  /** Payload del evento, para poder reprocesar cuando la causa se corrija. */
  event_payload?: unknown;
}

/**
 * Observabilidad de asientos automáticos fallidos.
 *
 * Antes, cualquier fallo dentro de `AutoEntryService.createAutoEntry` (mapping
 * o cuenta PUC inexistente, período cerrado, error de BD) se perdía: el
 * try/catch del AccountingEventsListener solo lo logueaba y el asiento nunca
 * se creaba, sin rastro recuperable. Este servicio persiste el evento crudo +
 * el error en `accounting_entry_failures` y encola un reintento en la cola
 * BullMQ `accounting-entry-retry`. El reintento es seguro porque
 * `createAutoEntry` es idempotente por `(source_type, source_id, entity)`.
 *
 * C2: cuando el fallo viene de un período fiscal CERRADO
 * (`FISCAL_PERIOD_CLOSED`), el reintento NO se encola: postear retroactivamente
 * sobre un mes cerrado rompe la contabilidad ya emitida (declaraciones,
 * exógena, informes). El fallo se persiste igual para auditoría pero el job
 * BullMQ se omite. La detección usa el `error_code` del `VendixHttpException`
 * y un fallback por substring del mensaje para tolerar serializaciones JSON.
 */
@Injectable()
export class AccountingEntryFailureService {
  private readonly logger = new Logger(AccountingEntryFailureService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    @InjectQueue(ACCOUNTING_ENTRY_RETRY_QUEUE)
    private readonly retry_queue: Queue,
  ) {}

  /**
   * Devuelve true si el error proviene de un período fiscal cerrado y por
   * tanto NO debe encolarse un reintento automático (el posteo retroactivo
   * sobre un mes cerrado es incorrecto y la fila queda solo como auditoría).
   *
   * Detección por dos vías (en orden):
   * 1. `error instanceof VendixHttpException` con `errorCode ===
   *    ErrorCodes.FISCAL_PERIOD_CLOSED.code` — caso ideal cuando el servicio
   *    lanzó la excepción tipada.
   * 2. Fallback por substring del mensaje: tolerante si la excepción fue
   *    serializada (p.ej. por `JSON.stringify` en el caller) o re-empaquetada
   *    por el global filter.
   */
  private isClosedPeriodError(error: Error): boolean {
    const targetCode = ErrorCodes.FISCAL_PERIOD_CLOSED.code;
    if (error instanceof VendixHttpException) {
      if ((error as VendixHttpException).errorCode === targetCode) return true;
    }
    const message = error?.message ?? String(error);
    return message.includes(targetCode);
  }

  /**
   * Best-effort: registra el fallo y encola el reintento. NUNCA lanza — el
   * llamador (createAutoEntry) re-lanza el error original para preservar el
   * logging y las semánticas existentes; registrar el fallo no debe enmascarar
   * la causa raíz.
   */
  async recordFailure(
    event_data: AutoEntryEventData,
    error: Error,
  ): Promise<void> {
    try {
      // `withoutScope()` a propósito: se registra desde listeners y jobs que
      // corren fuera de una petición; el tenant viaja en `event_data`.
      const db = this.prisma.withoutScope();
      const is_closed_period = this.isClosedPeriodError(error);
      const waits_for_entry = (error?.message ?? '').startsWith(WAITS_FOR_ENTRY);
      // Dedup: si ya hay un fallo NO resuelto para el mismo origen, solo se
      // incrementa el contador de intentos (no se apila otro job/fila).
      const existing = event_data.source_id
        ? await db.accounting_entry_failures.findFirst({
            where: {
              organization_id: event_data.organization_id,
              source_type: event_data.source_type,
              source_id: event_data.source_id,
              // QUI-1451 — un asiento por tienda del mismo documento.
              ...(event_data.one_per_store && {
                store_id: event_data.store_id ?? null,
              }),
              ...sameBook(event_data),
              resolved_at: null,
            },
            select: { id: true, event_payload: true },
          })
        : null;
      // QUI-1399: la fila apartada de un asiento en camino pasa a ser este fallo.
      const is_reserved =
        (existing?.event_payload as { reserved?: boolean } | null | undefined)
          ?.reserved === true;

      if (existing && !is_reserved) {
        await db.accounting_entry_failures.update({
          where: { id: existing.id },
          data: {
            attempt_count: { increment: 1 },
            error_message: error.message ?? String(error),
          },
        });
        // Si el primer fallo era reintable y este intento ya detectó período
        // cerrado, no encolar más.
        if (is_closed_period) {
          this.logger.warn(
            `Failure #${existing.id} for ${event_data.source_type}#${
              event_data.source_id ?? '?'
            } now classified as FISCAL_PERIOD_CLOSED — skipping retry.`,
          );
        }
        return;
      }

      const failure = {
        event_payload: {
          ...event_data,
          accounts_validated: true,
        } as unknown as Prisma.InputJsonValue,
        error_message: error.message ?? String(error),
      };
      const row = existing
        ? await db.accounting_entry_failures.update({
            where: { id: existing.id },
            data: failure,
          })
        : await db.accounting_entry_failures.create({
            data: {
              organization_id: event_data.organization_id,
              store_id: event_data.store_id ?? null,
              handler_key: event_data.source_type,
              source_type: event_data.source_type,
              source_id: event_data.source_id ?? null,
              ...failure,
            },
          });
      if (is_closed_period) {
        // C2: NO encolar reintento. La fila queda como bitácora de auditoría.
        this.logger.warn(
          `Recorded auto-entry failure #${row.id} for ${event_data.source_type}` +
            `#${event_data.source_id ?? '?'} — FISCAL_PERIOD_CLOSED, no retry queued.`,
        );
        return;
      }
      if (waits_for_entry) {
        this.logger.warn(`Recorded auto-entry #${row.id}: ${error.message}`);
        return;
      }
      await this.enqueueRetry(row.id);
      this.logger.warn(
        `Recorded auto-entry failure #${row.id} for ${event_data.source_type}` +
          `#${event_data.source_id ?? '?'} and enqueued retry: ${error.message}`,
      );
    } catch (persistError: any) {
      // Ni siquiera pudimos persistir el fallo: queda al menos en el log.
      this.logger.error(
        `Could not persist auto-entry failure for ${event_data.source_type}` +
          `#${event_data.source_id ?? '?'}: ${persistError.message}`,
      );
    }
  }

  /**
   * QUI-1399 — aparta la fila de un asiento que se hará al terminar la
   * transacción. Si el servidor se detiene antes, queda en la bandeja para
   * reintentarla. Se escribe dentro de `transaction` y lanza si no puede.
   * `releaseReserved` la cierra al asentar; un fallo o una omisión la reemplaza.
   */
  async reserve(
    event_data: AutoEntryEventData,
    transaction: Prisma.TransactionClient,
  ): Promise<void> {
    await transaction.accounting_entry_failures.create({
      data: {
        organization_id: event_data.organization_id,
        store_id: event_data.store_id ?? null,
        handler_key: event_data.source_type,
        source_type: event_data.source_type,
        source_id: event_data.source_id ?? null,
        event_payload: {
          ...event_data,
          accounts_validated: true,
          reserved: true,
        } as unknown as Prisma.InputJsonValue,
        error_message:
          `${event_data.description}: su asiento se está registrando. ` +
          'Si sigue aquí después de unos minutos, reinténtalo.',
      },
    });
  }

  /** El asiento ya quedó: cierra la fila que se había apartado para él. */
  async releaseReserved(source: {
    organization_id: number;
    source_type: string;
    source_id: number;
  }): Promise<void> {
    await this.prisma.withoutScope().accounting_entry_failures.updateMany({
      where: {
        organization_id: source.organization_id,
        source_type: source.source_type,
        source_id: source.source_id,
        resolved_at: null,
        event_payload: { path: ['reserved'], equals: true },
      },
      data: { resolved_at: new Date() },
    });
  }

  /**
   * CP-PURCHASE-TRANSPARENCY C.9 — deja rastro de un asiento OMITIDO.
   *
   * `recordFailure` cubre el fallo que lanza. Esto cubre lo contrario: los
   * cuatro caminos por los que `postAutoEntry` devuelve `null` (o el listener
   * ni siquiera lo llama) y la operación de negocio se completa sin asiento.
   * El silencio deja de ser un estado posible: siempre queda fila.
   *
   * Diferencias con `recordFailure`, deliberadas:
   * - `error_message` va PREFIJADO por la causa (`SKIPPED_*: …`), para que la
   *   consulta forense distinga «apagado a propósito» de «falló».
   * - NUNCA encola reintento. Una omisión no se reintenta sola; se corrige la
   *   causa (encender el flujo, mapear la cuenta) y se reintenta a mano desde
   *   `store/accounting/entry-failures/:id/retry`.
   * - `resolved_at` queda nulo, así que la fila aparece en la bandeja de
   *   `listUnresolved` hasta que alguien la atienda.
   *
   * Dedup por `(organization_id, source_type, source_id, resolved_at null)`,
   * el MISMO predicado de `recordFailure`: si el hecho ya tenía fila abierta
   * —porque falló antes, o porque se reintentó y volvió a omitirse— se
   * incrementa `attempt_count` y se reescribe el mensaje con la causa vigente,
   * en vez de apilar filas por el mismo hecho.
   *
   * Best-effort: nunca lanza. Registrar la omisión no puede tumbar la
   * operación de negocio que ya se completó.
   *
   * Con `transaction` (QUI-1243) la fila se escribe dentro de ella y, si no se
   * puede escribir, lanza: la operación de negocio aún no se ha completado y
   * la bandeja no debe hablar de algo que se revirtió.
   */
  async recordSkip(
    skip: AutoEntrySkipRecord,
    transaction?: Prisma.TransactionClient,
  ): Promise<void> {
    const message = `${skip.cause}: ${skip.detail}`;
    try {
      // `withoutScope()` a propósito: se registra desde listeners y jobs que
      // corren fuera de una petición; el tenant viaja en `skip`.
      const db = transaction ?? this.prisma.withoutScope();
      const request_id = RequestContextService.getRequestId();
      const payload = {
        ...(typeof skip.event_payload === 'object' && skip.event_payload
          ? (skip.event_payload as Record<string, unknown>)
          : { event_payload: skip.event_payload ?? null }),
        ...(Array.isArray((skip.event_payload as { lines?: unknown } | null)?.lines)
          ? { accounts_validated: true }
          : {}),
        skip_cause: skip.cause,
        // El log del contenedor se borra en cada despliegue (`docker rm`), así
        // que el identificador de correlación tiene que vivir en la fila.
        ...(request_id ? { request_id } : {}),
      } as unknown as Prisma.InputJsonValue;

      const existing =
        skip.source_id != null
          ? await db.accounting_entry_failures.findFirst({
              where: {
                organization_id: skip.organization_id,
                source_type: skip.source_type,
                source_id: skip.source_id,
                ...((skip.event_payload as { one_per_store?: true } | null)
                  ?.one_per_store && { store_id: skip.store_id ?? null }),
                ...sameBook(skip.event_payload),
                resolved_at: null,
              },
              select: { id: true },
            })
          : null;

      if (existing) {
        await db.accounting_entry_failures.update({
          where: { id: existing.id },
          data: {
            attempt_count: { increment: 1 },
            error_message: message,
            event_payload: payload,
          },
        });
        this.logger.warn(
          `Auto-entry SKIPPED (${skip.cause}) for ${skip.source_type}#${
            skip.source_id ?? '?'
          } — updated failure row #${existing.id}. ${skip.detail}`,
        );
        return;
      }

      const row = await db.accounting_entry_failures.create({
        data: {
          organization_id: skip.organization_id,
          store_id: skip.store_id ?? null,
          handler_key: skip.source_type,
          source_type: skip.source_type,
          source_id: skip.source_id ?? null,
          event_payload: payload,
          error_message: message,
        },
      });
      this.logger.warn(
        `Auto-entry SKIPPED (${skip.cause}) for ${skip.source_type}#${
          skip.source_id ?? '?'
        } — recorded row #${row.id}, no retry queued. ${skip.detail}`,
      );
    } catch (persistError: any) {
      if (transaction) throw persistError;
      this.logger.error(
        `Could not persist auto-entry skip (${skip.cause}) for ${skip.source_type}` +
          `#${skip.source_id ?? '?'}: ${persistError.message}`,
      );
    }
  }

  /** QUI-1419 — reintenta lo que esperaba a un asiento que ya entró. */
  async retryWaiting(where: {
    organization_id: number;
    source_id: number;
    source_types: string[];
  }): Promise<void> {
    const rows = await this.prisma.withoutScope().accounting_entry_failures.findMany({
      where: {
        organization_id: where.organization_id,
        source_id: where.source_id,
        source_type: { in: where.source_types },
        resolved_at: null,
        error_message: { startsWith: WAITS_FOR_ENTRY },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    for (const row of rows) await this.enqueueRetry(row.id);
  }

  async enqueueRetry(
    failure_id: number,
    source: JobOriginSource = 'system:asientos-automaticos',
  ): Promise<void> {
    await this.retry_queue.add(
      'retry',
      withJobOrigin({ failure_id } as AccountingEntryRetryJob, source),
      {
        attempts: 5,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 500 },
      },
    );
  }

  /**
   * Vuelve a encolar los asientos que fallaron para esos documentos y siguen
   * sin resolver. Las omisiones y los avisos (`SKIPPED_*`, `DETECTED_*`) no se
   * tocan: no son fallos. Devuelve cuántos encoló.
   */
  async retryFailedSources(
    organization_id: number,
    source_type: string,
    source_ids: number[],
    source: JobOriginSource,
  ): Promise<number> {
    if (source_ids.length === 0) return 0;
    const failures = await this.prisma
      .withoutScope()
      .accounting_entry_failures.findMany({
        where: {
          organization_id,
          source_type,
          source_id: { in: source_ids },
          resolved_at: null,
          NOT: [
            { error_message: { startsWith: 'SKIPPED_' } },
            { error_message: { startsWith: 'DETECTED_' } },
          ],
        },
        select: { id: true },
      });
    for (const failure of failures) await this.enqueueRetry(failure.id, source);
    return failures.length;
  }

  /**
   * Filtro de tenant para las lecturas que vienen de una petición (C-04,
   * FQ1-TQ1.1). La tabla no está registrada en `StorePrismaService`, así que
   * `withoutScope()` no filtra nada por sí solo: el predicado se arma aquí con
   * el contexto de la petición. La tienda ve sus fallos y los de la
   * organización sin tienda (`store_id null`, p.ej. eventos aprobados desde el
   * panel de la organización); nunca los de otra tienda ni de otra
   * organización. Sin organización en el contexto no hay tenant: devuelve
   * `null` y el llamador responde vacío / no encontrado.
   */
  private currentTenantWhere(): Prisma.accounting_entry_failuresWhereInput | null {
    const organization_id = RequestContextService.getOrganizationId();
    if (!organization_id) return null;
    const store_id = RequestContextService.getStoreId();
    return {
      organization_id,
      ...(store_id ? { OR: [{ store_id }, { store_id: null }] } : {}),
    };
  }

  /** Fallos no resueltos del tenant de la petición (organización y tienda). */
  async listUnresolved(page = 1, limit = 20) {
    const tenant_where = this.currentTenantWhere();
    if (!tenant_where) return { data: [], total: 0, page, limit };
    const db = this.prisma.withoutScope();
    const skip = (Math.max(1, page) - 1) * limit;
    const where: Prisma.accounting_entry_failuresWhereInput = {
      ...tenant_where,
      resolved_at: null,
    };
    const [data, total] = await Promise.all([
      db.accounting_entry_failures.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip,
        take: limit,
      }),
      db.accounting_entry_failures.count({ where }),
    ]);
    return { data, total, page, limit };
  }

  /**
   * Un fallo del tenant de la petición. Si no existe o es de otra tienda u
   * organización → 404 `ACC_ENTRY_FAILURE_NOT_FOUND` (mismo error en ambos
   * casos para no revelar que el id existe en otro tenant).
   */
  async findOneForCurrentTenant(id: number) {
    const tenant_where = this.currentTenantWhere();
    const failure = tenant_where
      ? await this.prisma.withoutScope().accounting_entry_failures.findFirst({
          where: { ...tenant_where, id },
        })
      : null;
    if (!failure) {
      throw new VendixHttpException(ErrorCodes.ACC_ENTRY_FAILURE_NOT_FOUND);
    }
    return failure;
  }

  /**
   * Nombres de tienda para mostrar fallos sin ids (R4 · DT-68). Solo tiendas
   * de la organización de la petición: un id ajeno no devuelve nombre.
   */
  async storeNamesForCurrentTenant(
    store_ids: number[],
  ): Promise<Map<number, string>> {
    const organization_id = RequestContextService.getOrganizationId();
    const ids = [...new Set(store_ids.filter((id) => Number.isInteger(id)))];
    if (!organization_id || ids.length === 0) return new Map();
    const stores = await this.prisma.withoutScope().stores.findMany({
      where: { organization_id, id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(stores.map((s) => [s.id, s.name]));
  }

  /**
   * Lectura SIN filtro de tenant. Solo para el worker de reintentos
   * (`AccountingEntryRetryProcessor`), que corre fuera de una petición y
   * recibe el id desde la cola. Las rutas HTTP usan
   * `findOneForCurrentTenant`.
   */
  async findOne(id: number) {
    return this.prisma
      .withoutScope()
      .accounting_entry_failures.findUnique({ where: { id } });
  }

  async markResolved(id: number): Promise<void> {
    await this.prisma.withoutScope().accounting_entry_failures.update({
      where: { id },
      data: { resolved_at: new Date() },
    });
  }

  async recordAttempt(id: number, error: Error): Promise<void> {
    await this.prisma.withoutScope().accounting_entry_failures.update({
      where: { id },
      data: {
        attempt_count: { increment: 1 },
        error_message: error.message ?? String(error),
      },
    });
  }
}
