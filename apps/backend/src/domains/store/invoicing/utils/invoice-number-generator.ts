import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { TechnicalKeyVaultService } from '@common/services/technical-key-vault.service';
import {
  internalSeriesPrefixFor,
  isWellFormedTechnicalKey,
  normalizeTechnicalKey,
  requirementsFor,
  TECHNICAL_KEY_LENGTHS,
  TECHNICAL_KEY_LENGTHS_LABEL,
} from '../fiscal-document-requirements';
import {
  ACTIVE_RESOLUTION_ORDER_BY,
  findStoreDormantInternalSeries,
  listStoreResolutionCandidates,
  lockResolutionRow,
  lockResolutionSeries,
  pickInternalSeriesPrefix,
  resolveStoreNumberingScope,
  storeOwnershipCondition,
  type ResolutionCandidate,
  type StoreNumberingScope,
} from './resolution-selection.util';
import {
  linkRecycledNumber,
  releaseInvoiceNumber,
  restoreRecycledNumber,
  reserveInvoiceNumber,
  takeRecycledNumber,
  takenNumbersForIssuer,
} from './invoice-number-recycle.util';
import {
  issuerLockPrefix,
  lockSameIssuerNumberingPrefixes,
  sameIssuerEntityIds,
} from './same-issuer-numbering.util';
import {
  RESOLUTION_THRESHOLD_EVENT,
  type ResolutionThresholdNotice,
} from './resolution-threshold-notice';
import { RANGE_BOUND } from '../resolutions/dto/create-resolution.dto';
import {
  buildEstablishmentResolutionMissing,
  isEstablishmentDocumentType,
} from './establishment-resolution.util';
import { currentFiscalEntityId } from './current-fiscal-entity.util';

type FiscalDocumentType =
  | 'sales_invoice'
  | 'credit_note'
  | 'debit_note'
  | 'support_document'
  | 'support_adjustment_note'
  | 'payroll'
  | 'payroll_adjustment'
  | 'pos_equivalent_document'
  | 'equivalent_adjustment_note';

type GenerateNextNumberOptions =
  | number
  | {
      resolution_id?: number;
      document_type?: FiscalDocumentType;
      accounting_entity_id?: number;
      organization_id?: number;
      store_id?: number | null;
    };

/** Lo que devuelve el generador. */
export interface GeneratedNumber {
  invoice_number: string;
  resolution_id: number;
  /** R5 · Registro de `invoice_number_recycles` si el número es reutilizado. */
  recycle_id?: number | null;
}

/** Por qué se saltó una candidata (R1). */
export type SkipReason =
  | 'exhausted'
  | 'expired'
  | 'inactive'
  | 'technical_key';

export interface SkippedCandidate {
  row: any;
  reason: SkipReason;
  technical_key_length?: number;
}

interface AllocationOutcome {
  /** Fila usada, con el cursor ya movido (si no fue un reciclado). */
  row: any;
  number: number;
  recycle_id: number | null;
  /** Cursor antes de asignar; `null` si el número fue reciclado. */
  cursor_before: number | null;
  /** Siguiente candidata en la fila (R4: el aviso la nombra). */
  next: any | null;
  /** Tienda que emitió (el aviso va a ella aunque la fila sea compartida). */
  emitting_store_id?: number | null;
}

/**
 * Máximo de consecutivos ya tomados por el emisor (P7: mismo NIT y prefijo en
 * cualquier resolución, tienda o serie compartida, o quemados) que se saltan en
 * una asignación. Se revisan por ventanas de {@link TAKEN_NUMBER_WINDOW}.
 */
export const MAX_TAKEN_NUMBER_SKIPS = 1000;
/** Tamaño de cada consulta de números tomados (una ida a la base por ventana). */
export const TAKEN_NUMBER_WINDOW = 100;

/**
 * R4 · Umbrales de aviso. Mismos valores que el job diario
 * (`RESOLUTION_LOW_PERCENT`, `RESOLUTION_EXPIRY_ALERT_DAYS` en
 * `jobs/fiscal-alerts.job.ts`); aquí el aviso sale en el momento en que una
 * emisión cruza el umbral.
 */
export const RESOLUTION_LOW_RANGE_ALERT_PERCENT = 10;
export const RESOLUTION_EXPIRY_ALERT_DAYS_AHEAD = 30;

export {
  RESOLUTION_THRESHOLD_EVENT,
  type ResolutionThresholdNotice,
} from './resolution-threshold-notice';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Motivo por el que una fila releída tras el candado ya no sirve. */
export function unusableReason(row: any, now: Date): SkipReason | null {
  if (!row || !row.is_active || row.archived_at) return 'inactive';
  if (
    new Date(row.valid_to).getTime() < now.getTime() ||
    new Date(row.valid_from).getTime() > now.getTime()
  ) {
    return 'expired';
  }
  return null;
}

/**
 * R4a · Umbrales que cruzó ESTA asignación. Rango bajo: solo la emisión que
 * pasa de > 10 % a ≤ 10 % restante (una sola vez por resolución). Vencimiento:
 * dentro de los 30 días; el listener deduplica por `threshold_key`. Solo rangos
 * DIAN (las series internas no se agotan ni vencen en la práctica).
 */
export function thresholdNoticesFor(
  outcome: Pick<
    AllocationOutcome,
    'row' | 'number' | 'cursor_before' | 'next' | 'emitting_store_id'
  >,
  document_type: FiscalDocumentType,
  now: Date,
): ResolutionThresholdNotice[] {
  if (internalSeriesPrefixFor(document_type) !== null) return [];
  const row = outcome.row;
  const total = Number(row.range_to) - Number(row.range_from) + 1;
  if (!(total > 0)) return [];
  const remaining = Math.max(0, Number(row.range_to) - outcome.number);
  const percent_remaining = Math.round((remaining / total) * 1000) / 10;
  const days_left = Math.ceil((new Date(row.valid_to).getTime() - now.getTime()) / DAY_MS);
  const base = {
    store_id: outcome.emitting_store_id ?? row.store_id ?? null,
    resolution_id: row.id,
    document_type,
    prefix: row.prefix ?? null,
    resolution_number: row.resolution_number ?? null,
    range_from: Number(row.range_from),
    range_to: Number(row.range_to),
    remaining,
    percent_remaining,
    valid_to: new Date(row.valid_to).toISOString(),
    days_left,
    next: outcome.next
      ? {
          resolution_id: outcome.next.id,
          prefix: outcome.next.prefix ?? null,
          resolution_number: outcome.next.resolution_number ?? null,
        }
      : null,
  };
  const notices: ResolutionThresholdNotice[] = [];
  const threshold = (total * RESOLUTION_LOW_RANGE_ALERT_PERCENT) / 100;
  if (outcome.cursor_before != null) {
    const remaining_before = Number(row.range_to) - outcome.cursor_before;
    if (remaining_before > threshold && remaining <= threshold) {
      notices.push({
        ...base,
        kind: 'low_range',
        threshold_key: `resolution:${row.id}:low_range:${RESOLUTION_LOW_RANGE_ALERT_PERCENT}`,
      });
    }
  }
  if (days_left <= RESOLUTION_EXPIRY_ALERT_DAYS_AHEAD) {
    notices.push({
      ...base,
      kind: 'expiring',
      threshold_key: `resolution:${row.id}:expiring:${base.valid_to.slice(0, 10)}`,
    });
  }
  return notices;
}

/**
 * `range_to` con el que se ABRE una serie interna. Es deliberadamente holgado:
 * la autoampliación (`INTERNAL_SERIES_BLOCK`) queda como red de seguridad que
 * casi nunca debería dispararse, y el comerciante jamás ve su numeración
 * bloqueada ni un `range_to` que crezca de a poco. Sigue muy por debajo de
 * `RANGE_BOUND`, así que no choca con el tope que valida el resto del sistema.
 */
export const INTERNAL_SERIES_INITIAL_RANGE = 10_000_000;

/**
 * Paso de la autoampliación de una serie interna: cuántos consecutivos se
 * añaden al `range_to` cuando se agota. NO es el tamaño de apertura (ver
 * {@link INTERNAL_SERIES_INITIAL_RANGE}); no hay tope legal que respetar, el
 * bloque solo evita que ampliar sea un evento por documento.
 */
export const INTERNAL_SERIES_BLOCK = 1000;

/**
 * Años que se suman a `valid_from` para llenar `valid_to`.
 *
 * Una serie interna NO caduca: `valid_from`/`valid_to` existen porque una
 * Autorización de Numeración DIAN sí lo hace, y ponerle un año real haría que el
 * consecutivo de las notas se bloqueara solo el día del aniversario, que es
 * exactamente el bloqueo que este código existe para quitar. `valid_to` es una
 * columna NOT NULL, así que este valor (100 años) solo la llena con una fecha que en la
 * práctica nunca llega.
 */
export const INTERNAL_SERIES_VALIDITY_YEARS = 100;

/** Rótulo interno (no una autorización DIAN) de la serie con ese prefijo. */
export const internalSeriesResolutionNumber = (prefix: string): string =>
  `INTERNA-${prefix}`;

/** `valid_to` de una serie interna abierta o reactivada en `now`. */
export const internalSeriesValidTo = (now: Date): Date => {
  const valid_to = new Date(now);
  valid_to.setFullYear(valid_to.getFullYear() + INTERNAL_SERIES_VALIDITY_YEARS);
  return valid_to;
};

/**
 * Valores con los que se abre una serie interna NUEVA. Fuente única de verdad:
 * la usan tanto `provisionInternalSeries` (emisión) como la vista previa de
 * `InvoicingService.peekInternalSeries`, para que no puedan divergir.
 */
export const buildInternalSeriesDefaults = (prefix: string, now: Date) => ({
  resolution_number: internalSeriesResolutionNumber(prefix),
  prefix,
  range_from: 1,
  range_to: INTERNAL_SERIES_INITIAL_RANGE,
  current_number: 0,
  valid_from: now,
  valid_to: internalSeriesValidTo(now),
  is_active: true,
  technical_key: null as string | null,
});

@Injectable()
export class InvoiceNumberGenerator {
  private readonly logger = new Logger(InvoiceNumberGenerator.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
    // Llega por `EncryptionModule`, que es @Global. Ver la precondición de
    // `sales_invoice` más abajo: sin esto la puerta valida una columna y la
    // emisión hashea otra.
    private readonly technicalKeyVault: TechnicalKeyVaultService,
    // R4 · Avisos de umbral tras el commit. Opcional: sin emisor (tests o
    // contextos sin EventEmitterModule) la numeración no cambia.
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  /**
   * Asigna el siguiente consecutivo de la tienda para el tipo de documento.
   *
   * R1 · Recorre las candidatas activas y vigentes de la tienda en el orden
   * único (R3, `ACTIVE_RESOLUTION_ORDER_BY`): una agotada, vencida, inactiva o
   * (solo `sales_invoice`) con ClTec inutilizable se SALTA y se registra en el
   * log, sin borrarla ni desactivarla y sin mover su cursor; se usa la
   * siguiente en la MISMA transacción. Bucle acotado al número de candidatas.
   *
   * R2 · Candados en el orden único tienda → entidad → emisor → resolución
   * (la entidad solo si puede abrir serie interna; el emisor es la llave
   * (NIT, prefijo, tipo) de la guarda 017 para todos los prefijos candidatos,
   * tomada antes de leer números tomados). El de la resolución serializa una
   * fila heredada que consumen varias tiendas; tras tomarlo se relee la fila y
   * el cursor se mueve con CAS (`where current_number = leído`): si no
   * coincide, error de contención sin reintentar a ciegas ni quemar números.
   *
   * R5 · Antes de mover el cursor se reutiliza el número liberado más bajo de
   * esa resolución.
   *
   * R4 · Tras el COMMIT (nunca dentro de la transacción) avisa si la resolución
   * cruzó el umbral de rango bajo o de vencimiento; el aviso nunca bloquea.
   */
  async generateNextNumber(resolution_id?: number): Promise<GeneratedNumber>;
  async generateNextNumber(
    options?: GenerateNextNumberOptions,
  ): Promise<GeneratedNumber>;
  async generateNextNumber(
    options?: GenerateNextNumberOptions,
  ): Promise<GeneratedNumber> {
    const normalized =
      typeof options === 'number'
        ? { resolution_id: options }
        : options || {};
    const context = RequestContextService.getContext();
    const organization_id =
      normalized.organization_id ?? context?.organization_id;
    const store_id = normalized.store_id ?? context?.store_id ?? null;
    const document_type = normalized.document_type ?? 'sales_invoice';

    if (!organization_id) {
      throw new Error('Organization context is required for fiscal numbering');
    }

    const requested_entity_id =
      normalized.accounting_entity_id ??
      (
        await this.fiscalScope.resolveAccountingEntityForFiscal({
          organization_id,
          store_id,
        })
      ).id;

    const now = new Date();
    const client = this.prisma.withoutScope();
    const outcome: AllocationOutcome = await client.$transaction(
      async (tx: any) => {
        // POR TIENDA (regla de Rafael): la tienda que emite solo numera con
        // SUS series (propias o compartidas con ella). Sin tienda atribuible no
        // hay serie que usar.
        const readCurrentEntity = () =>
          currentFiscalEntityId(tx, {
            organization_id,
            accounting_entity_id: requested_entity_id,
          });
        let accounting_entity_id = await readCurrentEntity();
        let scope = await resolveStoreNumberingScope(tx, {
          accounting_entity_id,
          store_id,
        });
        if (!scope) {
          throw await buildEstablishmentResolutionMissing(tx, {
            store_id: null,
            document_type,
          });
        }

        // 1 · Candado de la TIENDA.
        await lockResolutionSeries(tx, {
          accounting_entity_id,
          document_type,
          store_id: scope.store_id,
        });
        // QUI-1451: el paso al modo de la organización toma este mismo candado.
        // Si terminó mientras se esperaba, la numeración ya está en la entidad de
        // la organización y se sigue con ella.
        const entity_after_lock = await readCurrentEntity();
        if (entity_after_lock !== accounting_entity_id) {
          accounting_entity_id = entity_after_lock;
          scope =
            (await resolveStoreNumberingScope(tx, {
              accounting_entity_id,
              store_id: scope.store_id,
            })) ?? scope;
          await lockResolutionSeries(tx, {
            accounting_entity_id,
            document_type,
            store_id: scope.store_id,
          });
        }

        const { candidates, unassigned } = await listStoreResolutionCandidates(
          tx,
          {
            accounting_entity_id,
            document_type,
            now,
            resolution_id: normalized.resolution_id,
            scope,
          },
        );

        // ¿Puede esta asignación abrir o reactivar la serie interna? Solo un
        // tipo con serie interna, sin resolución pedida y sin candidatas: si las
        // hay, una de ellas numera (la interna se amplía en vez de agotarse).
        const default_prefix = internalSeriesPrefixFor(document_type);
        const may_provision =
          default_prefix !== null &&
          !normalized.resolution_id &&
          candidates.length === 0;

        // 2 · Candado de la ENTIDAD, solo si puede abrir serie (dos tiendas de
        // la misma entidad no eligen el mismo prefijo). Va ANTES del emisor.
        if (may_provision) {
          await lockResolutionSeries(tx, { accounting_entity_id, document_type });
        }

        // 3 · Candado del EMISOR (NIT, prefijo, tipo) —la llave de la guarda
        // 017— de TODOS los prefijos que esta asignación puede leer, de una vez
        // y en orden (NIT, prefijo), ANTES de cualquier candado de resolución y
        // de leer números tomados. Dos entidades hermanas con el mismo NIT y
        // rangos heredados cruzados quedan serializadas: la segunda lee los
        // números tomados después de que la primera confirme su reserva. Con NIT
        // distinto la llave es distinta y no se esperan.
        const issuer_locked = await lockSameIssuerNumberingPrefixes(tx, {
          accounting_entity_id,
          prefixes: [
            ...candidates.map((c) => c.row.prefix),
            ...(may_provision ? [default_prefix] : []),
          ],
          document_type,
        });

        const skipped: SkippedCandidate[] = [];
        for (let i = 0; i < candidates.length; i++) {
          const candidate = candidates[i];
          const allocated = await this.tryCandidate(tx, {
            candidate,
            document_type,
            accounting_entity_id,
            organization_id,
            scope,
            now,
            skipped,
            issuer_locked,
          });
          if (allocated) {
            return {
              ...allocated,
              next: candidates[i + 1]?.row ?? null,
              emitting_store_id: scope.store_id,
            };
          }
        }

        if (candidates.length === 0 && unassigned) {
          throw this.ambiguousLegacySeries(unassigned, document_type, scope);
        }

        // Modo ORGANIZATION y tipo con rango DIAN: la organización tiene que
        // asignarle a la tienda su resolución. Nunca la de otra tienda.
        if (
          candidates.length === 0 &&
          scope.organization_entity &&
          isEstablishmentDocumentType(document_type)
        ) {
          throw await buildEstablishmentResolutionMissing(tx, {
            store_id: scope.store_id,
            document_type,
          });
        }

        const extendable = default_prefix !== null;
        if (
          extendable &&
          !may_provision &&
          !normalized.resolution_id &&
          skipped.some((s) => s.reason !== 'exhausted')
        ) {
          // Había candidatas y otra operación las desactivó, archivó o venció
          // entre el listado y su candado. Abrir serie ahora exigiría el candado
          // de la entidad DESPUÉS de los del emisor y la resolución (rompe el
          // orden único y abre la puerta a un interbloqueo): se pide reintentar,
          // y el reintento ya no las lista y abre la serie en orden. Una serie
          // interna agotada en el tope de la columna sigue al error de siempre
          // (reabrirla la devolvería igual de agotada).
          throw new VendixHttpException(
            ErrorCodes.FISCAL_NUMBERING_CONTENTION,
            'Otra operación cambió la serie de numeración mientras se asignaba el consecutivo. ' +
              'No se asignó numeración; vuelve a intentarlo.',
            {
              document_type,
              skipped_resolution_ids: skipped.map((s) => s.row?.id ?? null),
            },
          );
        }
        if (may_provision) {
          // Entidad y emisor ya bajo candado (2 y 3); el de la resolución lo
          // toma `tryCandidate` (4).
          const provisioned = await this.provisionInternalSeries(tx, {
            accounting_entity_id,
            organization_id,
            document_type,
            scope,
            now,
            // Si el llamador nombró una resolución concreta y no apareció, el
            // problema es ESA fila —borrada, inactiva o vencida—, no la
            // ausencia de serie. Fabricar otra ignoraría lo que pidió.
            requested_resolution_id: normalized.resolution_id,
          });
          if (provisioned) {
            // Prefijo derivado (`NC05`…): su llave del emisor no estaba en el
            // paso 3. Se toma ahora, antes del candado de la nueva resolución.
            // Lo eligió libre bajo la llave del prefijo base, que serializa a
            // todo el que abre serie en este emisor.
            if (!issuer_locked.has(issuerLockPrefix(provisioned.prefix))) {
              for (const p of await lockSameIssuerNumberingPrefixes(tx, {
                accounting_entity_id,
                prefixes: [provisioned.prefix],
                document_type,
              })) {
                issuer_locked.add(p);
              }
            }
            const allocated = await this.tryCandidate(tx, {
              candidate: { row: provisioned, kind: 'owned', seal: false },
              document_type,
              accounting_entity_id,
              organization_id,
              scope,
              now,
              skipped,
              issuer_locked,
            });
            if (allocated) {
              return { ...allocated, next: null, emitting_store_id: scope.store_id };
            }
          }
        }

        throw await this.noUsableResolution(tx, {
          document_type,
          accounting_entity_id,
          scope,
          now,
          skipped,
          unassigned,
        });
      },
    );

    const invoice_number = `${outcome.row.prefix ?? ''}${outcome.number}`;
    this.logger.log(
      `Generated ${document_type} number: ${invoice_number} (resolution #${outcome.row.id}` +
        `${outcome.recycle_id != null ? `, recycled #${outcome.recycle_id}` : ''})`,
    );

    // R4 · Después del commit y sin bloquear.
    this.emitThresholdNotices(outcome, document_type, now);

    return {
      invoice_number,
      resolution_id: outcome.row.id,
      recycle_id: outcome.recycle_id,
    };
  }

  /**
   * Intenta numerar con UNA candidata. `null` = se saltó (queda en `skipped`
   * con su motivo) sin mover ningún cursor. Lanza solo por contención (CAS).
   */
  private async tryCandidate(
    tx: any,
    params: {
      candidate: ResolutionCandidate;
      document_type: FiscalDocumentType;
      accounting_entity_id: number;
      organization_id: number;
      scope: StoreNumberingScope;
      now: Date;
      skipped: SkippedCandidate[];
      /** Prefijos (normalizados) cuyo candado del emisor ya se tomó. */
      issuer_locked: Set<string>;
    },
  ): Promise<Omit<AllocationOutcome, 'next'> | null> {
    const { candidate, document_type, scope, now, skipped } = params;

    // 4 · Candado de la RESOLUCIÓN y relectura DESPUÉS del candado: la fila que
    // listó la selección pudo cambiar (otra tienda la consumió o la agotó).
    await lockResolutionRow(tx, candidate.row.id);
    const fresh = await tx.invoice_resolutions.findUnique({
      where: { id: candidate.row.id },
    });

    const unusable = unusableReason(fresh, now);
    if (unusable) {
      skipped.push({ row: fresh ?? candidate.row, reason: unusable });
      this.logger.warn(
        `Resolution #${candidate.row.id} (${document_type}) skipped for store ${scope.store_id}: ${unusable}`,
      );
      return null;
    }

    // El candado del emisor (3) se tomó con el prefijo LISTADO. Si la fila
    // releída cambió de prefijo, sus números tomados no están bajo candado y
    // tomarlo ahora iría después del de la resolución: se pide reintentar.
    if (!params.issuer_locked.has(issuerLockPrefix(fresh.prefix))) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_NUMBERING_CONTENTION,
        `Otra operación cambió el prefijo de la resolución #${fresh.id} mientras se asignaba el consecutivo. ` +
          'No se asignó numeración; vuelve a intentarlo.',
        { resolution_id: fresh.id, document_type },
      );
    }

    // PRECONDICIÓN DE LA FACTURA DE VENTA — clave técnica utilizable.
    //
    // ESTE es el punto exacto donde todavía no se ha gastado nada. Un
    // consecutivo autorizado es irrecuperable ante la DIAN si el CUFE sale mal,
    // así que una ClTec que hará rechazar el documento tiene que descartarse
    // ANTES de consumirlo. Solo `sales_invoice`: en los demás tipos ese campo
    // del hash es el Software-PIN.
    //
    // Se valida por la BÓVEDA (`reveal()` prefiere la columna cifrada), no por
    // la columna plana: validar exactamente lo que se va a hashear. Con ClTec
    // inutilizable la candidata se SALTA (R1) y se usa la siguiente; si ninguna
    // sirve se conserva el error claro de siempre (`INVOICING_RESOLUTION_011`).
    if (document_type === 'sales_invoice') {
      const technical_key = normalizeTechnicalKey(
        this.technicalKeyVault.reveal(fresh),
      );
      if (!isWellFormedTechnicalKey(technical_key)) {
        skipped.push({
          row: fresh,
          reason: 'technical_key',
          technical_key_length: technical_key.length,
        });
        this.logger.warn(
          `Resolution #${fresh.id} has an unusable technical key (${technical_key.length} chars); ` +
            'skipping to the next candidate',
        );
        return null;
      }
    }

    // R5 · Primero un número liberado de ESTA resolución (no mueve el cursor).
    // P7 · cruzado por (organización, prefijo) antes de reutilizarlo.
    // P3-2 · Con su tienda, igual que la reserva del cursor (auditoría).
    const recycled = await takeRecycledNumber(
      tx,
      fresh,
      now,
      params.organization_id,
      fresh.store_id ?? scope.store_id ?? null,
    );
    if (recycled) {
      const row = candidate.seal
        ? await this.sealToStore(tx, fresh, scope)
        : fresh;
      return {
        row,
        number: recycled.number,
        recycle_id: recycled.recycle_id,
        cursor_before: null,
      };
    }

    const allocated = await this.allocateFromCursor(tx, fresh, {
      document_type,
      organization_id: params.organization_id,
    });
    if (allocated === 'exhausted') {
      skipped.push({ row: fresh, reason: 'exhausted' });
      this.logger.warn(
        `Resolution #${fresh.id} (${fresh.prefix}${fresh.resolution_number}) exhausted its range ` +
          `${fresh.range_from}-${fresh.range_to}; moving on to the next candidate of store ${scope.store_id}`,
      );
      return null;
    }

    let row = { ...fresh, current_number: allocated.number, range_to: allocated.range_to };
    if (candidate.seal) {
      row = await this.sealToStore(tx, row, scope);
    }
    return {
      row,
      number: allocated.number,
      recycle_id: null,
      cursor_before: allocated.cursor_before,
    };
  }

  /**
   * Mueve el cursor con CAS. `exhausted` si el rango (DIAN) ya no admite otro
   * número; las series internas se amplían UNA vez antes de rendirse.
   *
   * P7 · El siguiente número es el siguiente LIBRE por (emisor (NIT), prefijo):
   * se saltan los que ya tiene cualquier documento del emisor —la entidad y sus
   * hermanas con el mismo NIT— con ese prefijo (de cualquier resolución, tienda
   * o serie compartida) y los
   * registrados como quemados, en revisión o disponibles para reciclar. Saltar
   * un número ya tomado no quema nada: ya estaba gastado. El cursor salta de un
   * golpe con un solo CAS por ventana.
   */
  private async allocateFromCursor(
    tx: any,
    resolution: any,
    params: { document_type: FiscalDocumentType; organization_id: number },
  ): Promise<
    | 'exhausted'
    | { number: number; cursor_before: number; range_to: number }
  > {
    const { document_type, organization_id } = params;
    // El cursor nunca queda por debajo del piso autorizado: numerar desde 1 una
    // resolución cuyo cursor derivó a 0 emite fuera del rango DIAN.
    const floor = resolution.range_from - 1;
    let read_value: number = resolution.current_number;
    let cursor = read_value < floor ? floor : read_value;
    if (cursor !== read_value) {
      this.logger.warn(
        `Resolution #${resolution.id} cursor ${read_value} was below its authorized floor ${floor}; ` +
          `allocating from ${resolution.range_from} instead of emitting out-of-range numbering`,
      );
    }
    const cursor_before = cursor;
    // Mismo NIT = mismo emisor ante la DIAN: se leen juntas las entidades
    // hermanas con ese NIT (una vez, no por ventana).
    const issuer_entity_ids = await sameIssuerEntityIds(tx, {
      organization_id,
      accounting_entity_id: resolution.accounting_entity_id,
    });

    // AGOTAR UNA SERIE INTERNA NO PUEDE BLOQUEAR: su rango lo pusimos nosotros.
    // Se amplía UNA vez; un rango DIAN agotado sí se salta (R1).
    const extendable = internalSeriesPrefixFor(document_type) !== null;
    let ceiling: number = resolution.range_to;
    let extended = false;
    let skipped_taken = 0;

    while (skipped_taken < MAX_TAKEN_NUMBER_SKIPS) {
      if (cursor >= ceiling) {
        if (!extendable || extended) return 'exhausted';
        const extended_to = Math.min(ceiling + INTERNAL_SERIES_BLOCK, RANGE_BOUND);
        if (extended_to <= ceiling) return 'exhausted';
        await tx.invoice_resolutions.update({
          where: { id: resolution.id },
          data: { range_to: extended_to },
        });
        this.logger.log(
          `Internal series #${resolution.id} (${document_type}) exhausted at ${ceiling}; ` +
            `extended to ${extended_to} instead of blocking`,
        );
        ceiling = extended_to;
        extended = true;
      }

      const from = cursor + 1;
      const to = Math.min(
        ceiling,
        cursor + TAKEN_NUMBER_WINDOW,
        cursor + (MAX_TAKEN_NUMBER_SKIPS - skipped_taken) + 1,
      );
      // R2 + P7 · Defensa explícita: el único de la base es por tienda (y por
      // entidad); dos tiendas o resoluciones del MISMO emisor (misma entidad o
      // entidades hermanas con el mismo NIT) con el mismo prefijo no quedan
      // protegidas por él, así que se comprueba en el emisor. Otra entidad con
      // otro NIT y el mismo prefijo numera aparte: no se saltan sus números
      // (decisión de Rafael, 11-dic-2026).
      const taken = await takenNumbersForIssuer(tx, {
        accounting_entity_id: resolution.accounting_entity_id,
        issuer_entity_ids,
        prefix: resolution.prefix,
        from,
        to,
      });
      let pick: number | null = null;
      for (let n = from; n <= to; n++) {
        if (!taken.has(n)) {
          pick = n;
          break;
        }
      }
      const target = pick ?? to;

      // CAS: el cursor tiene que seguir valiendo lo que se leyó tras el candado.
      // Si no, alguien numeró por fuera del candado: no se reintenta a ciegas.
      const result = await tx.invoice_resolutions.updateMany({
        where: { id: resolution.id, current_number: read_value },
        data: { current_number: target },
      });
      if (result.count !== 1) {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_NUMBERING_CONTENTION,
          `Otra operación cambió la numeración de ${resolution.prefix}${resolution.resolution_number} mientras se ` +
            'asignaba el consecutivo. No se asignó numeración; vuelve a intentarlo.',
          { resolution_id: resolution.id, document_type, expected_cursor: read_value },
        );
      }
      read_value = target;

      if (pick != null) {
        // r3 · P0: el CAS mueve el cursor; la RESERVA en el emisor es la
        // que impide que otra resolución con el mismo prefijo entregue el mismo
        // número entre el CAS y el INSERT del documento. Si choca, se salta al
        // siguiente número de la ventana en vez de fallar.
        const reservation = await reserveInvoiceNumber(tx, {
          organization_id,
          accounting_entity_id: resolution.accounting_entity_id,
          store_id: resolution.store_id ?? null,
          resolution_id: resolution.id,
          document_type,
          prefix: resolution.prefix,
          number: pick,
        });
        if (reservation === 'conflict') {
          this.logger.warn(
            `Resolution #${resolution.id}: ${resolution.prefix}${pick} is reserved by another resolution of ` +
              `accounting entity ${resolution.accounting_entity_id}; skipping it`,
          );
          skipped_taken += pick - cursor + 1;
          cursor = pick;
          continue;
        }
        if (pick > from) {
          this.logger.warn(
            `Resolution #${resolution.id}: ${resolution.prefix}${from}..${resolution.prefix}${pick - 1} are already ` +
              `taken in accounting entity ${resolution.accounting_entity_id} (same prefix); skipped to ${resolution.prefix}${pick}`,
          );
        }
        return { number: pick, cursor_before, range_to: ceiling };
      }
      skipped_taken += to - cursor;
      this.logger.error(
        `Resolution #${resolution.id}: ${resolution.prefix}${from}..${resolution.prefix}${to} are all taken in ` +
          `accounting entity ${resolution.accounting_entity_id}; skipping them instead of issuing a duplicate`,
      );
      cursor = to;
    }

    throw new VendixHttpException(
      ErrorCodes.FISCAL_NUMBERING_CONTENTION,
      `Los siguientes ${MAX_TAKEN_NUMBER_SKIPS} consecutivos de ${resolution.prefix}${resolution.resolution_number} ` +
        'ya existen en otros documentos del mismo emisor. No se asignó numeración; revisa el cursor de la resolución.',
      { resolution_id: resolution.id, document_type },
    );
  }

  /**
   * R4c · Ninguna candidata utilizable: error que dice qué pasó con cada una y
   * qué hacer. Si todas fallaron por ClTec se conserva el error de siempre.
   */
  private async noUsableResolution(
    tx: any,
    params: {
      document_type: FiscalDocumentType;
      accounting_entity_id: number;
      scope: StoreNumberingScope;
      now: Date;
      skipped: SkippedCandidate[];
      unassigned: any | null;
    },
  ): Promise<VendixHttpException> {
    const { document_type, accounting_entity_id, scope, now, skipped } = params;
    const { label } = requirementsFor(document_type);

    if (skipped.length > 0 && skipped.every((s) => s.reason === 'technical_key')) {
      const resolution = skipped[0].row;
      const length = skipped[0].technical_key_length ?? 0;
      return new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_011,
        `La resolución ${resolution.prefix}${resolution.resolution_number} no tiene una clave técnica (ClTec) utilizable: ` +
          `${length === 0 ? 'está vacía' : `tiene ${length} caracteres`} y la DIAN la emite de ` +
          `${TECHNICAL_KEY_LENGTHS_LABEL} en hexadecimal. Corrígela en Facturación → Resoluciones copiándola del PDF de la Autorización ` +
          'de Numeración antes de emitir: con una clave equivocada la DIAN rechaza la factura por CUFE mal calculado y el ' +
          'consecutivo autorizado que gasta no se recupera. No se asignó numeración.',
        {
          resolution_id: resolution.id,
          document_type,
          technical_key_length: length,
          expected_lengths: [...TECHNICAL_KEY_LENGTHS],
        },
      );
    }

    // Vencidas de la tienda: la selección ya no las ofrece, pero el mensaje
    // tiene que decir que existen y por qué no sirven.
    const expired: any[] =
      (await tx.invoice_resolutions.findMany({
        where: {
          accounting_entity_id,
          document_type,
          is_active: true,
          archived_at: null,
          valid_to: { lt: now },
          ...storeOwnershipCondition(scope.store_id),
        },
        orderBy: [...ACTIVE_RESOLUTION_ORDER_BY],
        take: 5,
      })) ?? [];

    const describe = (row: any) =>
      `${row.prefix ?? ''}${row.resolution_number ?? ''}`.trim() || `#${row.id}`;
    const lines: string[] = [];
    for (const s of skipped) {
      if (s.reason === 'exhausted') {
        lines.push(`${describe(s.row)} agotó su rango (${s.row.range_from}-${s.row.range_to})`);
      } else if (s.reason === 'technical_key') {
        lines.push(`${describe(s.row)} no tiene una clave técnica (ClTec) utilizable`);
      } else if (s.reason === 'expired') {
        lines.push(`${describe(s.row)} venció`);
      } else {
        lines.push(`${describe(s.row)} ya no está activa`);
      }
    }
    for (const row of expired) {
      lines.push(
        `${describe(row)} venció el ${new Date(row.valid_to).toISOString().slice(0, 10)}`,
      );
    }
    if (params.unassigned) {
      lines.push(
        `${describe(params.unassigned)} no está asignada a ninguna tienda (asígnala en Organización → Facturación → Resoluciones)`,
      );
    }

    const extendable = internalSeriesPrefixFor(document_type) !== null;
    const what_happened = lines.length ? ` ${lines.join('; ')}.` : '';
    const message = extendable
      ? `No hay una serie utilizable para «${label}» en esta tienda.${what_happened} No se asignó numeración.`
      : `No queda ninguna resolución de numeración utilizable para «${label}» en esta tienda.${what_happened} ` +
        'Solicita un rango nuevo en MUISCA y regístralo en Facturación → Resoluciones: numerar fuera de un rango ' +
        'autorizado y vigente hace que la DIAN rechace el documento. No se asignó numeración.';
    const exhausted = skipped.some((s) => s.reason === 'exhausted');
    return new VendixHttpException(
      exhausted
        ? ErrorCodes.FISCAL_RESOLUTION_EXHAUSTED
        : ErrorCodes.FISCAL_RESOLUTION_MISSING,
      message,
      {
        document_type,
        document_label: label,
        accounting_entity_id,
        store_id: scope.store_id,
        skipped: skipped.map((s) => ({
          resolution_id: s.row?.id ?? null,
          reason: s.reason,
        })),
        expired_resolution_ids: expired.map((r) => r.id),
        ...(skipped[0]?.row
          ? {
              resolution_id: skipped[0].row.id,
              range_from: skipped[0].row.range_from,
              range_to: skipped[0].row.range_to,
            }
          : {}),
      },
    );
  }

  /**
   * R4a · Aviso de umbral (rango ≤ 10 % o vencimiento ≤ 30 días), solo para
   * rangos DIAN. Se emite DESPUÉS del commit, como evento, y nunca lanza: el
   * listener deduplica por (resolución, umbral) para avisar una sola vez.
   */
  private emitThresholdNotices(
    outcome: AllocationOutcome,
    document_type: FiscalDocumentType,
    now: Date,
  ): void {
    if (!this.eventEmitter) return;
    try {
      const notices = thresholdNoticesFor(outcome, document_type, now);
      for (const notice of notices) {
        this.eventEmitter.emit(RESOLUTION_THRESHOLD_EVENT, notice);
      }
    } catch (error) {
      this.logger.warn(
        `Threshold notice for resolution #${outcome.row?.id} failed: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  /**
   * R5 · Libera el número de un documento que NO llegó a crearse (la
   * transacción del documento falló después de tomar el número). Nunca lanza:
   * el error original es el que el llamador tiene que propagar.
   */
  async releaseAfterFailedCreation(
    assigned: GeneratedNumber | null | undefined,
    context: {
      organization_id: number;
      accounting_entity_id: number;
      store_id: number | null;
      document_type: FiscalDocumentType | string;
    },
  ): Promise<void> {
    if (!assigned?.invoice_number || assigned.resolution_id == null) return;
    try {
      const client = this.prisma.withoutScope();
      await client.$transaction(async (tx: any) => {
        if (assigned.recycle_id != null) {
          await restoreRecycledNumber(tx, assigned.recycle_id);
          return;
        }
        await releaseInvoiceNumber(tx, {
          ...context,
          resolution_id: assigned.resolution_id,
          invoice_number: assigned.invoice_number,
          reason: 'document_creation_failed',
        });
      });
    } catch (error) {
      this.logger.error(
        `Could not release ${assigned.invoice_number} after a failed creation: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  /** R5e · Anota el documento que reutilizó un número reciclado. */
  async linkRecycled(
    assigned: GeneratedNumber | null | undefined,
    document_id: number,
  ): Promise<void> {
    if (assigned?.recycle_id == null) return;
    try {
      await linkRecycledNumber(this.prisma.withoutScope(), assigned.recycle_id, document_id);
    } catch (error) {
      this.logger.warn(
        `Could not link recycled #${assigned.recycle_id} to document #${document_id}: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  /**
   * Da de alta —o revive— la serie interna DE LA TIENDA para un documento cuya
   * numeración no autoriza la DIAN. Devuelve `null` cuando el tipo no la admite.
   *
   * ## Por qué existe
   *
   * Las notas no tienen Autorización de Numeración DIAN (Oficio 346 de 2018):
   * su consecutivo es interno del emisor. Sin esta serie ninguna factura se
   * podría corregir.
   *
   * ## Por qué es de la tienda
   *
   * Regla de Rafael: cada tienda numera con sus propias series, en los dos
   * modos. Antes la serie nacía con `store_id NULL` y la usaba cualquier tienda
   * de la entidad; en Kava 11 una serie creada así la compartieron dos tiendas.
   * Ahora nace sellada a la tienda que emite y solo se busca o reactiva entre las
   * de esa tienda: la de otra tienda nunca se toca.
   *
   * ## Prefijo
   *
   * Regla (Rafael, 11-dic-2026): la numeración es única por EMISOR —NIT
   * resuelto (`issuerNitsOf`: el de la configuración DIAN o, si no hay, el
   * `tax_id`) + prefijo + tipo—, no por organización. Tiendas con NIT distinto
   * pueden usar las dos el prefijo de siempre (`NCVS`/`NDVS`…) y cada una
   * numera aparte. Si ya lo tiene otra tienda del MISMO emisor —de la misma
   * entidad (ORGANIZATION) o de una entidad hermana con el mismo NIT (STORE)—,
   * se deriva uno determinista (`derivedInternalSeriesPrefixes`), para que dos
   * tiendas del mismo NIT nunca intercalen números del mismo prefijo.
   *
   * ## Por qué revive en vez de crear siempre
   *
   * Crear una fila nueva con el MISMO prefijo reiniciaría el consecutivo en 1 y
   * emitiría `NC1` por segunda vez. Por eso la búsqueda de reutilización va sin
   * filtro de `is_active` ni vigencia.
   *
   * Corre dentro de los candados del llamador, tomados en el orden único
   * tienda → entidad → emisor (NIT, prefijo base, tipo) → resolución: dos
   * tiendas de la misma entidad que abren serie a la vez no eligen el mismo
   * prefijo. El candado de la resolución lo toma después `tryCandidate`.
   */
  private async provisionInternalSeries(
    tx: any,
    params: {
      accounting_entity_id: number;
      organization_id: number;
      document_type: FiscalDocumentType;
      scope: StoreNumberingScope;
      /** El `now` de la asignación: la serie nueva tiene que ser vigente en él. */
      now: Date;
      requested_resolution_id?: number;
    },
  ): Promise<any | null> {
    const {
      accounting_entity_id,
      organization_id,
      document_type,
      scope,
      now,
      requested_resolution_id,
    } = params;

    if (requested_resolution_id) return null;

    const default_prefix = internalSeriesPrefixFor(document_type);
    if (!default_prefix) return null;

    // Los candados de la ENTIDAD (2) y del EMISOR del prefijo base (3) ya los
    // tomó `generateNextNumber`, en ese orden: dos tiendas de la misma entidad,
    // o dos entidades hermanas con el mismo NIT, que abren su primera serie a
    // la vez no eligen las dos el mismo prefijo.

    const dormant_pick = await findStoreDormantInternalSeries(tx, {
      accounting_entity_id,
      document_type,
      scope,
    });

    if (dormant_pick.ambiguous) {
      throw this.ambiguousLegacySeries(
        dormant_pick.ambiguous,
        document_type,
        scope,
      );
    }

    if (dormant_pick.row) {
      const dormant = dormant_pick.row;
      this.logger.warn(
        `Internal series #${dormant.id} (${document_type}) of store ${scope.store_id} was inactive or expired; ` +
          `reactivating instead of opening a second one, which would re-issue ${dormant.prefix}${dormant.range_from}`,
      );

      return tx.invoice_resolutions.update({
        where: { id: dormant.id },
        data: {
          is_active: true,
          valid_from: now,
          valid_to: internalSeriesValidTo(now),
          ...(dormant_pick.seal ? { store_id: scope.store_id } : {}),
        },
      });
    }

    const prefix = await this.chooseInternalSeriesPrefix(tx, {
      accounting_entity_id,
      document_type,
      default_prefix,
      scope,
    });
    const defaults = buildInternalSeriesDefaults(prefix, now);

    const created = await tx.invoice_resolutions.create({
      data: {
        organization_id,
        // SIEMPRE la tienda que emite. Nunca NULL: una serie sin tienda es la
        // que dos tiendas acabaron compartiendo en Kava 11.
        store_id: scope.store_id,
        accounting_entity_id,
        document_type,
        // Rótulo interno, no una autorización. Misma convención que
        // `ResolutionsService.resolveResolutionNumber`: la columna es NOT NULL
        // y no hay número DIAN que poner.
        resolution_number: defaults.resolution_number,
        resolution_date: now,
        prefix: defaults.prefix,
        range_from: defaults.range_from,
        range_to: defaults.range_to,
        current_number: defaults.current_number,
        valid_from: defaults.valid_from,
        valid_to: defaults.valid_to,
        is_active: defaults.is_active,
        // Sin ClTec: `accepts_technical_key: false`. Escribirle una haría que
        // `invoice-flow.service.ts` la inyectara y el CUDE se firmara con la
        // clave equivocada en vez de con el Software-PIN.
        technical_key: defaults.technical_key,
      },
    });

    this.logger.log(
      `Opened internal series ${prefix}1-${INTERNAL_SERIES_INITIAL_RANGE} for ${document_type} ` +
        `(resolution #${created.id}, accounting entity ${accounting_entity_id}, store ${scope.store_id})`,
    );

    return created;
  }

  /**
   * Prefijo de la serie interna nueva de la tienda (`pickInternalSeriesPrefix`).
   * Modo STORE con el prefijo ocupado por una fila archivada: se rechaza, porque
   * reabrirla reiniciaría `NC1`. Modo ORGANIZATION sin derivado libre: se
   * rechaza también. Nunca se adivina.
   */
  private async chooseInternalSeriesPrefix(
    tx: any,
    params: {
      accounting_entity_id: number;
      document_type: FiscalDocumentType;
      default_prefix: string;
      scope: StoreNumberingScope;
    },
  ): Promise<string> {
    const { accounting_entity_id, document_type, default_prefix, scope } =
      params;
    const picked = await pickInternalSeriesPrefix(tx, params);
    if (picked.prefix) {
      if (picked.derived) {
        this.logger.log(
          `${default_prefix} is already taken by the issuer (NIT) of organization ${scope.organization_id ?? '?'} (store ${scope.store_id}, ` +
            `entity ${accounting_entity_id}): opening its ${document_type} internal series with derived prefix ${picked.prefix}`,
        );
      }
      return picked.prefix;
    }

    const label = requirementsFor(document_type).label;
    throw new VendixHttpException(
      ErrorCodes.FISCAL_RESOLUTION_MISSING,
      scope.organization_entity
        ? `No se encontró un prefijo libre para la serie de «${label}» de esta tienda. ` +
            'Crea la serie a mano en Organización → Facturación → Resoluciones. No se asignó numeración.'
        : `La serie de «${label}» con prefijo ${default_prefix} está archivada y no se puede reabrir. ` +
            'Crea una serie de notas nueva en Facturación → Resoluciones. No se asignó numeración.',
      {
        document_type,
        document_label: label,
        accounting_entity_id,
        ...(picked.occupying_id != null
          ? { archived_resolution_id: picked.occupying_id }
          : {}),
      },
    );
  }

  /** Sella a la tienda una serie vieja sin tienda que solo ella puede usar. */
  private async sealToStore(
    tx: any,
    row: any,
    scope: StoreNumberingScope,
  ): Promise<any> {
    this.logger.warn(
      `Resolution #${row.id} had no store; sealing it to store ${scope.store_id}, the only store that can use it`,
    );
    return tx.invoice_resolutions.update({
      where: { id: row.id },
      data: { store_id: scope.store_id },
    });
  }

  /**
   * Serie sin tienda ni asignación que nadie ha usado y que pueden ver varias
   * tiendas: no se adivina a cuál le toca (ni se desperdicia: solo pide que se
   * asigne).
   */
  private ambiguousLegacySeries(
    row: any,
    document_type: FiscalDocumentType,
    scope: StoreNumberingScope,
  ): VendixHttpException {
    const label = requirementsFor(document_type).label;
    return new VendixHttpException(
      ErrorCodes.FISCAL_RESOLUTION_MISSING,
      `La numeración ${row.prefix ?? ''} de «${label}» no está asignada a ninguna tienda, ninguna la ha usado todavía ` +
        'y la pueden ver varias. Asígnala en Organización → Facturación → Resoluciones a la tienda (o tiendas) que la ' +
        'van a usar, o crea una para esta tienda. ' +
        'No se asignó numeración.',
      {
        document_type,
        document_label: label,
        resolution_id: row.id,
        store_id: scope.store_id,
      },
    );
  }
}
