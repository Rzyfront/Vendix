import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { emitProductionResolutionLoaded } from '@common/constants/fiscal-onboarding-events';

import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { TechnicalKeyVaultService } from '@common/services/technical-key-vault.service';
import { parsePlausibleFiscalDate } from '@common/utils/fiscal-date.util';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import {
  isFiscalDocumentType,
  requirementsFor,
  validateResolutionDraft,
  type FiscalDocumentType,
} from '../../../store/invoicing/fiscal-document-requirements';
import {
  RESOLUTION_DOCUMENT_TYPES,
  type ResolutionDocumentType,
} from '../../../store/invoicing/resolutions/dto/create-resolution.dto';
import {
  CORRECCION_POR_VIOLACION,
  ROTULO_CAMPO_INMUTABLE,
  toPublicResolution,
} from '../../../store/invoicing/resolutions/resolutions.service';
import {
  INTERNAL_SERIES_VALIDITY_YEARS,
  internalSeriesResolutionNumber,
} from '../../../store/invoicing/utils/invoice-number-generator';
import { assertTechnicalKeyShape } from '../../../store/invoicing/utils/technical-key.util';
import {
  checkNotePrefix,
  deactivateOtherActiveSeries,
  isSingleActiveDocumentType,
  lockResolutionForMaintenance,
  lockResolutionSeries,
  storeOwnershipCondition,
} from '../../../store/invoicing/utils/resolution-selection.util';
import { buildResolutionsInUse } from '../../../store/invoicing/utils/resolutions-in-use.util';
import {
  ESTABLISHMENTS_INCLUDE,
  syncEstablishmentAssignment,
  validateEstablishmentAssignment,
  withEstablishments,
} from '../../../store/invoicing/utils/establishment-assignment.util';
import { archiveResolutionInTx } from '../../../store/invoicing/utils/resolution-archive.util';
import { assertNoCrossTenantNumberingOverlap } from '../../../store/invoicing/utils/cross-tenant-numbering-guard.util';
import { assertNoSameIssuerRangeOverlap } from '../../../store/invoicing/utils/same-issuer-numbering.util';
import { assertTestNumberingStaysTest } from '../../../store/invoicing/utils/test-numbering.util';
import { ArchiveResolutionDto } from '../../../store/invoicing/resolutions/dto/archive-resolution.dto';
import { CheckOrgNotePrefixQueryDto } from './dto/check-org-note-prefix-query.dto';
import { CreateOrgInvoiceResolutionDto } from './dto/create-org-invoice-resolution.dto';
import { UpdateOrgInvoiceResolutionDto } from './dto/update-org-invoice-resolution.dto';

/**
 * Tope de años hacia adelante de `valid_to`: las series internas (notas) se
 * abren con vigencia de INTERNAL_SERIES_VALIDITY_YEARS; el resto, el default.
 */
function validToMaxYearsAhead(document_type: string): number | undefined {
  return isSingleActiveDocumentType(document_type)
    ? INTERNAL_SERIES_VALIDITY_YEARS + 1
    : undefined;
}

/** Campos que fijan la identidad fiscal de una resolución ante la DIAN. */
type CampoInmutable = keyof typeof ROTULO_CAMPO_INMUTABLE;

/**
 * Resoluciones y rangos de numeración DIAN — carril de ORGANIZACIÓN.
 *
 * ## Por qué este servicio no delega en `ResolutionsService`
 *
 * `ResolutionsService` (carril de tienda) es el cuello por el que pasan el panel
 * del comerciante, la consola de super admin (vía `TenantContextRunner`) y la API
 * directa. Este carril NO puede pasar por ahí: aquel servicio lee `store_id` del
 * `RequestContextService` y escribe con `StorePrismaService`, mientras que aquí
 * `store_id` es **opcional y legítimamente nulo** —una resolución de una
 * organización con `fiscal_scope=ORGANIZATION` no cuelga de ninguna tienda— y
 * llega en el DTO, no en el contexto. Forzar la delegación importaría la
 * suposición de tienda obligatoria y rompería el modelo multi-tienda.
 *
 * ## Cómo se evita entonces la tercera copia de las reglas
 *
 * Las reglas NO se reimplementan: se consumen.
 *
 *  - `validateResolutionDraft` / `requirementsFor` / `isFiscalDocumentType` /
 *    `RESOLUTION_DOCUMENT_TYPES` vienen del contrato
 *    `fiscal-document-requirements.ts`, que es puro justamente para que los tres
 *    carriles lean la misma tabla.
 *  - `CORRECCION_POR_VIOLACION` y `ROTULO_CAMPO_INMUTABLE` se importan del carril
 *    de tienda para que el comerciante lea EXACTAMENTE la misma corrección venga
 *    por donde venga.
 *  - Los códigos de error son los mismos (`INVOICING_RESOLUTION_005/007/008/009/010`),
 *    así que la UI mapea un solo contrato de errores.
 *
 * Lo que este servicio añade sobre el carril de tienda es sólo lo que aquel no
 * puede saber: resolución de `store_id` opcional contra el `fiscal_scope` de la
 * organización, y la entidad contable que sale de ahí.
 *
 * ## Qué se protege
 *
 * Un consecutivo autorizado. `invoice-flow.service.ts` inyecta
 * `resolution.technical_key` para TODOS los tipos de documento y
 * `dian-direct.provider.ts` la prefiere sobre `config.software_pin`: una ClTec
 * guardada en la resolución de un documento soporte hace que su CUDS se firme con
 * el 14º campo equivocado, la DIAN lo rechaza y el número que gastó no vuelve. Un
 * carril de escritura sin esta validación es por donde entra esa configuración.
 */
@Injectable()
export class OrgInvoiceResolutionsService {
  private readonly logger = new Logger(OrgInvoiceResolutionsService.name);

  constructor(
    private readonly prisma: OrganizationPrismaService,
    private readonly fiscalScope: FiscalScopeService,
    // `EncryptionModule` es `@Global()`, así que inyectarlo no pide un solo
    // cambio de módulo. Este carril escribía SÓLO `technical_key` en claro
    // mientras el de tienda ya sellaba las tres columnas: una resolución dada de
    // alta por organización nacía sin copia cifrada y sin huella, y la huella es
    // con lo que se detecta la ClTec repetida entre rangos. Dos escrituras del
    // mismo dato con distinto contrato es cómo un control de seguridad se apaga
    // por el lado que nadie mira.
    private readonly technicalKeyVault: TechnicalKeyVaultService,
    // QUI-1081: historial del onboarding fiscal. Opcional para no romper a
    // quien construye el servicio a mano (specs).
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  private requireOrganizationId(): number {
    const organization_id = RequestContextService.getOrganizationId();
    if (!organization_id) {
      throw new ForbiddenException('Organization context is required');
    }
    return organization_id;
  }

  async findAll(
    store_id?: number,
    include_archived = false,
    establishment_store_id?: number,
  ) {
    const organization_id = this.requireOrganizationId();
    const where: any = { organization_id };
    if (!include_archived) where.archived_at = null;
    if (typeof store_id === 'number') where.store_id = store_id;
    // F8 · filtro por establecimiento asignado (modo ORGANIZATION).
    // POR TIENDA: las numeraciones de esa tienda (por `store_id` o asignación).
    if (typeof establishment_store_id === 'number') {
      Object.assign(where, storeOwnershipCondition(establishment_store_id));
    }

    const rows = await this.prisma.invoice_resolutions.findMany({
      where,
      orderBy: [{ is_active: 'desc' }, { valid_to: 'desc' }],
      include: {
        store: { select: { id: true, name: true, slug: true } },
        accounting_entity: {
          select: { id: true, name: true, fiscal_scope: true, store_id: true },
        },
        _count: { select: { invoices: true } },
        ...ESTABLISHMENTS_INCLUDE,
      },
    });

    // MISMA función que el carril de tienda, importada y no reescrita: la clave
    // técnica es el secreto con el que se hashea el CUFE de cada factura de la
    // resolución, y un `include` sin `select` la devuelve entera —junto con su
    // versión cifrada y su huella— a cualquiera que liste resoluciones. Dos
    // sanitizadores paralelos es exactamente cómo un carril se queda atrás
    // cuando el otro se arregla.
    return rows.map((row: any) => withEstablishments(toPublicResolution(row)));
  }

  /**
   * Resolución en uso por tipo de documento para la entidad contable de la
   * organización (o de `store_id` si el alcance fiscal es STORE). Misma regla
   * que el generador de consecutivos.
   */
  async findInUse(store_id?: number) {
    const organization_id = this.requireOrganizationId();
    // Con tienda: se valida que sea de la organización. Sin tienda solo vale en
    // modo ORGANIZATION (vista de toda la entidad); en STORE se exige.
    const resolved_store_id =
      typeof store_id === 'number' ||
      (await this.fiscalScope.requireFiscalScope(organization_id)) !==
        'ORGANIZATION'
        ? await this.resolveStoreIdForWrite(organization_id, store_id)
        : null;
    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id,
        store_id: resolved_store_id,
      });
    return buildResolutionsInUse(this.prisma.withoutScope(), {
      accounting_entity_id: accounting_entity.id,
      now: new Date(),
      // F8 · con tienda elegida, la vista de emisión de ESA tienda (misma
      // selección que el generador); sin tienda, la de toda la entidad.
      store_id: typeof store_id === 'number' ? store_id : undefined,
    });
  }

  /** QUI-1431 · ¿Otra cuenta con el mismo NIT ya usa ese prefijo de notas? */
  async checkNotePrefix(query: CheckOrgNotePrefixQueryDto) {
    const organization_id = this.requireOrganizationId();
    // Mismo alcance que `create`: la entidad de la tienda elegida. Sin tienda
    // solo hay una entidad que revisar en modo ORGANIZATION; en STORE todavía no
    // se sabe con qué NIT saldría, así que no se avisa nada.
    if (
      query.store_id === undefined &&
      (await this.fiscalScope.requireFiscalScope(organization_id)) !==
        'ORGANIZATION'
    ) {
      return { used_elsewhere: false, suggested_prefix: null };
    }
    const store_id =
      query.store_id === undefined
        ? null
        : await this.resolveStoreIdForWrite(organization_id, query.store_id);
    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id,
        store_id,
      });
    return checkNotePrefix(this.prisma.withoutScope(), {
      accounting_entity_id: accounting_entity.id,
      document_type: query.document_type,
      prefix: query.prefix,
      store_id,
    });
  }

  async findOne(id: number) {
    const organization_id = this.requireOrganizationId();
    const resolution = await this.findOneInternal(id, organization_id);
    return withEstablishments(toPublicResolution(resolution));
  }

  /**
   * La fila COMPLETA, para uso interno.
   *
   * `update` y `remove` necesitan comparar contra `technical_key` —para saber
   * si cambió y para reconstruir el borrador que valida los requisitos
   * fiscales—, así que no pueden consumir la versión saneada. Separarlas es lo
   * que permite que `findOne` (la que sí sale por HTTP) nunca devuelva el
   * secreto.
   */
  private async findOneInternal(id: number, organization_id: number) {
    const resolution = await this.prisma.invoice_resolutions.findFirst({
      where: { id, organization_id },
      include: {
        store: { select: { id: true, name: true, slug: true } },
        accounting_entity: {
          select: { id: true, name: true, fiscal_scope: true, store_id: true },
        },
        _count: { select: { invoices: true } },
        ...ESTABLISHMENTS_INCLUDE,
      },
    });

    if (!resolution) {
      throw new NotFoundException('Invoice resolution not found');
    }

    return resolution;
  }

  async create(dto: CreateOrgInvoiceResolutionDto) {
    // Primero lo que no toca la base: un payload que la DIAN rechazaría no tiene
    // por qué gastar queries de resolución de tienda y entidad contable antes de
    // que se lo digan. Mismo orden que el carril de tienda.
    const document_type = this.normalizeDocumentType(dto.document_type);
    this.assertFiscalRequirements({
      document_type,
      resolution_number: dto.resolution_number,
      technical_key: dto.technical_key,
    });
    // `assertFiscalRequirements` juzga si la clave DEBE estar; esto juzga si la
    // que trajeron sirve. Son preguntas distintas y hasta ahora sólo el carril
    // de tienda hacía la segunda: por acá entraba una ClTec mal copiada sin que
    // nadie la mirara, y una ClTec mal copiada quema un consecutivo autorizado.
    // Se guarda lo que devuelve —normalizado—, no `dto.technical_key`.
    const technical_key = assertTechnicalKeyShape(dto.technical_key, {
      prefix: dto.prefix,
    });
    this.assertRange(dto.range_from, dto.range_to);

    // Validadas, no solo convertidas: el escáner por IA y un año a medio teclear
    // producen fechas ISO válidas pero imposibles, que después viajan al período
    // de autorización del XML.
    const resolution_date = parsePlausibleFiscalDate(
      'fecha de resolución',
      dto.resolution_date,
    );
    const valid_from = parsePlausibleFiscalDate('válida desde', dto.valid_from);
    const valid_to = parsePlausibleFiscalDate('válida hasta', dto.valid_to, {
      max_years_ahead: validToMaxYearsAhead(document_type),
    });
    this.assertValidityWindow(valid_from, valid_to);

    const organization_id = this.requireOrganizationId();
    const store_id = await this.resolveStoreIdForWrite(
      organization_id,
      dto.store_id,
    );
    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id,
        store_id,
      });

    await this.assertPrefixFree(accounting_entity.id, dto.prefix);

    // POR TIENDA: la numeración es de `store_id` y de nadie más. En modo
    // ORGANIZATION se registra además su asignación (la tabla puente), y una
    // lista que nombre otra tienda o varias se rechaza.
    this.assertAssignmentMatchesStore(dto.establishment_store_ids, store_id);
    const establishment_store_ids = await validateEstablishmentAssignment(
      this.prisma.withoutScope(),
      {
        organization_id,
        accounting_entity_id: accounting_entity.id,
        document_type,
        establishment_store_ids: [store_id],
      },
    );

    const { resolution, deactivated_resolution_ids } = await this.prisma
      .withoutScope()
      .$transaction(async (tx: any) => {
        // Serializa contra activaciones concurrentes y contra la emisión (misma
        // llave que el generador de consecutivos).
        if (isSingleActiveDocumentType(document_type)) {
          await lockResolutionSeries(tx, {
            accounting_entity_id: accounting_entity.id,
            document_type,
            store_id,
          });
        }
        // El prefijo NO se bloquea entre tiendas: solo se rechaza el cruce de
        // rangos con otra serie del mismo NIT (mismo prefijo y tipo). Dentro de
        // la transacción y bajo el candado (NIT, prefijo, tipo) de la 017: dos
        // altas del mismo NIT a la vez no pasan la guarda las dos.
        await assertNoSameIssuerRangeOverlap(tx, {
          lock_in_transaction: true,
          organization_id,
          accounting_entity_id: accounting_entity.id,
          prefix: dto.prefix,
          document_type,
          range_from: dto.range_from,
          range_to: dto.range_to,
        });
        // Guarda entre cuentas: mismo NIT emisor + prefijo + tipo con rango solapado.
        await assertNoCrossTenantNumberingOverlap(tx, {
          lock_in_transaction: true,
          accounting_entity_id: accounting_entity.id,
          document_type,
          prefix: dto.prefix,
          range_from: dto.range_from,
          range_to: dto.range_to,
        });
        const resolution = await tx.invoice_resolutions.create({
          data: {
            organization_id,
            store_id,
            accounting_entity_id: accounting_entity.id,
            document_type,
            // Las notas no cuelgan de una Autorización de Numeración y no tienen
            // número DIAN que poner, pero la columna es NOT NULL y su fila sigue
            // siendo obligatoria para `generateNextNumber`. Sin este respaldo el alta
            // de una nota por este carril moría con un error de base (500).
            resolution_number: this.resolveResolutionNumber(
              dto.resolution_number,
              dto.prefix,
            ),
            resolution_date,
            prefix: dto.prefix,
            range_from: dto.range_from,
            range_to: dto.range_to,
            current_number: dto.range_from - 1, // El piso autorizado, aún sin consumir
            valid_from,
            valid_to,
            is_active: dto.is_active ?? true,
            // Las TRES columnas de la ClTec a la vez —claro, cifrado y huella—, con
            // la misma función que usa el carril de tienda. Escribir una sin las
            // otras deja la fila afirmando dos cosas distintas sobre la misma clave.
            ...this.technicalKeyVault.sealForWrite(technical_key),
          },
          include: {
            store: { select: { id: true, name: true, slug: true } },
            accounting_entity: {
              select: {
                id: true,
                name: true,
                fiscal_scope: true,
                store_id: true,
              },
            },
          },
        });
        // Una sola serie de notas activa por (entidad, tipo): activar esta apaga
        // las demás, en la MISMA transacción que el alta.
        const deactivated_resolution_ids = resolution.is_active
          ? await deactivateOtherActiveSeries(tx, {
              accounting_entity_id: accounting_entity.id,
              document_type,
              keep_id: resolution.id,
              store_id,
              entity_owned_by_store:
                accounting_entity.store_id === store_id,
            })
          : [];
        // Recién creada no tiene tiendas: solo se escribe si se pidieron.
        resolution.establishments = [];
        if (establishment_store_ids.length > 0) {
          await syncEstablishmentAssignment(tx, {
            resolution,
            next_ids: establishment_store_ids,
          });
          resolution.establishments =
            await tx.invoice_resolution_establishments.findMany({
              where: { invoice_resolution_id: resolution.id },
              ...ESTABLISHMENTS_INCLUDE.establishments,
            });
        }
        return { resolution, deactivated_resolution_ids };
      });

    this.logger.log(
      `Org invoice resolution ${resolution.id} created for org ${organization_id}, entity ${accounting_entity.id}`,
    );
    emitProductionResolutionLoaded(this.events, resolution, 'manual');
    if (deactivated_resolution_ids.length > 0) {
      this.logger.log(
        `Org invoice resolution ${resolution.id} (${document_type}) activated: deactivated previous active series ${deactivated_resolution_ids.join(', ')}`,
      );
    }

    return {
      ...withEstablishments(toPublicResolution(resolution)),
      deactivated_resolution_ids,
    };
  }

  async update(id: number, dto: UpdateOrgInvoiceResolutionDto) {
    // La fila COMPLETA: más abajo se compara `current.technical_key` para
    // decidir si la clave cambió, y la versión saneada ya no la trae.
    const current = await this.findOneInternal(
      id,
      this.requireOrganizationId(),
    );

    // Archivada = solo lectura: primero que cualquier otra validación.
    if (current.archived_at) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_016,
        'La resolución está archivada y es de solo lectura.',
        { resolution_id: id },
      );
    }
    assertTestNumberingStaysTest(current, dto);

    // `current_number` arranca en `range_from - 1`. Alcanzar `range_from`
    // significa que la DIAN ya vio un consecutivo salido de este rango —incluido
    // el set de pruebas de habilitación, que quema números sin escribir filas en
    // `invoices`—, y a partir de ahí la identidad fiscal de la fila está
    // comprometida con documentos ya reportados.
    const consumed = current.current_number >= current.range_from;

    if (consumed) {
      const inmutables: CampoInmutable[] = [];
      if (dto.prefix !== undefined && dto.prefix !== current.prefix) {
        inmutables.push('prefix');
      }
      if (
        dto.document_type !== undefined &&
        dto.document_type !== current.document_type
      ) {
        inmutables.push('document_type');
      }
      if (
        dto.range_from !== undefined &&
        dto.range_from !== current.range_from
      ) {
        inmutables.push('range_from');
      }
      if (
        dto.resolution_number !== undefined &&
        dto.resolution_number !== current.resolution_number
      ) {
        inmutables.push('resolution_number');
      }
      if (inmutables.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_RESOLUTION_005,
          `La resolución ya consumió numeración ante la DIAN (va en ${current.current_number}): ${inmutables
            .map((campo) => ROTULO_CAMPO_INMUTABLE[campo])
            .join(
              ', ',
            )} no se puede cambiar sin re-etiquetar documentos ya reportados. Crea una resolución nueva con esos datos y desactiva esta.`,
          {
            resolution_id: id,
            immutable_fields: inmutables,
            current_number: current.current_number,
          },
        );
      }
    }

    const next_document_type =
      dto.document_type !== undefined
        ? this.normalizeDocumentType(dto.document_type)
        : (current.document_type as FiscalDocumentType);
    // Factura -> nota (serie interna): la fila hereda ClTec y número DIAN de la
    // factura y la UI oculta el campo. Una serie interna no lleva ninguno de los
    // dos: la ClTec resultante es null y el número toma el rótulo interno.
    const becomes_internal_series =
      isSingleActiveDocumentType(next_document_type) &&
      !isSingleActiveDocumentType(current.document_type as FiscalDocumentType) &&
      dto.technical_key === undefined;
    const next_resolution_number =
      dto.resolution_number !== undefined
        ? dto.resolution_number
        : becomes_internal_series
          ? internalSeriesResolutionNumber(dto.prefix ?? current.prefix)
          : current.resolution_number;
    const next_technical_key =
      dto.technical_key !== undefined
        ? dto.technical_key
        : becomes_internal_series
          ? null
          : current.technical_key;

    // Los requisitos por tipo se re-juzgan SOLO si el PATCH toca alguno de los
    // campos que los deciden. Alternar `is_active` tiene que funcionar siempre:
    // es la única vía para retirar la resolución SETP de habilitación —que no se
    // puede borrar porque ya consumió numeración— y una fila anterior a esta
    // validación puede venir incumpliendo el contrato.
    if (
      dto.document_type !== undefined ||
      dto.resolution_number !== undefined ||
      dto.technical_key !== undefined
    ) {
      this.assertFiscalRequirements(
        {
          document_type: next_document_type,
          resolution_number: next_resolution_number,
          technical_key: next_technical_key,
        },
        { resolution_id: id },
      );
    }

    const next_range_from = dto.range_from ?? current.range_from;
    const next_range_to = dto.range_to ?? current.range_to;
    if (dto.range_from !== undefined || dto.range_to !== undefined) {
      this.assertRange(next_range_from, next_range_to, { resolution_id: id });
      // Bajar el techo por debajo de lo ya consumido haría que la siguiente
      // asignación reutilizara un número que ya viaja en un documento reportado.
      if (consumed && next_range_to < current.current_number) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_RESOLUTION_009,
          `El rango ya va en ${current.current_number}: el número final no puede quedar por debajo. Sube el número final o crea una resolución nueva para el rango siguiente.`,
          {
            resolution_id: id,
            range_to: next_range_to,
            current_number: current.current_number,
          },
        );
      }
    }

    const next_valid_from = dto.valid_from
      ? parsePlausibleFiscalDate('válida desde', dto.valid_from)
      : current.valid_from;
    const next_valid_to = dto.valid_to
      ? parsePlausibleFiscalDate('válida hasta', dto.valid_to, {
          max_years_ahead: validToMaxYearsAhead(next_document_type),
        })
      : current.valid_to;
    if (dto.valid_from !== undefined || dto.valid_to !== undefined) {
      this.assertValidityWindow(next_valid_from, next_valid_to, {
        resolution_id: id,
      });
    }

    const update_data: any = {};

    if (dto.resolution_number !== undefined) {
      update_data.resolution_number = dto.resolution_number;
    } else if (becomes_internal_series) {
      update_data.resolution_number = next_resolution_number;
    }
    if (becomes_internal_series) {
      Object.assign(update_data, this.technicalKeyVault.sealForWrite(null));
    }
    if (dto.resolution_date !== undefined) {
      update_data.resolution_date = parsePlausibleFiscalDate(
        'fecha de resolución',
        dto.resolution_date,
      );
    }
    if (dto.prefix !== undefined) update_data.prefix = dto.prefix;
    if (dto.document_type !== undefined) {
      update_data.document_type = next_document_type;
    }
    if (dto.range_from !== undefined) update_data.range_from = dto.range_from;
    if (dto.range_to !== undefined) update_data.range_to = dto.range_to;
    // Una fila sin consumo lleva `current_number = range_from - 1` por
    // construcción (ver `create`). Si el piso se mueve hay que re-sembrarlo: si
    // se queda apuntando al piso viejo, el siguiente documento sale con un
    // número que el rango nuevo ya no cubre —y esa es justo la numeración no
    // autorizada que el resto de este servicio se dedica a impedir.
    if (
      !consumed &&
      dto.range_from !== undefined &&
      dto.range_from !== current.range_from
    ) {
      update_data.current_number = dto.range_from - 1;
    }
    if (dto.valid_from !== undefined) update_data.valid_from = next_valid_from;
    if (dto.valid_to !== undefined) update_data.valid_to = next_valid_to;
    // `!== undefined` y nada más: un defecto materializado en el DTO reactivaría
    // en silencio una resolución retirada. Por eso `CreateOrgInvoiceResolutionDto`
    // y su `PartialType` no llevan inicializadores de propiedad.
    if (dto.is_active !== undefined) update_data.is_active = dto.is_active;
    if (dto.technical_key !== undefined) {
      // Normalizada y validada, igual que en el alta. Mandar `null` para borrar
      // la clave sigue siendo válido —lo juzga `assertFiscalRequirements` según
      // el tipo de documento—; lo que ya no pasa es una clave presente y rota.
      // Las TRES columnas juntas, igual que en el alta: `sealForWrite` devuelve
      // siempre las tres —incluso en `null`— porque un `undefined` haría que
      // Prisma dejara la columna como estaba, y en un cambio de clave eso
      // conservaría el cifrado y la huella de la ANTERIOR. La fila apuntaría a
      // dos claves a la vez y la que mandaría al recomputar el CUFE sería la
      // vieja.
      Object.assign(
        update_data,
        this.technicalKeyVault.sealForWrite(
          assertTechnicalKeyShape(dto.technical_key, { resolution_id: id }),
        ),
      );
    }

    let next_accounting_entity_id = current.accounting_entity_id;
    let next_store_id: number | null = current.store_id ?? null;
    const assigned_store_ids: number[] = (current.establishments ?? []).map(
      (e: { store_id: number }) => e.store_id,
    );
    // P1-2 · Serie consumida o compartida (más de una tienda asignada, aunque
    // no haya consumido): recibir su tienda actual o una de las ya asignadas es
    // «sin cambio». No se reescriben `store_id` ni las asignaciones:
    // des-compartir en silencio dejaba a las otras tiendas sin numeración. Solo
    // `confirm_unshare: true` la des-comparte.
    const store_unchanged =
      dto.store_id !== undefined &&
      (assigned_store_ids.length > 1 || consumed) &&
      dto.confirm_unshare !== true &&
      typeof dto.store_id === 'number' &&
      (dto.store_id === current.store_id ||
        assigned_store_ids.includes(dto.store_id));
    if (dto.store_id !== undefined && !store_unchanged) {
      const store_id = await this.resolveStoreIdForWrite(
        current.organization_id,
        dto.store_id,
      );
      // Una numeración que ya consumió números no cambia de tienda: esos
      // documentos ya salieron a nombre de la tienda actual.
      if (
        consumed &&
        current.store_id != null &&
        current.store_id !== store_id
      ) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_RESOLUTION_005,
          `La numeración ${current.prefix ?? ''} ya consumió números (va en ${current.current_number}): ` +
            'no se puede pasar a otra tienda. Crea una numeración propia para esa tienda.',
          {
            resolution_id: id,
            immutable_fields: ['store_id'],
            current_number: current.current_number,
          },
        );
      }
      next_store_id = store_id;
      const accounting_entity =
        await this.fiscalScope.resolveAccountingEntityForFiscal({
          organization_id: current.organization_id,
          store_id,
        });
      update_data.store_id = store_id;
      update_data.accounting_entity_id = accounting_entity.id;
      next_accounting_entity_id = accounting_entity.id;
    }

    // Mover la resolución de entidad fiscal o cambiarle el prefijo la lleva al
    // mismo eje del índice único que vigila el alta. Sin este chequeo el choque
    // volvía como P2002 crudo, o sea un 500 sin pista. Sólo se paga la query
    // cuando el PATCH mueve realmente uno de los dos campos.
    const next_prefix = dto.prefix ?? current.prefix;
    if (
      next_accounting_entity_id !== current.accounting_entity_id ||
      next_prefix !== current.prefix
    ) {
      await this.assertPrefixFree(next_accounting_entity_id, next_prefix, id);
    }

    // Cambiar prefijo, tipo, rango o tienda (entidad) no puede cruzar la fila
    // con otra serie del mismo NIT. Editar sin tocarlos no lo juzga (los datos
    // heredados no se re-validan al editar la vigencia). Reactivar una fila sin
    // consumir también se juzga: mientras estuvo inactiva otra serie del mismo
    // NIT pudo tomar ese rango. El prefijo compartido con otra tienda de otro
    // NIT nunca bloquea.
    const reactivates_unconsumed =
      !consumed && dto.is_active === true && current.is_active !== true;
    // Se evalúa dentro de la transacción, bajo el candado del emisor.
    const judge_same_issuer =
      reactivates_unconsumed ||
      next_prefix !== current.prefix ||
      next_document_type !== current.document_type ||
      next_range_from !== current.range_from ||
      next_range_to !== current.range_to ||
      next_accounting_entity_id !== current.accounting_entity_id;

    // POR TIENDA: la asignación sigue a `store_id`. La lista, si llega, debe
    // nombrar esa tienda.
    if (dto.establishment_store_ids !== undefined) {
      this.assertAssignmentMatchesStore(
        dto.establishment_store_ids,
        next_store_id,
      );
    }
    // Reenviar la misma tienda (el formulario siempre la manda) no reescribe
    // nada: solo un cambio real de tienda toca la asignación.
    const next_establishment_ids =
      next_store_id != null && next_store_id !== (current.store_id ?? null)
        ? await validateEstablishmentAssignment(this.prisma.withoutScope(), {
            organization_id: current.organization_id,
            accounting_entity_id: next_accounting_entity_id,
            document_type: next_document_type,
            establishment_store_ids: [next_store_id],
          })
        : undefined;

    const { updated, deactivated_resolution_ids } = await this.prisma
      .withoutScope()
      .$transaction(async (tx: any) => {
        // Orden único tienda → entidad → emisor → resolución (R2): las llaves
        // de las tiendas que pueden estar consumiendo la fila y la del DESTINO
        // (tipo/entidad/tienda resultantes), luego entidades, el emisor (NIT,
        // prefijo destino, tipo) de las guardas 018/017 y la resolución.
        await lockResolutionForMaintenance(
          tx,
          {
            id: current.id,
            accounting_entity_id: current.accounting_entity_id,
            document_type: current.document_type,
            store_id: current.store_id ?? null,
          },
          {
            destination: {
              accounting_entity_id: next_accounting_entity_id,
              document_type: next_document_type,
              store_id: next_store_id,
            },
            issuer: {
              accounting_entity_id: next_accounting_entity_id,
              prefixes: [next_prefix],
              document_type: next_document_type,
            },
          },
        );
        if (judge_same_issuer) {
          await assertNoSameIssuerRangeOverlap(tx, {
            lock_in_transaction: true,
            organization_id: current.organization_id,
            accounting_entity_id: next_accounting_entity_id,
            prefix: next_prefix,
            document_type: next_document_type,
            range_from: next_range_from,
            range_to: next_range_to,
            exclude_resolution_id: id,
          });
        }
        if (
          dto.prefix !== undefined ||
          dto.range_from !== undefined ||
          dto.range_to !== undefined ||
          dto.document_type !== undefined ||
          next_accounting_entity_id !== current.accounting_entity_id
        ) {
          await assertNoCrossTenantNumberingOverlap(tx, {
            lock_in_transaction: true,
            accounting_entity_id: next_accounting_entity_id,
            document_type: next_document_type,
            prefix: next_prefix,
            range_from: dto.range_from ?? current.range_from,
            range_to: dto.range_to ?? current.range_to,
            exclude_resolution_id: id,
          });
        }
        if (next_establishment_ids !== undefined) {
          await syncEstablishmentAssignment(tx, {
            resolution: current,
            next_ids: next_establishment_ids,
          });
        }
        const updated = await tx.invoice_resolutions.update({
          where: { id },
          data: update_data,
          include: {
            store: { select: { id: true, name: true, slug: true } },
            accounting_entity: {
              select: {
                id: true,
                name: true,
                fiscal_scope: true,
                store_id: true,
              },
            },
            ...ESTABLISHMENTS_INCLUDE,
          },
        });
        // Una sola serie de notas activa por (entidad, tipo): solo en TRANSICIÓN
        // (pasa de inactiva a activa, o cambia de tipo/entidad estando activa).
        // Editar el rango/vigencia de la nota ya activa no apaga nada.
        const transitioned =
          current.is_active === false ||
          next_document_type !== current.document_type ||
          next_accounting_entity_id !== current.accounting_entity_id ||
          next_store_id !== (current.store_id ?? null);
        const deactivated_resolution_ids = updated.is_active && transitioned
          ? await deactivateOtherActiveSeries(tx, {
              accounting_entity_id: next_accounting_entity_id,
              document_type: next_document_type,
              keep_id: id,
              store_id: next_store_id,
              entity_owned_by_store:
                next_store_id != null &&
                updated.accounting_entity?.store_id === next_store_id,
            })
          : [];
        return { updated, deactivated_resolution_ids };
      });

    this.logger.log(`Org invoice resolution #${id} updated`);
    if (deactivated_resolution_ids.length > 0) {
      this.logger.log(
        `Org invoice resolution #${id} (${next_document_type}) active: deactivated other active series ${deactivated_resolution_ids.join(', ')}`,
      );
    }
    return {
      ...withEstablishments(toPublicResolution(updated)),
      deactivated_resolution_ids,
    };
  }

  /**
   * Archivado lógico (nunca hay borrado físico). `findOneInternal` valida la
   * organización; la transacción corre sin scope porque el util toma el
   * advisory lock de la serie y toca otras tablas.
   */
  async archive(id: number, dto: ArchiveResolutionDto) {
    const organization_id = this.requireOrganizationId();
    const current = await this.findOneInternal(id, organization_id);

    const { archived, replacement } = await this.prisma
      .withoutScope()
      .$transaction((tx) =>
        archiveResolutionInTx(tx, {
          resolution: current,
          user_id: RequestContextService.getContext()?.user_id ?? null,
          now: new Date(),
          replacement_prefix: dto.replacement_prefix,
          organization_id,
        }),
      );

    this.logger.log(`Org invoice resolution #${id} archived`);
    return {
      ...toPublicResolution(archived),
      replacement_resolution_id: replacement?.id ?? null,
    };
  }

  /** `DELETE` conserva su ruta pero archiva (sin reemplazo). */
  async remove(id: number) {
    return this.archive(id, {});
  }

  /**
   * `establishment_store_ids` es compatibilidad con clientes viejos: si llega,
   * solo puede nombrar la tienda de la numeración.
   */
  private assertAssignmentMatchesStore(
    establishment_store_ids: number[] | undefined | null,
    store_id: number | null,
  ): void {
    if (establishment_store_ids == null) return;
    const ids = Array.from(new Set(establishment_store_ids));
    if (ids.length === 0) return;
    if (ids.length > 1 || ids[0] !== store_id) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_ESTABLISHMENT_003,
        'Una numeración solo puede asignarse a una tienda: la tienda que la usa.',
        { establishment_store_ids: ids, store_id },
      );
    }
  }

  /**
   * Tienda dueña de la numeración. POR TIENDA (regla de Rafael): obligatoria
   * en los dos modos fiscales. En ORGANIZATION la organización la crea y
   * administra, pero cada numeración es de UNA tienda y solo esa la usa; no
   * existe una numeración «de la organización» que compartan las tiendas.
   */
  private async resolveStoreIdForWrite(
    organization_id: number,
    requested_store_id?: number | null,
  ): Promise<number> {
    if (typeof requested_store_id !== 'number') {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_ESTABLISHMENT_003,
        'Elige la tienda dueña de esta numeración: cada numeración pertenece a una sola tienda.',
      );
    }

    const store = await this.prisma.stores.findFirst({
      where: {
        id: requested_store_id,
        organization_id,
        is_active: true,
      },
      select: { id: true },
    });

    if (!store) {
      throw new ForbiddenException(
        'Store does not belong to the current organization',
      );
    }

    return store.id;
  }

  // ---------------------------------------------------------------------------
  // Validación cruzada. Las reglas las declara `fiscal-document-requirements.ts`
  // y las redacta el carril de tienda; aquí sólo se aplican y se traducen a HTTP
  // con los MISMOS códigos, para que la UI no tenga que distinguir el carril.
  // ---------------------------------------------------------------------------

  /**
   * Dentro de UNA entidad contable el prefijo pertenece a una sola fila (índice
   * único). Entre entidades —también con el mismo NIT— el prefijo puede
   * repetirse; ahí solo se rechaza el cruce de rangos (018).
   *
   * Mira `(accounting_entity_id, prefix)` —el mismo eje del índice único
   * `invoice_resolutions_entity_prefix_uidx`, sin `document_type` y sin
   * `is_active`— y con el mismo cliente que hace la escritura: `withoutScope()`.
   * Mirar por otro eje o con el cliente scopeado podía no ver la fila con la que
   * iba a colisionar, y el duplicado salía como P2002 crudo.
   */
  private async assertPrefixFree(
    accounting_entity_id: number,
    prefix: string,
    ignore_resolution_id?: number,
  ): Promise<void> {
    const existing = await this.prisma
      .withoutScope()
      .invoice_resolutions.findFirst({
        where: {
          accounting_entity_id,
          prefix,
          ...(ignore_resolution_id !== undefined && {
            id: { not: ignore_resolution_id },
          }),
        },
        select: {
          id: true,
          resolution_number: true,
          document_type: true,
          is_active: true,
        },
      });

    if (!existing) return;

    const rotulo = isFiscalDocumentType(existing.document_type)
      ? requirementsFor(existing.document_type).label
      : existing.document_type;

    throw new VendixHttpException(
      ErrorCodes.INVOICING_RESOLUTION_007,
      `Ya existe una resolución con prefijo "${prefix}" para ${rotulo} (número ${
        existing.resolution_number
      }${
        existing.is_active ? '' : ', desactivada'
      }). Ese prefijo ya está en otra resolución de esta misma entidad contable; usa otro prefijo.`,
      {
        resolution_id: existing.id,
        prefix,
        document_type: existing.document_type,
        is_active: existing.is_active,
      },
    );
  }

  /**
   * Resuelve y valida el tipo de documento. Sin él, `sales_invoice` — el defecto
   * histórico de la columna y del generador de consecutivos.
   */
  private normalizeDocumentType(
    value: string | undefined | null,
  ): ResolutionDocumentType {
    const document_type = value ?? 'sales_invoice';

    if (!isFiscalDocumentType(document_type)) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_008,
        `«${document_type}» no es un tipo de documento fiscal reconocido. Elige uno de: ${RESOLUTION_DOCUMENT_TYPES.map(
          (tipo) => requirementsFor(tipo).label,
        ).join(', ')}.`,
        { document_type },
      );
    }

    if (
      !(RESOLUTION_DOCUMENT_TYPES as readonly FiscalDocumentType[]).includes(
        document_type,
      )
    ) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_008,
        `${requirementsFor(document_type).label} no numera contra una resolución: lleva su propio consecutivo NumNE. Configúralo en la habilitación de nómina electrónica, no en resoluciones de numeración.`,
        { document_type },
      );
    }

    return document_type as ResolutionDocumentType;
  }

  /**
   * `invoice_resolutions.resolution_number` es NOT NULL, pero las notas no
   * cuelgan de una Autorización de Numeración y no tienen número DIAN que poner.
   * Su fila existe igual porque `generateNextNumber` la busca por `document_type`
   * y sin ella lanza `FISCAL_RESOLUTION_MISSING`, así que se rotula como interna.
   *
   * Solo se llega aquí con el número vacío para tipos que NO lo exigen:
   * `assertFiscalRequirements` ya cortó a los que sí.
   */
  private resolveResolutionNumber(
    resolution_number: string | undefined | null,
    prefix: string,
  ): string {
    const declarado = resolution_number?.trim();
    return declarado ? declarado : `INTERNA-${prefix}`;
  }

  /**
   * Aplica el contrato de requisitos por tipo de documento.
   *
   * Idéntico al del carril de tienda hasta el mensaje: las violaciones las emite
   * `validateResolutionDraft` y la corrección concreta sale de
   * `CORRECCION_POR_VIOLACION`, ambas compartidas. Si la redacción cambia allá,
   * cambia aquí.
   */
  private assertFiscalRequirements(
    draft: {
      document_type: FiscalDocumentType;
      resolution_number?: string | null;
      technical_key?: string | null;
    },
    details: Record<string, unknown> = {},
  ): void {
    const violations = validateResolutionDraft(draft);
    if (violations.length === 0) return;

    const requirements = requirementsFor(draft.document_type);
    throw new VendixHttpException(
      ErrorCodes.INVOICING_RESOLUTION_008,
      violations
        .map(
          (violation) =>
            `${violation.message} ${CORRECCION_POR_VIOLACION[violation.code]}`,
        )
        .join(' '),
      {
        ...details,
        document_type: draft.document_type,
        document_label: requirements.label,
        key_algorithm: requirements.key_algorithm,
        violations: violations.map(({ field, code }) => ({ field, code })),
      },
    );
  }

  /** El rango tiene que ser un intervalo real de enteros positivos. */
  private assertRange(
    range_from: number,
    range_to: number,
    details: Record<string, unknown> = {},
  ): void {
    if (
      !Number.isInteger(range_from) ||
      !Number.isInteger(range_to) ||
      range_from < 1 ||
      range_to < 1
    ) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_009,
        `El rango autorizado (${range_from} a ${range_to}) tiene que ir de un número entero a otro, ambos desde 1 en adelante. Cópialos tal cual de la autorización de numeración.`,
        { ...details, range_from, range_to },
      );
    }

    if (range_from > range_to) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_009,
        `El rango autorizado empieza en ${range_from} y termina en ${range_to}: el número final no puede ser menor que el inicial. Revisa cuál de los dos va en cada campo.`,
        { ...details, range_from, range_to },
      );
    }
  }

  /** La vigencia tiene que abrir una ventana, no cerrarla. */
  private assertValidityWindow(
    valid_from: Date,
    valid_to: Date,
    details: Record<string, unknown> = {},
  ): void {
    if (valid_from.getTime() >= valid_to.getTime()) {
      const desde = valid_from.toISOString().slice(0, 10);
      const hasta = valid_to.toISOString().slice(0, 10);
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_010,
        `La vigencia va del ${desde} al ${hasta}: la fecha final tiene que ser posterior a la inicial, o la resolución nace sin un solo día hábil y el generador de consecutivos nunca la encuentra. Corrige las fechas de vigencia de la autorización.`,
        { ...details, valid_from: desde, valid_to: hasta },
      );
    }
  }
}
