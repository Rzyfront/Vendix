import { Injectable } from '@nestjs/common';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { TechnicalKeyVaultService } from '@common/services/technical-key-vault.service';
import { isHabilitacionResolution } from '@common/interfaces/fiscal-status.interface';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { isHabilitationNumbering } from '../dian-config/habilitation-numbering.util';
import { isWellFormedTechnicalKey } from '../fiscal-document-requirements';
import { InvoiceEmissionGateService } from '../services/invoice-emission-gate.service';
import {
  ESTABLISHMENT_ADDRESS_SELECT,
  ESTABLISHMENT_ADDRESS_WHERE,
  findUnrecognizedCity,
  formatEstablishmentAddress,
  pickEstablishmentAddress,
} from '../utils/establishment-address.util';
import {
  isResolutionExhausted,
  listStoreResolutionCandidates,
  resolveStoreNumberingScope,
  storeOwnershipCondition,
  type StoreResolutionCandidates,
} from '../utils/resolution-selection.util';
import type {
  Establishment,
  EstablishmentDocument,
  EstablishmentsResponse,
  FiscalDocumentAxis,
  FiscalDocumentNextStep,
  FiscalDocumentStatus,
  NumberedAxis,
  StoreEstablishmentResponse,
} from './fiscal-establishments.interface';

const AXES: readonly FiscalDocumentAxis[] = [
  'invoicing',
  'support_document',
  'payroll',
];

/** La nómina numera sola: no necesita numeración autorizada por la DIAN. */
const NUMBERED: ReadonlyArray<{
  axis: NumberedAxis;
  document_type: 'sales_invoice' | 'support_document';
  /** Documento por el que preguntan las compuertas de emisión. */
  emission: 'invoice' | 'support_document';
}> = [
  {
    axis: 'invoicing',
    document_type: 'sales_invoice',
    emission: 'invoice',
  },
  {
    axis: 'support_document',
    document_type: 'support_document',
    emission: 'support_document',
  },
];

const UNKNOWN_BLOCK =
  'No pudimos comprobar si esta tienda puede emitir. Vuelve a cargar en un momento.';

/** Numeración que la DIAN presta para pruebas: nunca sirve para facturar. */
const isTestNumbering = (row: any): boolean =>
  row.is_test_numbering === true ||
  isHabilitacionResolution(row.prefix ?? null) ||
  isHabilitationNumbering(row);

/** Tiendas que se consultan a la vez: acota conexiones con muchas tiendas. */
const STORE_CHUNK = 5;

interface AxisConfig {
  id: number;
  configuration_type: string;
  environment: string;
  enablement_status: string;
  certificate_s3_key: string | null;
  certificate_expiry: Date | null;
}

interface StoreRow {
  id: number;
  name: string;
  addresses: Parameters<typeof pickEstablishmentAddress>[0];
}

/**
 * QUI-1451 (Entrega 3) · Los tres documentos de la organización y el estado de
 * cada tienda como establecimiento. Solo lee: usa las MISMAS candidatas que el
 * generador de consecutivos y las MISMAS compuertas que la emisión
 * (`InvoiceEmissionGateService`), así que «puede emitir» coincide con lo que
 * pasará al facturar. Nunca devuelve la clave técnica ni datos del certificado.
 */
@Injectable()
export class FiscalEstablishmentsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly emissionGate: InvoiceEmissionGateService,
    private readonly technicalKeyVault: TechnicalKeyVaultService,
  ) {}

  /** Panel de la organización. Con un NIT por tienda no hay nada que mostrar. */
  async getForOrganization(): Promise<EstablishmentsResponse> {
    const organization_id = this.requireOrganizationId();
    const fiscal_scope =
      await this.fiscalScope.requireFiscalScope(organization_id);
    if (fiscal_scope !== 'ORGANIZATION') {
      return { fiscal_scope, documents: [], establishments: [] };
    }
    const [documents, accounting_entity_id, stores] = await Promise.all([
      this.readDocuments(organization_id),
      this.organizationEntityId(organization_id),
      this.readStores({ organization_id, is_active: true }),
    ]);
    const establishments: Establishment[] = [];
    for (let i = 0; i < stores.length; i += STORE_CHUNK) {
      establishments.push(
        ...(await Promise.all(
          stores
            .slice(i, i + STORE_CHUNK)
            .map((store) =>
              this.buildEstablishment(
                store,
                organization_id,
                accounting_entity_id,
                documents,
              ),
            ),
        )),
      );
    }
    return { fiscal_scope, documents, establishments };
  }

  /** La tienda del contexto, en solo lectura. */
  async getForStore(): Promise<StoreEstablishmentResponse> {
    const organization_id = this.requireOrganizationId();
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const fiscal_scope =
      await this.fiscalScope.requireFiscalScope(organization_id);
    if (fiscal_scope !== 'ORGANIZATION') {
      return {
        managed_by_organization: false,
        documents: [],
        establishment: null,
      };
    }
    const [documents, accounting_entity_id, stores] = await Promise.all([
      this.readDocuments(organization_id),
      this.organizationEntityId(organization_id),
      this.readStores({ organization_id, id: store_id }),
    ]);
    return {
      managed_by_organization: true,
      documents,
      establishment: stores[0]
        ? await this.buildEstablishment(
            stores[0],
            organization_id,
            accounting_entity_id,
            documents,
          )
        : null,
    };
  }

  private requireOrganizationId(): number {
    const organization_id = RequestContextService.getContext()?.organization_id;
    if (!organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }
    return organization_id;
  }

  /** Solo lee: `null` si la organización aún no tiene entidad fiscal. */
  private organizationEntityId(
    organization_id: number,
  ): Promise<number | null> {
    return this.fiscalScope.findFiscalAccountingEntityId({
      organization_id,
      store_id: null,
    });
  }

  private readStores(where: {
    organization_id: number;
    id?: number;
    is_active?: boolean;
  }): Promise<StoreRow[]> {
    return this.prisma.withoutScope().stores.findMany({
      where,
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        addresses: {
          where: ESTABLISHMENT_ADDRESS_WHERE,
          select: ESTABLISHMENT_ADDRESS_SELECT,
        },
      },
    });
  }

  private async readDocuments(
    organization_id: number,
  ): Promise<FiscalDocumentStatus[]> {
    const configs: AxisConfig[] = await this.prisma
      .withoutScope()
      .dian_configurations.findMany({
        where: { organization_id, store_id: null },
        // Mismo desempate que el resto de Facturación: la predeterminada.
        orderBy: [{ is_default: 'desc' }, { created_at: 'asc' }],
        select: {
          id: true,
          configuration_type: true,
          environment: true,
          enablement_status: true,
          certificate_s3_key: true,
          certificate_expiry: true,
        },
      });
    return AXES.map((axis) =>
      describeAxis(
        axis,
        configs.find((config) => config.configuration_type === axis) ?? null,
        new Date(),
      ),
    );
  }

  private async buildEstablishment(
    store: StoreRow,
    organization_id: number,
    accounting_entity_id: number | null,
    documents: FiscalDocumentStatus[],
  ): Promise<Establishment> {
    const client = this.prisma.withoutScope();
    const now = new Date();
    const scope =
      accounting_entity_id == null
        ? null
        : await resolveStoreNumberingScope(client, {
            accounting_entity_id,
            store_id: store.id,
          });
    const rows: EstablishmentDocument[] = [];
    for (const { axis, document_type, emission } of NUMBERED) {
      const enabled =
        documents.find((document) => document.axis === axis)?.status ===
        'enabled';
      const blocked_reason = enabled
        ? await this.blockedReason(emission, organization_id, store.id)
        : null;
      const { candidates, unassigned }: StoreResolutionCandidates =
        scope && accounting_entity_id != null
          ? await listStoreResolutionCandidates(client, {
              accounting_entity_id,
              document_type,
              now,
              scope,
            })
          : { candidates: [], unassigned: null };
      const active = candidates.map((candidate) => candidate.row);
      // Como el generador: salta la agotada y la de clave técnica inservible.
      const has_key = (candidate: any) =>
        document_type !== 'sales_invoice' ||
        isWellFormedTechnicalKey(this.technicalKeyVault.reveal(candidate));
      const pending = active.filter(
        (candidate) => !isResolutionExhausted(candidate, document_type),
      );
      const current = pending.find(has_key) ?? pending[0] ?? active[0] ?? null;
      // Una de pruebas sin tienda no se ofrece para asignar.
      const assignable =
        !current && unassigned && !isTestNumbering(unassigned)
          ? unassigned
          : null;
      // Sin vigente ni una por asignar: la vencida explica mejor qué pasó que
      // «no tiene».
      const row =
        current ??
        (accounting_entity_id == null || assignable
          ? null
          : await client.invoice_resolutions.findFirst({
              where: {
                ...storeOwnershipCondition(store.id),
                accounting_entity_id,
                document_type,
                archived_at: null,
                is_active: true,
                valid_to: { lt: now },
              },
              orderBy: { valid_to: 'desc' },
            }));
      const state = this.numberingState({
        row,
        assignable,
        is_current: current !== null,
        exhausted: pending.length === 0,
        has_key,
      });
      rows.push({
        axis,
        document_type,
        state,
        can_issue: enabled && state === 'ready' && blocked_reason === null,
        blocked_reason,
        fix_resolution_id:
          state === 'unassigned'
            ? assignable.id
            : state === 'invalid_key'
              ? row.id
              : null,
        numbering: row
          ? {
              prefix: row.prefix ?? null,
              resolution_number: row.resolution_number ?? null,
              range_from: Number(row.range_from),
              range_to: Number(row.range_to),
              next_number:
                Math.max(Number(row.current_number), Number(row.range_from) - 1) +
                1,
              valid_to: new Date(row.valid_to).toISOString(),
              shared_with:
                row.store_id == null
                  ? await this.sharedWith(client, row.id, store.id)
                  : [],
            }
          : null,
      });
    }
    const address = pickEstablishmentAddress(store.addresses);
    return {
      store_id: store.id,
      store_name: store.name,
      address: formatEstablishmentAddress(address),
      unrecognized_city: findUnrecognizedCity(store.addresses),
      documents: rows,
    };
  }

  private numberingState(params: {
    row: any | null;
    assignable: any | null;
    is_current: boolean;
    exhausted: boolean;
    has_key: (row: any) => boolean;
  }): EstablishmentDocument['state'] {
    const { row } = params;
    if (params.assignable) return 'unassigned';
    if (!row) return 'missing';
    if (!params.is_current) return 'expired';
    if (isTestNumbering(row)) return 'test';
    if (params.exhausted) return 'exhausted';
    return params.has_key(row) ? 'ready' : 'invalid_key';
  }

  /** El motivo de la compuerta real de emisión, o `null` si deja pasar. */
  private async blockedReason(
    emission: 'invoice' | 'support_document',
    organization_id: number,
    store_id: number,
  ): Promise<string | null> {
    const result = await this.emissionGate.evaluate('invoicing', emission, {
      organization_id,
      store_id,
    });
    if (result.ready) return null;
    // Sin código es una falla interna: no se muestra su texto.
    return result.code && result.reason ? result.reason : UNKNOWN_BLOCK;
  }

  /** Otras tiendas con la misma numeración (compartidas desde antes). */
  private async sharedWith(
    client: ReturnType<StorePrismaService['withoutScope']>,
    resolution_id: number,
    store_id: number,
  ): Promise<string[]> {
    const rows = await client.invoice_resolution_establishments.findMany({
      where: { invoice_resolution_id: resolution_id, store_id: { not: store_id } },
      select: { store: { select: { name: true } } },
      orderBy: { store_id: 'asc' },
    });
    return rows.map((row) => row.store.name);
  }
}

/**
 * Estado de un documento y el paso que sigue. `enabled` es la MISMA condición
 * que exige la emisión: habilitado y en producción.
 */
export function describeAxis(
  axis: FiscalDocumentAxis,
  config: AxisConfig | null,
  now: Date,
): FiscalDocumentStatus {
  if (!config) {
    return {
      axis,
      config_id: null,
      status: 'not_configured',
      next_step: 'start',
    };
  }
  const { enablement_status } = config;
  const live =
    config.environment === 'production' && enablement_status === 'enabled';
  const passed = ['enabled', 'test_set_passed'].includes(enablement_status);
  const status = live
    ? 'enabled'
    : passed || enablement_status === 'testing'
      ? 'testing'
      : ['suspended', 'expired'].includes(enablement_status)
        ? 'attention'
        : 'not_configured';

  let next_step: FiscalDocumentNextStep | null;
  if (!config.certificate_s3_key) next_step = 'upload_certificate';
  else if (config.certificate_expiry && config.certificate_expiry <= now) {
    next_step = 'renew_certificate';
  } else if (live) next_step = null;
  else if (passed) next_step = 'go_live';
  else if (enablement_status === 'testing') next_step = 'finish_tests';
  else if (status === 'attention') next_step = 'review';
  else next_step = 'run_tests';

  return {
    axis,
    config_id: config.id,
    // Con el certificado vencido la emisión se detiene: no se anuncia «listo».
    status:
      live && next_step === 'renew_certificate' ? 'attention' : status,
    next_step,
  };
}
