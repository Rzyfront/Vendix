import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import slugify from 'slugify';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StoreBootstrapHelper } from '@common/helpers/store-bootstrap.helper';
import { buildTenantFiscalColumns } from '@common/helpers/organization-fiscal-columns.helper';
import { normalizeNit, onlyDigits } from '@common/utils/nit.util';
import { SettingsService } from '../../settings/settings.service';
import { CreateMerchantDto, ListMerchantsQueryDto } from './dto/merchants.dto';

// `API_PARTNER` entra al enum en la migración de A1 y el cliente Prisma
// compartido aún no lo trae generado: se usa el literal de string.
const API_PARTNER = 'API_PARTNER';
const NO_PLAN_LABEL = 'sin plan';

/**
 * Comercios del aliado (ODD vendix-factura-api, S4/S6, PR A4).
 *
 * Un comercio es una TIENDA de la organización del aliado con su propia
 * identidad fiscal. No tiene usuarios (D12) ni prueba gratis (H8): queda sin
 * plan hasta que el aliado paga con la suscripción por tienda y el checkout de
 * organización existentes. Por eso este servicio NO inyecta
 * `SubscriptionTrialService` y no crea `store_subscriptions`.
 *
 * Aislamiento (riesgo RDD item 2): toda lectura filtra por la organización del
 * contexto y una tienda ajena responde 404, nunca 403.
 */
@Injectable()
export class ApiPartnerMerchantsService {
  private readonly logger = new Logger(ApiPartnerMerchantsService.name);

  constructor(
    private readonly prisma: OrganizationPrismaService,
    private readonly storeBootstrap: StoreBootstrapHelper,
    private readonly settingsService: SettingsService,
  ) {}

  async list(query: ListMerchantsQueryDto) {
    const organizationId = await this.requirePartnerOrganization();
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const q = query.q?.trim();

    const where: Record<string, unknown> = { organization_id: organizationId };
    if (q) {
      const nit = q.includes('-') ? normalizeNit(q).number : onlyDigits(q);
      const or: Record<string, unknown>[] = [
        { name: { contains: q, mode: 'insensitive' } },
        { legal_name: { contains: q, mode: 'insensitive' } },
      ];
      if (nit) or.push({ tax_id: { contains: nit } });
      where.OR = or;
    }

    const db = this.prisma.withoutScope() as any;
    const [rows, total] = await Promise.all([
      db.stores.findMany({
        where,
        select: {
          id: true,
          name: true,
          legal_name: true,
          tax_id: true,
          tax_id_dv: true,
          subscription: {
            select: {
              state: true,
              current_period_end: true,
              plan: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: { name: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      db.stores.count({ where }),
    ]);

    const data = rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      legal_name: row.legal_name ?? null,
      nit: row.tax_id ?? null,
      dv: row.tax_id_dv ?? null,
      ...this.subscriptionSummary(row.subscription),
    }));
    return { data, total, page, limit };
  }

  async create(dto: CreateMerchantDto) {
    const organizationId = await this.requirePartnerOrganization();

    const { number: nit } = normalizeNit(dto.nit);
    if (!nit) throw new BadRequestException('El NIT no es válido');

    const db = this.prisma.withoutScope() as any;

    // I1/I2: un NIT en un solo aliado. Soporte de Vendix hace el traslado.
    const withOtherPartner = await db.stores.findFirst({
      where: {
        tax_id: nit,
        organization_id: { not: organizationId },
        organizations: { account_type: API_PARTNER },
      },
      select: { id: true },
    });
    if (withOtherPartner) {
      throw new VendixHttpException(
        ErrorCodes.API_PARTNER_MERCHANT_OTHER_PARTNER,
      );
    }
    const alreadyOwn = await db.stores.findFirst({
      where: { tax_id: nit, organization_id: organizationId },
      select: { id: true },
    });
    if (alreadyOwn) {
      throw new VendixHttpException(ErrorCodes.API_PARTNER_MERCHANT_DUPLICATE);
    }

    const fiscalData: Record<string, unknown> = {
      nit: dto.nit,
      nit_type: 'NIT',
      legal_name: dto.legal_name,
      tax_regime: dto.tax_regime,
      email: dto.email,
      phone: dto.phone,
    };
    // Mismo proyector fiscal único que usan onboarding y configuración.
    const fiscalColumns = buildTenantFiscalColumns(
      'store',
      fiscalData,
      fiscalData,
    );

    const name = dto.legal_name.trim();
    const baseSlug = slugify(name, { lower: true, strict: true }) || 'comercio';
    const slugTaken = await db.stores.findFirst({
      where: { organization_id: organizationId, slug: baseSlug },
      select: { id: true },
    });
    const slug = slugTaken ? `${baseSlug}-${nit}` : baseSlug;

    // Atómico: tienda + ubicación por defecto + columnas fiscales. Sin
    // dominio, sin usuarios y sin prueba (D12, H8).
    const storeId: number = await (this.prisma as any).$transaction(
      async (tx: any) => {
        // Dos altas simultáneas del mismo NIT en el mismo aliado pasan ambas
        // la verificación previa. El bloqueo por organización + NIT las
        // serializa y la segunda vuelve a mirar ya con la primera creada. No
        // hay índice único: otra organización puede tener el mismo NIT.
        await tx.$executeRawUnsafe(
          'SELECT pg_advisory_xact_lock(hashtext($1))',
          `api_partner_merchant_nit:${organizationId}:${nit}`,
        );
        const createdMeanwhile = await tx.stores.findFirst({
          where: { tax_id: nit, organization_id: organizationId },
          select: { id: true },
        });
        if (createdMeanwhile) {
          throw new VendixHttpException(
            ErrorCodes.API_PARTNER_MERCHANT_DUPLICATE,
          );
        }
        const { store } =
          await this.storeBootstrap.createStoreWithDefaultLocation(
            {
              organization_id: organizationId,
              store_data: { name, slug, is_active: true },
            },
            tx,
          );
        await tx.stores.update({
          where: { id: store.id },
          data: fiscalColumns,
        });
        return store.id as number;
      },
    );

    // fiscal_data (store_settings) por el camino existente. Igual que el
    // onboarding: si falla, la tienda queda creada y se pide reintentar.
    try {
      await this.settingsService.updateFiscalData(fiscalData, storeId);
    } catch (err: any) {
      this.logger.error(
        `create: updateFiscalData failed for store=${storeId}: ${err?.message ?? err}`,
      );
      throw new BadRequestException(
        'El comercio se creó, pero no se pudo guardar su información fiscal. Inténtalo de nuevo desde su ficha.',
      );
    }

    return { id: storeId, name, slug, nit, requires_payment: true };
  }

  async findOne(id: number) {
    const organizationId = await this.requirePartnerOrganization();
    const db = this.prisma.withoutScope() as any;

    const store = await db.stores.findFirst({
      where: { id, organization_id: organizationId },
      select: {
        id: true,
        name: true,
        slug: true,
        legal_name: true,
        tax_id: true,
        tax_id_dv: true,
        nit_type: true,
        municipality_code: true,
        ciiu_code: true,
        is_active: true,
        store_settings: { select: { settings: true } },
        subscription: {
          select: {
            state: true,
            current_period_start: true,
            current_period_end: true,
            plan: { select: { id: true, name: true } },
          },
        },
      },
    });
    // Una tienda de otra organización es indistinguible de una inexistente.
    if (!store) throw new VendixHttpException(ErrorCodes.ORG_STORE_001);

    const fiscalData = (store.store_settings?.settings?.fiscal_data ??
      {}) as Record<string, any>;
    const summary = this.subscriptionSummary(store.subscription);

    return {
      id: store.id,
      name: store.name,
      slug: store.slug,
      is_active: store.is_active,
      fiscal: {
        nit: store.tax_id ?? null,
        dv: store.tax_id_dv ?? null,
        nit_type: store.nit_type ?? null,
        legal_name: store.legal_name ?? fiscalData.legal_name ?? null,
        tax_regime: fiscalData.tax_regime ?? null,
        email: fiscalData.email ?? null,
        phone: fiscalData.phone ?? null,
        municipality_code: store.municipality_code ?? null,
        ciiu_code: store.ciiu_code ?? null,
      },
      subscription: store.subscription
        ? {
            state: store.subscription.state,
            plan_id: store.subscription.plan?.id ?? null,
            plan_name: store.subscription.plan?.name ?? null,
            // Fecha y hora completas (ISO al serializar), no solo el día.
            current_period_start: store.subscription.current_period_start,
            current_period_end: store.subscription.current_period_end,
          }
        : null,
      status_label: summary.status_label,
      // K9: sin plan pagado el comercio no emite; la ficha lo avisa.
      requires_payment: summary.requires_payment,
    };
  }

  private subscriptionSummary(sub: any) {
    const hasPlan = !!sub && sub.state !== 'no_plan' && !!sub.plan;
    return {
      status_label: hasPlan ? (sub.state as string) : NO_PLAN_LABEL,
      plan_name: hasPlan ? (sub.plan.name as string) : null,
      current_period_end: hasPlan ? (sub.current_period_end ?? null) : null,
      requires_payment: !(hasPlan && sub.state === 'active'),
    };
  }

  /** Solo la organización `API_PARTNER` del contexto puede usar el módulo. */
  private async requirePartnerOrganization(): Promise<number> {
    const organizationId = RequestContextService.getOrganizationId();
    if (!organizationId) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }
    const org = await this.prisma.organizations.findUnique({
      where: { id: organizationId },
      select: { account_type: true },
    });
    if ((org?.account_type as string | undefined) !== API_PARTNER) {
      throw new VendixHttpException(ErrorCodes.API_PARTNER_REQUIRED);
    }
    return organizationId;
  }
}
