import { Injectable } from '@nestjs/common';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  ESTABLISHMENT_ADDRESS_SELECT,
  formatEstablishmentAddress,
  pickEstablishmentAddress,
} from '../utils/establishment-address.util';
import {
  findStoreActiveResolution,
  isResolutionExhausted,
  resolveStoreNumberingScope,
  storeOwnershipCondition,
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
}> = [
  { axis: 'invoicing', document_type: 'sales_invoice' },
  { axis: 'support_document', document_type: 'support_document' },
];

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
 * cada tienda como establecimiento. Solo lee: usa la MISMA selección de
 * numeración que el generador, así que «puede emitir» coincide con lo que pasará
 * al facturar. Nunca devuelve la clave técnica ni datos del certificado.
 */
@Injectable()
export class FiscalEstablishmentsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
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
              this.buildEstablishment(store, accounting_entity_id, documents),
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
          where: { user_id: null },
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
    for (const { axis, document_type } of NUMBERED) {
      const enabled =
        documents.find((document) => document.axis === axis)?.status ===
        'enabled';
      const pick =
        scope && accounting_entity_id != null
          ? await findStoreActiveResolution(client, {
              accounting_entity_id,
              document_type,
              now,
              scope,
            })
          : null;
      // Sin vigente: la vencida explica mejor qué pasó que «no tiene».
      const row =
        pick?.row ??
        (accounting_entity_id == null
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
      const state = !row
        ? pick?.ambiguous
          ? 'unassigned'
          : 'missing'
        : !pick?.row
          ? 'expired'
          : row.is_test_numbering
            ? 'test'
            : isResolutionExhausted(row, document_type)
              ? 'exhausted'
              : 'ready';
      rows.push({
        axis,
        document_type,
        state,
        can_issue: enabled && state === 'ready',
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
      documents: rows,
    };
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
