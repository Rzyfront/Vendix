import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { dianAmount } from '../../../store/invoicing/utils/dian-money.util';
import { dianSellerId } from '../../../../common/utils/nit.util';
import { createHash } from 'crypto';

import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PlatformOrgService } from '../../../../common/services/platform-org.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { PLATFORM_TIMEZONE } from '../../../../common/constants/platform-fiscal.constants';
import { resolveInvoiceControl } from '../../../../common/helpers/invoice-control.helper';
import {
  fiscalIssueDate,
  fiscalIssueTime,
} from '../../../../common/utils/store-timezone.util';
import { DianDirectProvider } from '../../../store/invoicing/providers/dian-direct/dian-direct.provider';
import {
  ProviderInvoiceData,
  ProviderResponse,
} from '../../../store/invoicing/providers/invoice-provider.interface';
import {
  PatchVendorSupportFiscalConfigDto,
  VendorSupportFiscalEnvironment,
  VendorSupportFiscalQueryDto,
} from './dto/vendor-support-fiscal.dto';

import {
  VendorSupportItem,
  assertVendorPostalCode,
  hasCompleteVendorData,
  invalidDocument,
  isResidentVendor,
  vendorSupportLines,
} from './vendor-support-document.rules';
import { ADJUSTMENT_SOURCE_TYPE } from './vendor-support-adjustment.records';
import {
  VENDOR_SUPPORT_UNCERTAIN_CODE,
  isInconclusiveDianResponse,
  transmissionEnvironment,
  vendorSupportTransmissionOutcome,
} from './vendor-support-transmission-state';

const SETTINGS_KEY = 'vendor_support_fiscal';
const DECIMAL_ZERO = new Prisma.Decimal(0);

/**
 * QUI-INC — las tarifas de IVA vigentes en Colombia (E.T. arts. 468, 468-1,
 * 468-3 y 477 ss.). Es un catálogo CERRADO de tres valores; el 0 % no se lista
 * porque `buildTaxRows` ya sale antes cuando no hay cuota que discriminar.
 * Se recorre de mayor a menor para que la resolución sea determinista.
 */
const LEGAL_VAT_RATES: readonly Prisma.Decimal[] = [
  new Prisma.Decimal('19'),
  new Prisma.Decimal('5'),
];

/**
 * Holgura de la verificación tarifa×base contra la cuota capturada, en unidades
 * monetarias. Ver `resolveVatRateFromCapturedPair`.
 */
const VAT_RATE_TOLERANCE = new Prisma.Decimal('1');

export interface VendorSupportFiscalSettings {
  is_enabled: boolean;
  auto_transmit: boolean;
  environment: VendorSupportFiscalEnvironment;
  dian_configuration_id: number | null;
  invoice_resolution_id: number | null;
  updated_by_user_id?: number | null;
  updated_at?: string | null;
}

/** Lo que hay que saber para enviar, ya reservado en la base. */
interface ClaimedTransmission {
  transmission: Prisma.fiscal_transmissionsGetPayload<object>;
  provider_data: ProviderInvoiceData;
  /** El envío anterior no tuvo respuesta clara: primero se consulta. */
  was_uncertain: boolean;
}

type ClaimResult =
  | ClaimedTransmission
  | { skipped: true; reason: string }
  | {
      skipped: false;
      transmission: ClaimedTransmission['transmission'];
      already_accepted: true;
    };

interface VendorDocForFiscal {
  id: number;
  organization_id: number;
  vendor_nit: string;
  vendor_name: string;
  invoice_number: string;
  issue_date: Date;
  subtotal: Prisma.Decimal | null;
  tax_amount: Prisma.Decimal | null;
  total: Prisma.Decimal;
  currency: string;
  description: string | null;
  status: string;
  created_at?: Date | null;
  vendor_document_type?: string | null;
  vendor_nit_dv?: string | null;
  vendor_person_type?: string | null;
  vendor_country_code?: string | null;
  vendor_department_code?: string | null;
  vendor_department_name?: string | null;
  vendor_city_code?: string | null;
  vendor_city_name?: string | null;
  vendor_address?: string | null;
  vendor_postal_code?: string | null;
  vendor_email?: string | null;
  items?: unknown;
  tax_rate?: Prisma.Decimal | null;
  payment_form?: string | null;
  payment_means_code?: string | null;
  due_date?: Date | null;
}

/**
 * VendorSupportFiscalService — fiscal adapter that transmits approved
 * vendor support documents (documento soporte) to DIAN under the platform
 * organization context.
 *
 * Mirrors the SubscriptionFiscalService pattern:
 *  - settings persisted in `platform_settings['vendor_support_fiscal']`
 *  - DIAN config row is `dian_configurations` with configuration_type='support_document'
 *  - on first enable, clones the existing sales_invoice config to inherit cert + software
 *  - transmissions tracked in `fiscal_transmissions` with source_type='vendor_support_document'
 *  - business state of vendor_support_document is NEVER mixed with DIAN state
 *  - calls run inside RequestContextService.run({ org_id: platform, store_id: undefined })
 */
@Injectable()
export class VendorSupportFiscalService {
  private readonly logger = new Logger(VendorSupportFiscalService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly platformOrgService: PlatformOrgService,
    private readonly dianProvider: DianDirectProvider,
  ) {}

  // ─────────────────────────────────────────────────────────
  // Configuration
  // ─────────────────────────────────────────────────────────

  async getConfig() {
    const settings = await this.getSettings();
    const platform = await this.platformOrgService.getPlatformContext();

    const config = settings.dian_configuration_id
      ? await this.prisma.withoutScope().dian_configurations.findUnique({
          where: { id: settings.dian_configuration_id },
        })
      : null;

    const resolution = settings.invoice_resolution_id
      ? await this.prisma.withoutScope().invoice_resolutions.findUnique({
          where: { id: settings.invoice_resolution_id },
        })
      : null;

    const [accepted, accepted_test, errors, pending] = await Promise.all([
      this.countTransmissions(['accepted']),
      this.countTransmissions(['accepted'], 'test'),
      this.countTransmissions(['error', 'rejected']),
      this.countTransmissions(['queued', 'retrying', 'submitted', 'signing', 'signed']),
    ]);

    // Antes de activarlo aún no hay fila propia: se usarán las credenciales de
    // facturación, así que son las que dicen si falta algo.
    const credentials =
      config ??
      (platform
        ? await this.prisma.withoutScope().dian_configurations.findFirst({
            where: {
              organization_id: platform.organization_id,
              store_id: null,
              configuration_type: 'invoicing',
            },
            orderBy: [{ is_default: 'desc' }, { created_at: 'desc' }],
          })
        : null);

    return {
      settings,
      credentials_ready: Boolean(
        credentials?.certificate_s3_key &&
          credentials.software_id &&
          credentials.software_pin_encrypted,
      ),
      platform_organization_id: platform?.organization_id ?? null,
      accounting_entity_id: platform?.accounting_entity_id ?? null,
      dian_config: config ? this.maskConfig(config) : null,
      resolution,
      // Una prueba en Sandbox no es un documento aceptado.
      stats: { accepted: accepted - accepted_test, errors, pending },
    };
  }

  async patchConfig(
    dto: PatchVendorSupportFiscalConfigDto,
    userId: number | null,
  ) {
    const platform = await this.platformOrgService.requirePlatformContext();
    const previous = await this.getSettings();

    let configId = previous.dian_configuration_id;

    // First-time enable: clone the sales_invoice config (cert + software)
    // into a sibling support_document row so the platform reuses the
    // existing fiscal credentials for vendor docs.
    if (dto.is_enabled && !configId) {
      configId = await this.cloneOrFindSupportDocumentConfig(platform);
    }

    if (dto.invoice_resolution_id) {
      await this.assertResolution(
        dto.invoice_resolution_id,
        platform.accounting_entity_id,
      );
    }

    // Keep environment + enablement status in sync with the toggle.
    if (configId) {
      const test_set = await this.readTestSetState(configId);
      await this.prisma.withoutScope().dian_configurations.update({
        where: { id: configId },
        data: {
          environment: dto.environment,
          enablement_status:
            dto.is_enabled && dto.environment === 'production'
              ? 'enabled'
              : test_set.passed
                ? 'test_set_passed'
                : dto.is_enabled ||
                    (dto.environment === 'test' && test_set.awaiting)
                  ? 'testing'
                  : 'not_started',
          updated_at: new Date(),
        },
      });
    }

    const nextSettings: VendorSupportFiscalSettings = {
      ...previous,
      is_enabled: dto.is_enabled,
      auto_transmit: dto.auto_transmit,
      environment: dto.environment,
      dian_configuration_id: configId,
      invoice_resolution_id:
        dto.invoice_resolution_id ?? previous.invoice_resolution_id,
      updated_by_user_id: userId,
      updated_at: new Date().toISOString(),
    };

    await this.saveSettings(nextSettings);
    return this.getConfig();
  }

  // ─────────────────────────────────────────────────────────
  // Transmission
  // ─────────────────────────────────────────────────────────

  async transmit(
    vendorSupportDocId: number,
    opts: { manual?: boolean; source?: string } = {},
  ) {
    const settings = await this.getSettings();
    if (!settings.is_enabled) {
      return {
        skipped: true,
        reason: 'vendor_support_fiscal_disabled',
      };
    }
    if (!settings.auto_transmit && !opts.manual) {
      return {
        skipped: true,
        reason: 'vendor_support_fiscal_auto_transmit_disabled',
      };
    }

    const platform = await this.platformOrgService.requirePlatformContext();
    const config = await this.getActiveConfig(settings);
    // sts:InvoiceControl (DSAB04–DSAB12, 1..1) de la resolución DS de la
    // plataforma. Se resuelve ANTES de reservar: sin ella no se gasta número.
    const control = await this.resolveSupportDocumentControl(settings);

    const claim = await this.claimTransmission(
      vendorSupportDocId,
      settings,
      config,
      platform,
      Boolean(opts.manual),
      control,
    );
    if ('skipped' in claim) return claim;
    const { transmission, provider_data, was_uncertain } = claim;

    await this.deliver(transmission, was_uncertain, () =>
      this.dianProvider.sendSupportDocument({ ...provider_data, control }),
    );

    return this.prisma.withoutScope().fiscal_transmissions.findUnique({
      where: { id: transmission.id },
    });
  }

  /**
   * Envía algo ya reservado y guarda el resultado. Si el envío anterior no tuvo
   * respuesta clara, primero consulta: lo que la DIAN ya aceptó no se repite.
   * Lo usan el documento soporte y su nota de ajuste.
   */
  async deliver(
    transmission: ClaimedTransmission['transmission'],
    was_uncertain: boolean,
    send: () => Promise<ProviderResponse>,
  ): Promise<void> {
    await RequestContextService.run(
      {
        organization_id: transmission.organization_id,
        store_id: undefined,
        user_id: RequestContextService.getUserId(),
        is_super_admin: true,
        is_owner: false,
        roles: ['super_admin'],
        permissions: [],
        app_type: 'VENDIX_ADMIN',
      },
      async () => {
        let response: ProviderResponse;
        try {
          response =
            was_uncertain &&
            transmission.cuds &&
            (await this.isAcceptedByDian(transmission.cuds))
              ? ({
                  success: true,
                  tracking_id: transmission.tracking_id ?? transmission.cuds,
                  cuds: transmission.cuds,
                  qr_code: transmission.qr_code ?? undefined,
                  xml_document: transmission.xml_document ?? undefined,
                  message: 'Aceptado por la DIAN',
                  provider_data: transmission.provider_response ?? {},
                } as ProviderResponse)
              : await send();
        } catch (error) {
          // El proveedor solo lanza antes de enviar (XML, firma, certificado).
          await this.markError(transmission.id, error, was_uncertain);
          this.logger.warn(
            `Vendor support fiscal transmit failed ${transmission.source_type}=${transmission.source_id} transmission=${transmission.id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          return;
        }
        await this.settleSafely(transmission, response);
      },
    );
  }

  /**
   * La DIAN ya contestó: si guardar el resultado falla, el envío NUNCA puede
   * quedar como «no se envió» (eso dejaría anular un documento vigente). Queda
   * por confirmar; si tampoco se puede guardar, sigue «enviado» y pasa a por
   * confirmar solo.
   */
  private async settleSafely(
    transmission: ClaimedTransmission['transmission'],
    response: ProviderResponse,
  ): Promise<void> {
    try {
      await this.settle(transmission, response);
    } catch (error) {
      this.logger.error(
        `Vendor support transmission=${transmission.id}: DIAN answered but the result was not saved: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      await this.markUncertain(transmission, response).catch(() => undefined);
    }
  }

  /** Cierra el envío según lo que la DIAN haya dicho con certeza. */
  private async settle(
    transmission: ClaimedTransmission['transmission'],
    response: ProviderResponse,
  ): Promise<void> {
    if (response.success) {
      await this.markAccepted(transmission.id, response);
      return;
    }
    if (!isInconclusiveDianResponse(response.provider_data)) {
      await this.markRejected(transmission.id, response);
      return;
    }
    // Sin respuesta, o «ya procesado» (regla 90): la DIAN puede tenerlo.
    const cuds = response.cuds ?? response.tracking_id;
    if (cuds && (await this.isAcceptedByDian(cuds))) {
      await this.markAccepted(transmission.id, response);
      return;
    }
    await this.markUncertain(transmission, response);
  }

  private async isAcceptedByDian(cuds: string): Promise<boolean> {
    try {
      const status = await this.dianProvider.checkStatus(cuds, {
        configuration_type: 'support_document',
      });
      return status.status === 'accepted';
    } catch (error) {
      this.logger.warn(
        `DIAN status query failed for support document: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  async retryTransmission(transmissionId: number) {
    const transmission = await this.prisma
      .withoutScope()
      .fiscal_transmissions.findUnique({
        where: { id: transmissionId },
      });
    if (
      !transmission ||
      transmission.source_type !== 'vendor_support_document' ||
      transmission.organization_id !==
        (await this.platformOrgService.requirePlatformContext())
          .organization_id
    ) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'No se encontró el envío del documento soporte.',
      );
    }
    if (transmission.transmission_status === 'accepted') {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'La DIAN ya aceptó este documento soporte.',
      );
    }
    return this.transmit(transmission.source_id, {
      manual: true,
      source: 'retry',
    });
  }

  async listTransmissions(query: VendorSupportFiscalQueryDto) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(Math.max(1, query.limit ?? 20), 100);
    const where: Prisma.fiscal_transmissionsWhereInput = {
      source_type: 'vendor_support_document',
    };
    if (query.status) {
      where.transmission_status = query.status as any;
    }
    if (query.environment) {
      where.dian_configuration = { environment: query.environment };
    }
    if (query.search?.trim()) {
      const search = query.search.trim();
      where.OR = [
        { document_number: { contains: search, mode: 'insensitive' } },
        { cuds: { contains: search, mode: 'insensitive' } },
        { error_message: { contains: search, mode: 'insensitive' } },
        ...(await this.documentIdsMatching(search)),
      ];
    }

    const [rows, total] = await Promise.all([
      this.prisma.withoutScope().fiscal_transmissions.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          dian_configuration: {
            select: {
              id: true,
              name: true,
              environment: true,
              enablement_status: true,
            },
          },
        },
      }),
      this.prisma.withoutScope().fiscal_transmissions.count({ where }),
    ]);

    const docIds = rows.map((row) => row.source_id);
    const docs = docIds.length
      ? await this.prisma.withoutScope().vendor_support_documents.findMany({
          where: { id: { in: docIds } },
          select: {
            id: true,
            invoice_number: true,
            status: true,
            total: true,
            currency: true,
            vendor_nit: true,
            vendor_name: true,
            issue_date: true,
            created_at: true,
          },
        })
      : [];
    const docById = new Map(docs.map((d) => [d.id, d]));

    return {
      data: rows.map((row) => ({
        ...row,
        fiscal_outcome: vendorSupportTransmissionOutcome(row),
        vendor_support_document: docById.get(row.source_id) ?? null,
      })),
      total,
      page,
      limit,
    };
  }

  // ─────────────────────────────────────────────────────────
  // Internal helpers
  // ─────────────────────────────────────────────────────────

  /** Permite buscar las transmisiones por el proveedor o su referencia. */
  private async documentIdsMatching(
    search: string,
  ): Promise<Prisma.fiscal_transmissionsWhereInput[]> {
    const docs = await this.prisma
      .withoutScope()
      .vendor_support_documents.findMany({
        where: {
          OR: [
            { vendor_name: { contains: search, mode: 'insensitive' } },
            { vendor_nit: { contains: search, mode: 'insensitive' } },
            { invoice_number: { contains: search, mode: 'insensitive' } },
          ],
        },
        select: { id: true },
        take: 200,
      });
    return docs.length ? [{ source_id: { in: docs.map((d) => d.id) } }] : [];
  }

  async getSettings(): Promise<VendorSupportFiscalSettings> {
    const row = await this.prisma.withoutScope().platform_settings.findUnique({
      where: { key: SETTINGS_KEY },
    });
    const value = (row?.value ?? {}) as Partial<VendorSupportFiscalSettings>;
    return {
      is_enabled: value.is_enabled ?? false,
      auto_transmit: value.auto_transmit ?? false,
      environment: value.environment ?? 'test',
      dian_configuration_id: value.dian_configuration_id ?? null,
      invoice_resolution_id: value.invoice_resolution_id ?? null,
      updated_by_user_id: value.updated_by_user_id ?? null,
      updated_at: value.updated_at ?? null,
    };
  }

  private async saveSettings(
    settings: VendorSupportFiscalSettings,
  ): Promise<void> {
    await this.prisma.withoutScope().platform_settings.upsert({
      where: { key: SETTINGS_KEY },
      create: {
        key: SETTINGS_KEY,
        value: settings as unknown as Prisma.InputJsonValue,
        default_trial_days: 14,
        description:
          'Platform DIAN electronic vendor-support-document settings (documento soporte)',
      },
      update: {
        value: settings as unknown as Prisma.InputJsonValue,
        updated_at: new Date(),
      },
    });
  }

  /**
   * Clones the platform's sales_invoice DIAN configuration into a sibling
   * support_document configuration. Returns the id of the existing or
   * newly cloned support_document config.
   */
  private async cloneOrFindSupportDocumentConfig(platform: {
    organization_id: number;
    accounting_entity_id: number;
  }): Promise<number> {
    const client = this.prisma.withoutScope();

    // Las dos búsquedas se miden por el eje del índice parcial que las restringe
    // —`dian_configurations_org_scope_uq` sobre
    // `(organization_id, nit, configuration_type) WHERE store_id IS NULL`— y no
    // por la entidad contable. Filtrar por entidad dejaba invisible una fila que
    // la restricción sí veía: el clon concluía "no existe", intentaba crear, y
    // Postgres respondía P2002 que sale al cliente como un 500 opaco.
    const salesInvoiceConfig = await client.dian_configurations.findFirst({
      where: {
        organization_id: platform.organization_id,
        store_id: null,
        configuration_type: 'invoicing',
      },
      orderBy: [{ is_default: 'desc' }, { created_at: 'desc' }],
    });
    if (!salesInvoiceConfig) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_CONFIG_INCOMPLETE,
        'Platform sales_invoice DIAN configuration must exist before enabling vendor support documents',
      );
    }

    const existing = await client.dian_configurations.findFirst({
      where: {
        organization_id: platform.organization_id,
        store_id: null,
        nit: salesInvoiceConfig.nit,
        configuration_type: 'support_document',
      },
      orderBy: [{ is_default: 'desc' }, { created_at: 'desc' }],
    });
    if (existing) {
      if (existing.accounting_entity_id !== platform.accounting_entity_id) {
        await client.dian_configurations.update({
          where: { id: existing.id },
          data: {
            accounting_entity: {
              connect: { id: platform.accounting_entity_id },
            },
            updated_at: new Date(),
          },
        });
        this.logger.warn(
          `La configuración de documento soporte ${existing.id} colgaba de la entidad contable ${existing.accounting_entity_id} y era invisible para el cliente scopeado. Se realinea a ${platform.accounting_entity_id}.`,
        );
      }
      return existing.id;
    }

    const cloned = await client.dian_configurations.create({
      data: {
        organization_id: salesInvoiceConfig.organization_id,
        store_id: null,
        // La entidad se toma de la identidad derivada, NO de la fila origen: si
        // la de facturación quedó colgada de otra entidad, clonarla propagaría el
        // desajuste a la fila nueva.
        accounting_entity_id: platform.accounting_entity_id,
        name: `${salesInvoiceConfig.name} (Documento Soporte)`,
        nit: salesInvoiceConfig.nit,
        nit_dv: salesInvoiceConfig.nit_dv,
        nit_type: salesInvoiceConfig.nit_type,
        is_default: true,
        configuration_type: 'support_document',
        operation_mode: salesInvoiceConfig.operation_mode,
        software_id: salesInvoiceConfig.software_id,
        software_pin_encrypted: salesInvoiceConfig.software_pin_encrypted,
        certificate_s3_key: salesInvoiceConfig.certificate_s3_key,
        certificate_password_encrypted:
          salesInvoiceConfig.certificate_password_encrypted,
        certificate_expiry: salesInvoiceConfig.certificate_expiry,
        certificate_fingerprint: salesInvoiceConfig.certificate_fingerprint,
        certificate_subject: salesInvoiceConfig.certificate_subject,
        certificate_issuer: salesInvoiceConfig.certificate_issuer,
        certificate_serial_number: salesInvoiceConfig.certificate_serial_number,
        certificate_nit: salesInvoiceConfig.certificate_nit,
        certificate_source: salesInvoiceConfig.certificate_source,
        certificate_uploaded_at: salesInvoiceConfig.certificate_uploaded_at,
        environment: salesInvoiceConfig.environment,
        enablement_status: 'testing',
        // El set de facturas no sirve aquí: el del documento soporte se escribe
        // en su propia pantalla.
        test_set_id: null,
      },
    });
    return cloned.id;
  }

  /**
   * Deja lista la configuración para el set de pruebas SIN activar la emisión.
   * Con la emisión real encendida se niega: pasarla a pruebas la apagaría.
   */
  async prepareTestSet(test_set_id: string): Promise<{ id: number }> {
    const platform = await this.platformOrgService.requirePlatformContext();
    const settings = await this.getSettings();
    if (settings.is_enabled && settings.environment === 'production') {
      throw new VendixHttpException(
        ErrorCodes.DIAN_TEST_SET_006,
        'El documento soporte ya emite en producción. El set de pruebas solo se envía antes de activarlo.',
      );
    }
    const id =
      settings.dian_configuration_id ??
      (await this.cloneOrFindSupportDocumentConfig(platform));
    await this.prisma.withoutScope().dian_configurations.update({
      where: { id },
      data: { test_set_id, environment: 'test', updated_at: new Date() },
    });
    if (settings.dian_configuration_id !== id) {
      await this.saveSettings({ ...settings, dian_configuration_id: id });
    }
    return { id };
  }

  /**
   * La aprobación de la DIAN no se pierde al apagar o cambiar de ambiente. Y con
   * un envío en validación sigue «en pruebas»: solo así se consulta solo.
   */
  private async readTestSetState(
    id: number,
  ): Promise<{ passed: boolean; awaiting: boolean }> {
    const config = await this.prisma
      .withoutScope()
      .dian_configurations.findUnique({
        where: { id },
        select: {
          enablement_status: true,
          enablement_evidence: true,
          last_test_result: true,
        },
      });
    const evidence = config?.enablement_evidence as {
      dian_response?: { success?: boolean };
    } | null;
    const last = config?.last_test_result as {
      pending?: boolean;
      abandoned?: boolean;
    } | null;
    return {
      passed:
        config?.enablement_status === 'test_set_passed' ||
        evidence?.dian_response?.success === true,
      awaiting: last?.pending === true && last.abandoned !== true,
    };
  }

  async getActiveConfig(settings: VendorSupportFiscalSettings) {
    if (!settings.dian_configuration_id) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_CONFIG_INCOMPLETE,
        'Falta la configuración DIAN del documento soporte. Guárdala en «Configuración de Emisión».',
      );
    }
    const config = await this.prisma
      .withoutScope()
      .dian_configurations.findUnique({
        where: { id: settings.dian_configuration_id },
      });
    if (!config) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'No se encontró la configuración DIAN del documento soporte.',
      );
    }
    return config;
  }

  private async assertResolution(
    resolutionId: number,
    accountingEntityId: number,
  ): Promise<void> {
    const resolution = await this.prisma
      .withoutScope()
      .invoice_resolutions.findFirst({
        where: {
          id: resolutionId,
          accounting_entity_id: accountingEntityId,
          document_type: 'support_document',
          is_active: true,
        },
      });
    if (!resolution) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_RESOLUTION_MISSING,
        'The DIAN resolution must be active, support_document, and belong to the platform accounting entity',
      );
    }
  }

  private async countTransmissions(
    statuses: string[],
    environment?: 'test',
  ): Promise<number> {
    return this.prisma.withoutScope().fiscal_transmissions.count({
      where: {
        source_type: 'vendor_support_document',
        transmission_status: { in: statuses as any },
        ...(environment && {
          provider_response: { path: ['environment'], equals: environment },
        }),
      },
    });
  }

  private maskConfig(config: any) {
    return {
      ...config,
      software_pin_encrypted: config.software_pin_encrypted ? '****' : null,
      certificate_password_encrypted: config.certificate_password_encrypted
        ? '****'
        : null,
      has_certificate: !!config.certificate_s3_key,
    };
  }

  /**
   * Reserva el envío en UNA transacción con el documento bloqueado: dos clics,
   * o el envío automático y uno manual, no pueden mandar dos veces ni gastar
   * dos números. Un reenvío conserva siempre el número de la transmisión; si
   * los datos no sirven para armar el documento, el rollback devuelve el número.
   */
  private async claimTransmission(
    document_id: number,
    settings: VendorSupportFiscalSettings,
    config: { id: number; environment: string },
    platform: { organization_id: number; accounting_entity_id: number },
    manual: boolean,
    control: ProviderInvoiceData['control'],
  ): Promise<ClaimResult> {
    try {
      return await this.prisma.withoutScope().$transaction(async (
        tx: any,
      ): Promise<ClaimResult> => {
        await tx.$executeRawUnsafe(
          'SELECT id FROM vendor_support_documents WHERE id = $1 FOR UPDATE',
          document_id,
        );
        const doc: VendorDocForFiscal | null =
          await tx.vendor_support_documents.findFirst({
            where: { id: document_id, organization_id: platform.organization_id },
          });
        if (!doc) {
          throw new VendixHttpException(
            ErrorCodes.SYS_NOT_FOUND_001,
            'No se encontró el documento soporte.',
          );
        }
        if (doc.status !== 'approved' && doc.status !== 'paid') {
          if (manual) {
            throw new VendixHttpException(
              ErrorCodes.SYS_CONFLICT_001,
              'Aprueba el documento soporte antes de enviarlo a la DIAN.',
            );
          }
          return { skipped: true, reason: 'vendor_support_not_approved' };
        }

        const existing = await tx.fiscal_transmissions.findFirst({
          where: {
            source_type: 'vendor_support_document',
            source_id: doc.id,
            accounting_entity_id: platform.accounting_entity_id,
            document_type: 'support_document',
          },
          orderBy: { created_at: 'desc' },
        });
        const outcome = vendorSupportTransmissionOutcome(existing);
        if (outcome === 'accepted') {
          return {
            skipped: false,
            transmission: existing,
            already_accepted: true,
          };
        }
        if (outcome === 'accepted_test') {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'Este documento soporte se aceptó como prueba en Sandbox. Anúlalo y crea otro para enviarlo de verdad.',
          );
        }
        // En Sandbox no se puede confirmar uno que quizá está en producción.
        if (
          outcome === 'uncertain' &&
          config.environment !== 'production' &&
          transmissionEnvironment(existing) === 'production'
        ) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'Este documento soporte quedó por confirmar en producción. Cambia el ambiente a producción y vuelve a enviarlo.',
          );
        }
        if (outcome === 'in_progress') {
          throw new VendixHttpException(
            ErrorCodes.FISCAL_SEND_IN_PROGRESS,
            'Este documento soporte ya se está enviando a la DIAN.',
          );
        }
        if (outcome === 'cancelled') {
          throw new VendixHttpException(
            ErrorCodes.FISCAL_IDEMPOTENCY_CONFLICT,
            'El envío de este documento soporte fue anulado.',
          );
        }
        if (!hasCompleteVendorData(doc)) {
          invalidDocument(
            'Completa los datos del proveedor antes de enviar el documento a la DIAN.',
          );
        }
        // Uno por confirmar no se puede corregir: bloquearlo lo dejaría atrapado.
        if (outcome !== 'uncertain') assertVendorPostalCode(doc);

        const document_number: string =
          existing?.document_number ??
          (await this.allocateFiscalNumber(tx, settings, platform))
            .invoice_number;
        this.assertNumberInResolution(document_number, control);
        const provider_data = this.buildProviderData(doc, document_number);
        this.assertDateInResolution(provider_data.issue_date, control);
        const sent = {
          request_hash: this.hash(provider_data),
          transmission_status: 'submitted',
          dian_status: 'pending',
          accounting_status: 'blocked',
          dian_configuration_id: config.id,
          // El ambiente se guarda antes de enviar: el de la configuración puede
          // cambiar después y ya no diría dónde quedó este documento.
          provider_response: {
            ...((existing?.provider_response as object | null) ?? {}),
            environment: config.environment,
          },
          sent_at: new Date(),
        };
        const transmission = existing
          ? await tx.fiscal_transmissions.update({
              where: { id: existing.id },
              data: {
                ...sent,
                retry_count: { increment: 1 },
                last_retry_at: new Date(),
                error_code: null,
                error_message: null,
                rejected_at: null,
                updated_at: new Date(),
              },
            })
          : await tx.fiscal_transmissions.create({
              data: {
                ...sent,
                organization_id: platform.organization_id,
                store_id: null,
                accounting_entity_id: platform.accounting_entity_id,
                document_type: 'support_document',
                source_type: 'vendor_support_document',
                source_id: doc.id,
                document_number,
                idempotency_key: `vendor_support_document:${doc.id}`,
                created_by_user_id: RequestContextService.getUserId() ?? null,
              },
            });
        return {
          transmission,
          provider_data,
          was_uncertain: outcome === 'uncertain',
        };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_SEND_IN_PROGRESS,
          'Este documento soporte ya se está enviando a la DIAN.',
        );
      }
      throw error;
    }
  }

  /** DSAD09a: la DIAN rechaza una fecha anterior a la de la autorización. */
  private assertDateInResolution(
    issue_date: string,
    control: ProviderInvoiceData['control'],
  ): void {
    const start = control?.authorization_start_date;
    if (start && issue_date < start) {
      invalidDocument(
        `La fecha de la compra (${issue_date}) es anterior al inicio de la resolución (${start}). Corrígela antes de enviar.`,
      );
    }
  }

  /** Un reenvío usa su número original: debe ser de la resolución configurada. */
  private assertNumberInResolution(
    document_number: string,
    control: ProviderInvoiceData['control'],
  ): void {
    const prefix = control?.prefix ?? '';
    const consecutive = document_number.slice(prefix.length);
    if (
      document_number.startsWith(prefix) &&
      /^\d+$/.test(consecutive) &&
      Number(consecutive) >= Number(control?.range_from) &&
      Number(consecutive) <= Number(control?.range_to)
    ) {
      return;
    }
    throw new VendixHttpException(
      ErrorCodes.FISCAL_RESOLUTION_MISSING,
      `El número ${document_number} no pertenece a la resolución configurada. Elige en la configuración la resolución con la que se numeró.`,
    );
  }

  /** Bloque de autorización de numeración de la resolución DS configurada. */
  private async resolveSupportDocumentControl(
    settings: VendorSupportFiscalSettings,
  ) {
    if (!settings.invoice_resolution_id) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_RESOLUTION_MISSING,
        'Elige la resolución del documento soporte en «Configuración de Emisión».',
      );
    }
    const resolution = await this.prisma
      .withoutScope()
      .invoice_resolutions.findFirst({
        where: {
          id: settings.invoice_resolution_id,
          document_type: 'support_document',
        },
      });
    return resolveInvoiceControl(resolution, PLATFORM_TIMEZONE, new Date(), {
      resolution_id: settings.invoice_resolution_id,
      document_type: 'support_document',
    });
  }

  /**
   * Allocates the next support_document number under a per-resolution
   * advisory xact lock (replicates SubscriptionFiscalService.withInvoiceNumberLock).
   */
  private async allocateFiscalNumber(
    tx: any,
    settings: VendorSupportFiscalSettings,
    platform: { accounting_entity_id: number },
  ): Promise<{ invoice_number: string; resolution_id: number }> {
    if (!settings.invoice_resolution_id) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_RESOLUTION_MISSING,
        'Elige la resolución del documento soporte en «Configuración de Emisión».',
      );
    }
    const lockKey = `vendor_support_fiscal_resolution:${platform.accounting_entity_id}:${settings.invoice_resolution_id}`;
    // pg_advisory_xact_lock returns void — must use $executeRaw, not $queryRaw.
    // Prisma's driver adapter (7.4.1) cannot map a `void` result column and
    // throws P2010 UnsupportedNativeDataType when this runs through $queryRaw.
    await tx.$executeRawUnsafe(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      lockKey,
    );

    const now = new Date();
    const resolution = await tx.invoice_resolutions.findFirst({
      where: {
        id: settings.invoice_resolution_id,
        accounting_entity_id: platform.accounting_entity_id,
        document_type: 'support_document',
        is_active: true,
        valid_from: { lte: now },
        valid_to: { gte: now },
      },
    });
    if (!resolution) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_RESOLUTION_MISSING,
        'La resolución del documento soporte no está activa o vigente.',
      );
    }

    const updatedCount = await tx.invoice_resolutions.updateMany({
      where: {
        id: resolution.id,
        current_number: { lt: resolution.range_to },
      },
      data: { current_number: { increment: 1 } },
    });
    if (updatedCount.count !== 1) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_RESOLUTION_EXHAUSTED,
        'La resolución del documento soporte ya no tiene números disponibles.',
      );
    }

    const updated = await tx.invoice_resolutions.findUnique({
      where: { id: resolution.id },
    });
    return {
      invoice_number: `${updated.prefix}${updated.current_number}`,
      resolution_id: updated.id,
    };
  }

  /**
   * Maps a vendor_support_document into the DIAN ProviderInvoiceData
   * contract. For documento soporte the "supplier" reported to DIAN is the
   * vendor (the non-obligated supplier), while the "issuer" is the platform.
   *
   * The DianDirectProvider builds the XML with the platform as the buyer
   * (loaded from config) and the customer fields as the vendor (seller).
   */
  buildProviderData(
    doc: VendorDocForFiscal,
    fiscalNumber: string,
  ): ProviderInvoiceData {
    const issueDate = doc.issue_date instanceof Date
      ? doc.issue_date
      : new Date(doc.issue_date);
    const subtotal = doc.subtotal ?? doc.total;
    const tax = doc.tax_amount ?? DECIMAL_ZERO;

    const lines =
      Array.isArray(doc.items) && doc.items.length
        ? vendorSupportLines(
            doc.items as VendorSupportItem[],
            doc.tax_rate ?? 0,
          )
        : null;
    const items = lines
      ? lines.map((line) => ({
          description: line.description,
          quantity: line.quantity,
          unit_price: line.unit_price,
          discount_amount: line.discount_amount,
          tax_amount: this.money(line.tax),
          total_amount: this.money(line.base.plus(line.tax)),
        }))
      : [
          {
            description: doc.description ?? `Compra a ${doc.vendor_name}`,
            quantity: '1',
            unit_price: this.money(subtotal),
            discount_amount: '0.00',
            tax_amount: this.money(tax),
            total_amount: this.money(doc.total),
          },
        ];
    // Fecha civil de la compra: es una columna sin hora, no un instante.
    const issue_date = fiscalIssueDate(issueDate, PLATFORM_TIMEZONE);

    return {
      invoice_number: fiscalNumber,
      invoice_type: 'support_document',
      issue_date,
      issue_time: fiscalIssueTime(issueDate, PLATFORM_TIMEZONE, doc.created_at),
      due_date: doc.due_date
        ? fiscalIssueDate(doc.due_date, PLATFORM_TIMEZONE)
        : issue_date,
      // For documento soporte the "customer" fields carry the vendor (supplier)
      // identification — the DIAN provider uses them as the seller.
      customer_name: doc.vendor_name,
      customer_tax_id:
        dianSellerId(doc.vendor_nit, doc.vendor_document_type) ||
        doc.vendor_nit,
      customer_document_type: doc.vendor_document_type ?? '13',
      customer_verification_digit: doc.vendor_nit_dv ?? undefined,
      customer_person_type: doc.vendor_person_type ?? undefined,
      customer_email: doc.vendor_email ?? undefined,
      customer_regime: '49',
      ...(hasCompleteVendorData(doc) && {
        customer_address: {
          address_line: doc.vendor_address,
          city_code: doc.vendor_city_code ?? undefined,
          city_name: doc.vendor_city_name ?? undefined,
          department_code: doc.vendor_department_code ?? undefined,
          department_name: doc.vendor_department_name ?? undefined,
          country_code: doc.vendor_country_code,
          postal_code: doc.vendor_postal_code ?? undefined,
        },
        support_seller: { resident: isResidentVendor(doc) },
      }),
      subtotal_amount: this.money(subtotal),
      discount_amount: '0.00',
      tax_amount: this.money(tax),
      withholding_amount: '0.00',
      total_amount: this.money(doc.total),
      currency: doc.currency,
      items,
      taxes: this.buildTaxRows(doc),
      notes: `Documento soporte generado desde compra ${doc.invoice_number}`,
      payment_form: doc.payment_form ?? '1',
      payment_means: doc.payment_means_code ?? undefined,
      payment_method: 'vendor_support',
      order_reference: doc.invoice_number,
    };
  }

  /**
   * QUI-INC — el tributo del DOCUMENTO SOPORTE, que va FIRMADO a la DIAN.
   *
   * ## De dónde sale la tarifa
   *
   * Desde QUI-1377 el documento guarda la tarifa elegida (`tax_rate`) y sus
   * ítems: se usa esa. Lo que sigue aplica solo a los documentos anteriores,
   * que no la tienen: apenas guardaron `subtotal`, `tax_amount` y `total`, sin
   * fila fuente contra la que `vendix-tax-typing` manda resolver el default.
   *
   * Antes se escribía `IVA / 19.00 / iva` HARDCODEADO. La tarifa no salía de
   * ningún dato del documento: una compra al 5 % viajaba firmada declarando
   * 19 %, y el art. 4 num. 10 de la Res. DIAN 000167/2021 exige que el IVA
   * vaya DISCRIMINADO —o sea, con su tarifa real— cuando a ello hubiere lugar.
   *
   * ## Lo que se descartó
   *
   * Derivar la tarifa del cociente `tax_amount / subtotal` y escribir lo que
   * salga. Ese es exactamente el defecto ya medido en producción en el otro
   * documento soporte del repo (`purchase-orders.service.ts`, F-214): 17,92 %
   * y 0,04 % escritos en documentos ya `validated`, porcentajes que no existen
   * en ningún catálogo tributario colombiano.
   *
   * ## Lo que se hace
   *
   * El cociente se usa SOLO como candidato a verificar, nunca como resultado:
   * se prueba cada tarifa legal de IVA contra el par capturado y se emite la
   * fila únicamente si una de ellas REPRODUCE la cuota. La diferencia con el
   * antipatrón es que de aquí jamás puede salir una tarifa inexistente.
   *
   * Y el contraste vale también como verificación de TIPO: el IVA colombiano
   * tiene tres tarifas cerradas —0 %, 5 %, 19 %— y ninguna colisiona con las
   * del INC (4 %, 8 %, 16 %), así que una cuota que reproduce el 19 % o el 5 %
   * no puede ser INC. Cualquier otra cosa —tarifa mezclada, INC, un par
   * capturado mal— cae al rechazo.
   *
   * ## Por qué LANZA en vez de omitir la fila
   *
   * `buildProviderData` ya manda `tax_amount` en la CABECERA del
   * `ProviderInvoiceData`. Devolver `[]` con una cabecera con impuesto emite un
   * documento cuyo `cac:TaxTotal` no cuadra contra la suma de sus
   * `cac:TaxSubtotal` —rechazo estructural de la DIAN— o, peor, un documento
   * firmado que declara un total con un tributo que no discrimina. Lanzar es
   * recuperable: `claimTransmission` invoca este constructor DENTRO de la
   * misma transacción que incrementa `invoice_resolutions.current_number`, así
   * que el rollback devuelve el consecutivo y el operador puede corregir el
   * documento origen y reintentar. Un consecutivo autorizado gastado en un
   * documento con un tributo inventado, no.
   */
  private buildTaxRows(doc: VendorDocForFiscal) {
    const tax = new Prisma.Decimal(doc.tax_amount ?? 0);
    if (tax.lessThanOrEqualTo(DECIMAL_ZERO)) return [];
    const subtotal = new Prisma.Decimal(doc.subtotal ?? doc.total);
    const resolved = doc.tax_rate?.greaterThan(0)
      ? doc.tax_rate
      : this.resolveVatRateFromCapturedPair(subtotal, tax);

    if (!resolved) {
      throw new VendixHttpException(
        ErrorCodes.VENDOR_SUPPORT_DOCUMENT_TAX_UNCLASSIFIABLE_001,
        undefined,
        {
          vendor_support_document_id: doc.id,
          subtotal: subtotal.toString(),
          tax_amount: tax.toString(),
          legal_vat_rates: LEGAL_VAT_RATES.map((rate) => rate.toString()),
        },
      );
    }

    return [
      {
        // `IVA` / `iva` siguen escritos como literales, pero ya no son una
        // AFIRMACIÓN independiente: esta rama sólo se alcanza cuando la
        // aritmética demostró que la cuota reproduce una tarifa legal de IVA
        // —y ninguna de ellas coincide con una del INC—. Antes los tres
        // campos eran literales sueltos y podían contradecir al documento.
        tax_name: 'IVA',
        tax_rate: resolved.toFixed(2),
        taxable_amount: this.money(subtotal),
        tax_amount: this.money(tax),
        tax_type: 'iva',
      },
    ];
  }

  /**
   * ¿Qué tarifa legal de IVA REPRODUCE la cuota capturada? `null` si ninguna.
   *
   * La tolerancia existe porque los dos escalares se capturan YA redondeados a
   * la unidad monetaria, cada uno por su lado: con una base redondeada a la
   * baja y una cuota redondeada al alza, `base × tarifa` puede separarse de la
   * cuota hasta ~1 unidad sin que nada esté mal. Se compara `<=` contra 1,00,
   * o sea 1,00 exacto SÍ se acepta.
   *
   * Dos tarifas legales no pueden empatar en la práctica: 19 % y 5 % se separan
   * en el 14 % de la base, que supera la tolerancia para cualquier base mayor a
   * ~14 unidades. Se recorre en orden descendente y gana la primera, así que el
   * resultado es determinista incluso en ese borde teórico.
   */
  private resolveVatRateFromCapturedPair(
    subtotal: Prisma.Decimal,
    tax: Prisma.Decimal,
  ): Prisma.Decimal | null {
    if (subtotal.lessThanOrEqualTo(DECIMAL_ZERO)) return null;

    for (const rate of LEGAL_VAT_RATES) {
      const expected = subtotal.times(rate).dividedBy(100);
      if (expected.minus(tax).abs().lessThanOrEqualTo(VAT_RATE_TOLERANCE)) {
        return rate;
      }
    }
    return null;
  }

  // ─────────────────────────────────────────────────────────
  // Transmission state machine
  // ─────────────────────────────────────────────────────────

  private async markAccepted(
    transmissionId: number,
    response: ProviderResponse,
  ): Promise<void> {
    const updated = await this.prisma
      .withoutScope()
      .fiscal_transmissions.update({
        where: { id: transmissionId },
        data: {
          transmission_status: 'accepted',
          dian_status: 'accepted',
          accounting_status: 'provisional',
          tracking_id: response.tracking_id,
          cuds: response.cuds ?? response.tracking_id,
          qr_code: response.qr_code,
          xml_document: response.xml_document,
          pdf_url: response.pdf_url,
          xml_hash: response.xml_document
            ? this.hash(response.xml_document)
            : undefined,
          provider_response: response.provider_data ?? response,
          error_code: null,
          error_message: null,
          rejected_at: null,
          accepted_at: new Date(),
          updated_at: new Date(),
        },
      });
    // La aceptación ya está guardada: una evidencia que falla no la cambia.
    try {
      await this.createEvidences(updated, response);
    } catch (error) {
      this.logger.error(
        `Vendor support evidences not saved for transmission=${transmissionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async markRejected(
    transmissionId: number,
    response: ProviderResponse,
  ): Promise<void> {
    await this.prisma.withoutScope().fiscal_transmissions.update({
      where: { id: transmissionId },
      data: {
        transmission_status: 'rejected',
        dian_status: 'rejected',
        accounting_status: 'blocked',
        tracking_id: response.tracking_id,
        cuds: response.cuds,
        qr_code: response.qr_code,
        xml_document: response.xml_document,
        pdf_url: response.pdf_url,
        provider_response: response.provider_data ?? response,
        error_message: response.message,
        rejected_at: new Date(),
        updated_at: new Date(),
      },
    });
  }

  private async markError(
    transmissionId: number,
    error: unknown,
    was_uncertain: boolean,
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    await this.prisma.withoutScope().fiscal_transmissions.update({
      where: { id: transmissionId },
      data: {
        transmission_status: 'error',
        dian_status: 'error',
        accounting_status: 'blocked',
        // Un intento anterior sin respuesta sigue sin aclararse.
        error_code: was_uncertain
          ? VENDOR_SUPPORT_UNCERTAIN_CODE
          : 'VENDOR_SUPPORT_FISCAL_TRANSMIT_FAILED',
        error_message: message,
        updated_at: new Date(),
      },
    });
  }

  /** Guarda el CUDS y el XML enviados para poder consultar antes de reenviar. */
  private async markUncertain(
    transmission: ClaimedTransmission['transmission'],
    response: ProviderResponse,
  ): Promise<void> {
    await this.prisma.withoutScope().fiscal_transmissions.update({
      where: { id: transmission.id },
      data: {
        transmission_status: 'error',
        dian_status: 'error',
        accounting_status: 'blocked',
        tracking_id: response.tracking_id,
        cuds: response.cuds,
        qr_code: response.qr_code,
        xml_document: response.xml_document,
        provider_response: response.provider_data ?? response,
        error_code: VENDOR_SUPPORT_UNCERTAIN_CODE,
        error_message: this.uncertainMessage(
          response,
          transmission.source_type === ADJUSTMENT_SOURCE_TYPE,
        ),
        updated_at: new Date(),
      },
    });
  }

  /**
   * Un certificado o una credencial con problemas llega como error del servicio
   * y no como rechazo: se muestra su motivo, o nadie sabría qué corregir.
   */
  private uncertainMessage(
    response: ProviderResponse,
    is_note: boolean,
  ): string {
    const { soap_fault, dian_status_code, dian_status_description } =
      response.provider_data ?? {};
    if (soap_fault) {
      return `El servicio de la DIAN devolvió un error: ${soap_fault}. Revisa el certificado y las credenciales, y ${is_note ? 'toca «Confirmar con la DIAN»' : 'vuelve a enviarlo para confirmar el resultado'}.`;
    }
    // Con un código de la DIAN hay una respuesta que mostrar («en proceso»…).
    if (/^\d+$/.test(dian_status_code ?? '') && dian_status_description) {
      return `La DIAN todavía no da un resultado definitivo: ${String(dian_status_description).replace(/\.$/, '')}. ${is_note ? 'Toca «Confirmar con la DIAN» en unos minutos' : 'Vuelve a enviarlo en unos minutos para confirmarlo'}.`;
    }
    return is_note
      ? 'La DIAN no respondió con claridad y pudo haber recibido la nota. Toca «Confirmar con la DIAN».'
      : 'La DIAN no respondió con claridad y pudo haber recibido el documento. Vuelve a enviarlo para confirmarlo.';
  }

  private async createEvidences(transmission: any, response: ProviderResponse) {
    const values: any[] = [];
    if (response.xml_document) {
      values.push(this.evidence(transmission, 'xml_signed', response.xml_document));
    }
    if (response.pdf_url) {
      values.push(this.evidence(transmission, 'pdf', response.pdf_url));
    }
    if (response.qr_code) {
      values.push(this.evidence(transmission, 'qr', response.qr_code));
    }
    values.push(this.evidence(transmission, 'dian_response', response));
    await this.prisma.withoutScope().fiscal_evidences.createMany({
      data: values,
      skipDuplicates: true,
    });
  }

  private evidence(transmission: any, evidenceType: string, value: unknown) {
    return {
      organization_id: transmission.organization_id,
      store_id: transmission.store_id,
      accounting_entity_id: transmission.accounting_entity_id,
      fiscal_transmission_id: transmission.id,
      evidence_type: evidenceType,
      content_hash: this.hash(value),
      metadata: typeof value === 'string' ? { value } : (value as any),
      created_by_user_id: transmission.created_by_user_id,
    };
  }

  /**
   * Anexo Técnico 1.9 §11.2 requires amounts TRUNCATED to 2 decimals, not
   * rounded. Routed through the canonical formatter so the CUDS of a support
   * document is derived exactly like the CUFE of an invoice.
   */
  private money(value: Prisma.Decimal.Value | null | undefined): string {
    return dianAmount(value ?? 0);
  }

  private hash(value: unknown): string {
    return createHash('sha256')
      .update(typeof value === 'string' ? value : JSON.stringify(value ?? {}))
      .digest('hex');
  }
}
