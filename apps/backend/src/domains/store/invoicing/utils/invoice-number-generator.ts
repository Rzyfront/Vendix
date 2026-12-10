import { Injectable, Logger } from '@nestjs/common';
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
  findStoreActiveResolution,
  findStoreDormantInternalSeries,
  lockResolutionSeries,
  pickInternalSeriesPrefix,
  resolveStoreNumberingScope,
  type StoreNumberingScope,
} from './resolution-selection.util';
import { RANGE_BOUND } from '../resolutions/dto/create-resolution.dto';
import {
  buildEstablishmentResolutionMissing,
  isEstablishmentDocumentType,
} from './establishment-resolution.util';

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
  ) {}

  /**
   * Atomically generates the next invoice number within the active resolution.
   * Uses a database-level atomic increment to prevent race conditions.
   */
  async generateNextNumber(resolution_id?: number): Promise<{
    invoice_number: string;
    resolution_id: number;
  }>;
  async generateNextNumber(options?: GenerateNextNumberOptions): Promise<{
    invoice_number: string;
    resolution_id: number;
  }>;
  async generateNextNumber(options?: GenerateNextNumberOptions): Promise<{
    invoice_number: string;
    resolution_id: number;
  }> {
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

    const accounting_entity_id =
      normalized.accounting_entity_id ??
      (
        await this.fiscalScope.resolveAccountingEntityForFiscal({
          organization_id,
          store_id,
        })
      ).id;

    const client = this.prisma.withoutScope();
    const updated = await client.$transaction(async (tx: any) => {
      // POR TIENDA (regla de Rafael): la tienda que emite solo numera con SUS
      // series, en los dos modos fiscales. Sin tienda atribuible (entidad de
      // organización y emisión sin tienda) no hay serie que usar.
      const scope = await resolveStoreNumberingScope(tx, {
        accounting_entity_id,
        store_id,
      });
      if (!scope) {
        throw await buildEstablishmentResolutionMissing(tx, {
          store_id: null,
          document_type,
        });
      }

      // Candado por (entidad, tipo, TIENDA): coherente con la selección; dos
      // tiendas de la misma entidad no se serializan entre sí.
      await lockResolutionSeries(tx, {
        accounting_entity_id,
        document_type,
        store_id: scope.store_id,
      });

      const pick = await findStoreActiveResolution(tx, {
        accounting_entity_id,
        document_type,
        now: new Date(),
        resolution_id: normalized.resolution_id,
        scope,
      });

      if (pick.ambiguous) {
        throw this.ambiguousLegacySeries(pick.ambiguous, document_type, scope);
      }

      let assigned = pick.row;
      if (assigned && pick.seal) {
        assigned = await this.sealToStore(tx, assigned, scope);
      }

      // Modo ORGANIZATION y tipo con rango DIAN: la organización tiene que
      // crearle a la tienda su propia resolución. Nunca la de otra tienda.
      if (
        !assigned &&
        scope.organization_entity &&
        isEstablishmentDocumentType(document_type)
      ) {
        throw await buildEstablishmentResolutionMissing(tx, {
          store_id: scope.store_id,
          document_type,
        });
      }

      const resolution =
        assigned ??
        (await this.provisionInternalSeries(tx, {
          accounting_entity_id,
          organization_id,
          document_type,
          scope,
          // Si el llamador nombró una resolución concreta y no apareció, el
          // problema es ESA fila —borrada, inactiva o vencida—, no la ausencia
          // de serie. Fabricar otra ignoraría en silencio lo que pidió.
          requested_resolution_id: normalized.resolution_id,
        }));

      if (!resolution) {
        const { label } = requirementsFor(document_type);
        throw new VendixHttpException(
          ErrorCodes.FISCAL_RESOLUTION_MISSING,
          `No hay una resolución de numeración vigente para «${label}». ` +
            'Este documento se numera contra una Autorización de Numeración de la DIAN, así que su rango no se puede ' +
            'crear ni ampliar automáticamente: solicítala en MUISCA y regístrala en Facturación → Resoluciones. ' +
            'No se asignó numeración.',
          { document_type, document_label: label, accounting_entity_id },
        );
      }

      // PRECONDICIÓN DE LA FACTURA DE VENTA — clave técnica utilizable.
      //
      // ESTE es el punto exacto donde todavía no se ha gastado nada: el lock ya
      // serializa la asignación y el `updateMany` de abajo aún no ha movido
      // `current_number`. Un consecutivo autorizado es irrecuperable, así que
      // cualquier condición que vaya a hacer que la DIAN rechace el documento
      // tiene que fallar ANTES de consumirlo.
      //
      // Solo `sales_invoice`: su CUFE lleva la ClTec como 14º campo del hash. En
      // los demás tipos ese campo es el Software-PIN (ver
      // `fiscal-document-requirements.ts`), y exigirles ClTec bloquearía notas y
      // documentos equivalentes que legítimamente no la tienen.
      //
      // El caso real: una ClTec de 38 caracteres guardada sin que nadie mirara
      // su forma. El XML salió perfecto —la ClTec no viaja en él—, la DIAN
      // recomputó el CUFE con la verdadera y respondió «Valor del CUFE no está
      // calculado correctamente». El número ya estaba quemado.
      //
      // Se valida por la BÓVEDA, no por la columna plana. La ClTec vive en tres
      // columnas y `reveal()` PREFIERE la cifrada; leer aquí `technical_key` a
      // secas comprobaba la forma de una clave que puede no ser la que después
      // se hashea. Una fila con la plana corregida y la cifrada rancia pasaba
      // esta puerta con 40 hex impecables y firmaba el CUFE con la vieja — el
      // mismo rechazo por «CUFE mal calculado», sólo que ahora con un validador
      // dando el visto bueno. Validar exactamente lo que se va a hashear es la
      // única versión de esta comprobación que sirve para algo.
      if (document_type === 'sales_invoice') {
        const technical_key = normalizeTechnicalKey(
          this.technicalKeyVault.reveal(resolution),
        );
        if (!isWellFormedTechnicalKey(technical_key)) {
          throw new VendixHttpException(
            ErrorCodes.INVOICING_RESOLUTION_011,
            `La resolución ${resolution.prefix}${resolution.resolution_number} no tiene una clave técnica (ClTec) utilizable: ` +
              `${technical_key.length === 0 ? 'está vacía' : `tiene ${technical_key.length} caracteres`} y la DIAN la emite de ` +
              `${TECHNICAL_KEY_LENGTHS_LABEL} en hexadecimal. Corrígela en Facturación → Resoluciones copiándola del PDF de la Autorización ` +
              'de Numeración antes de emitir: con una clave equivocada la DIAN rechaza la factura por CUFE mal calculado y el ' +
              'consecutivo autorizado que gasta no se recupera. No se asignó numeración.',
            {
              resolution_id: resolution.id,
              document_type,
              technical_key_length: technical_key.length,
              expected_lengths: [...TECHNICAL_KEY_LENGTHS],
            },
          );
        }
      }

      // The cursor must never sit below the authorized floor. A blind
      // `increment: 1` on a resolution whose `current_number` drifted to 0 emits
      // numbers starting at 1 — outside the range the DIAN authorized — and the
      // DIAN rejects every single one of them. Flooring here (under the advisory
      // lock that already serializes allocation) makes the first number of a
      // pristine or drifted resolution be exactly `range_from`.
      const floor = resolution.range_from - 1;
      const cursor =
        resolution.current_number < floor ? floor : resolution.current_number;

      if (cursor !== resolution.current_number) {
        this.logger.warn(
          `Resolution #${resolution.id} cursor ${resolution.current_number} was below its authorized floor ${floor}; ` +
            `allocating from ${resolution.range_from} instead of emitting out-of-range numbering`,
        );
      }

      const allocate = (ceiling: number) =>
        tx.invoice_resolutions.updateMany({
          where: {
            id: resolution.id,
            current_number: { lt: ceiling },
          },
          // Absolute assignment rather than `increment`, because the floored value
          // is what must land. Safe under the advisory lock: no concurrent
          // allocation can slip between the read and this write.
          data: {
            current_number: cursor + 1,
          },
        });

      let result = await allocate(resolution.range_to);

      // AGOTAR UNA SERIE INTERNA NO PUEDE BLOQUEAR.
      //
      // Un rango DIAN agotado SÍ tiene que parar en seco: seguir numerando fuera
      // de él produce documentos que la DIAN rechaza uno por uno. Pero el rango
      // de una nota lo pusimos nosotros —el comerciante nunca lo pidió, ni pudo
      // dimensionarlo—, así que dejar que impida corregir una factura es un
      // bloqueo autoinfligido sin nada detrás que lo justifique.
      //
      // Se amplía y se reintenta UNA vez. Un segundo fallo ya no es agotamiento
      // —el techo acaba de subir— sino contención o una fila corrupta, y taparlo
      // con un bucle escondería el defecto real detrás de numeración quemada.
      const extendable = internalSeriesPrefixFor(document_type) !== null;

      // El techo VIGENTE, que deja de ser `resolution.range_to` en cuanto se
      // amplía. Se lleva aparte porque si el reintento tampoco asigna, el error
      // de abajo tiene que decir contra qué rango se midió: reportar el viejo
      // describiría un agotamiento que ya no existe y mandaría a quien lea la
      // traza a ampliar un rango que acaba de crecer.
      let ceiling = resolution.range_to;

      if (result.count !== 1 && extendable) {
        const extended_to = Math.min(
          ceiling + INTERNAL_SERIES_BLOCK,
          RANGE_BOUND,
        );

        if (extended_to > ceiling) {
          await tx.invoice_resolutions.update({
            where: { id: resolution.id },
            data: { range_to: extended_to },
          });

          this.logger.log(
            `Internal series #${resolution.id} (${document_type}) exhausted at ${ceiling}; ` +
              `extended to ${extended_to} instead of blocking`,
          );

          ceiling = extended_to;
          result = await allocate(ceiling);
        }
      }

      if (result.count !== 1) {
        const { label } = requirementsFor(document_type);
        throw new VendixHttpException(
          ErrorCodes.FISCAL_RESOLUTION_EXHAUSTED,
          extendable
            ? `La serie interna de «${label}» (${resolution.prefix}) no admitió el siguiente consecutivo ni después de ampliarla. ` +
                'No se asignó numeración.'
            : `La resolución ${resolution.prefix}${resolution.resolution_number} agotó su rango autorizado ` +
                `(${resolution.range_from}-${ceiling}). Solicita un rango nuevo en MUISCA y regístralo en ` +
                'Facturación → Resoluciones: numerar fuera del rango autorizado hace que la DIAN rechace el documento. ' +
                'No se asignó numeración.',
          {
            resolution_id: resolution.id,
            document_type,
            document_label: label,
            range_from: resolution.range_from,
            range_to: ceiling,
          },
        );
      }

      return tx.invoice_resolutions.findUnique({
        where: { id: resolution.id },
      });
    });

    if (!updated) {
      // Defensivo: la fila acaba de aceptar el `updateMany` dentro de la misma
      // transacción, así que llegar aquí significa que desapareció entre medias.
      throw new VendixHttpException(
        ErrorCodes.FISCAL_RESOLUTION_MISSING,
        `La resolución de «${requirementsFor(document_type).label}» dejó de existir mientras se le asignaba el ` +
          'consecutivo. No se asignó numeración; vuelve a intentarlo.',
        { document_type },
      );
    }

    const next_number = updated.current_number;
    const invoice_number = `${updated.prefix}${next_number}`;

    this.logger.log(
      `Generated ${document_type} number: ${invoice_number} (resolution #${updated.id})`,
    );

    return {
      invoice_number,
      resolution_id: updated.id,
    };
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
   * Modo STORE: el de siempre (`NCVS`/`NDVS`…), aunque otra tienda lo tenga; son
   * NIT distintos. Modo ORGANIZATION: todas las tiendas comparten la entidad, así
   * que si el prefijo por defecto ya existe en ella se deriva uno determinista
   * (`derivedInternalSeriesPrefixes`) que no exista en la entidad.
   *
   * ## Por qué revive en vez de crear siempre
   *
   * Crear una fila nueva con el MISMO prefijo reiniciaría el consecutivo en 1 y
   * emitiría `NC1` por segunda vez. Por eso la búsqueda de reutilización va sin
   * filtro de `is_active` ni vigencia.
   *
   * Corre dentro del candado del llamador (entidad, tipo, tienda). Para abrir
   * una serie nueva se toma además el candado (entidad, tipo): dos tiendas de la
   * misma entidad que abren serie a la vez no eligen el mismo prefijo.
   */
  private async provisionInternalSeries(
    tx: any,
    params: {
      accounting_entity_id: number;
      organization_id: number;
      document_type: FiscalDocumentType;
      scope: StoreNumberingScope;
      requested_resolution_id?: number;
    },
  ): Promise<any | null> {
    const {
      accounting_entity_id,
      organization_id,
      document_type,
      scope,
      requested_resolution_id,
    } = params;

    if (requested_resolution_id) return null;

    const default_prefix = internalSeriesPrefixFor(document_type);
    if (!default_prefix) return null;

    const now = new Date();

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

    // Abrir una serie nueva: candado de la entidad para elegir prefijo sin
    // carrera con otra tienda de la misma entidad.
    await lockResolutionSeries(tx, { accounting_entity_id, document_type });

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
          `Store ${scope.store_id} shares accounting entity ${accounting_entity_id} (ORGANIZATION) and ${default_prefix} ` +
            `is taken: opening its ${document_type} internal series with derived prefix ${picked.prefix}`,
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

  /** Serie sin tienda que varias tiendas pueden ver: no se adivina. */
  private ambiguousLegacySeries(
    row: any,
    document_type: FiscalDocumentType,
    scope: StoreNumberingScope,
  ): VendixHttpException {
    const label = requirementsFor(document_type).label;
    return new VendixHttpException(
      ErrorCodes.FISCAL_RESOLUTION_MISSING,
      `La numeración ${row.prefix ?? ''} de «${label}» no está asignada a ninguna tienda y la pueden ver varias. ` +
        'Asígnala a una sola tienda en Organización → Facturación → Resoluciones (o crea una para esta tienda). ' +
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
