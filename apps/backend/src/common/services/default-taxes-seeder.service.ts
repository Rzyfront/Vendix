import { Injectable, Logger } from '@nestjs/common';

import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from '../errors';
import { TaxFiscalTypeValue } from '../interfaces/tax-breakdown.interface';
import { salesTaxTypeWhere } from '../../domains/store/taxes/utils/sales-tax-type.util';
import {
  resolveIncResponsibility,
  resolveVatResponsibility,
} from '../helpers/vat-responsibility.helper';

/** DIAN municipality code of Bogotá D.C.; the only city the fixed ICA template fits. */
const BOGOTA_MUNICIPALITY_CODE = '11001';

export type DefaultTaxesScope = 'STORE' | 'ORGANIZATION';

export interface SeedTaxesParams {
  scope: DefaultTaxesScope;
  /** Required when scope='STORE'. */
  store_id?: number;
  /** Required when scope='ORGANIZATION'. */
  organization_id?: number;
  /** When true, existing default taxes are not blocking and rows get upserted. */
  force?: boolean;
}

export interface SeedTaxesResult {
  scope: DefaultTaxesScope;
  store_id?: number;
  organization_id?: number;
  categories_processed: number;
  rates_processed: number;
  forced: boolean;
  /** Names of base taxes NOT created because the RUT does not support them. */
  skipped: string[];
}

interface DefaultTaxTemplate {
  name: string;
  description: string;
  /** Decimal rate, e.g. 0.19 for 19%. Stored at decimal(6,5). */
  rate: number;
  /** Fiscal classification persisted on the category (source of truth). */
  tax_type: TaxFiscalTypeValue;
  is_compound?: boolean;
  priority?: number;
  /** RUT axis that must hold for the template to be created. */
  requires?: 'vat' | 'inc';
}

/**
 * DefaultTaxesSeederService
 *
 * HTTP-triggered, tenant-scoped seeder for the Colombian default tax
 * catalogue (IVA 19/5/0 for VAT-responsible, INC 8% for INC-responsible, ICA of the
 * entity's own municipality). Created so the
 * fiscal-activation wizard can offer a one-click "Use Colombian defaults"
 * option without forcing operators to type the rates by hand.
 *
 * Since the `add_organization_id_to_tax_categories` migration,
 * organization-level seeding is supported: rows are written with
 * `organization_id = <tenantId>` and `store_id = NULL`. Store-level seeding
 * continues writing rows with `store_id = <tenantId>` and
 * `organization_id = NULL`. The DB enforces exactly one of those columns is
 * set via a CHECK constraint.
 *
 * Idempotency: when force=false (default) we refuse to run if any
 * `tax_categories` row already exists for the target scope. With force=true
 * we upsert rows; lookup is done by `findFirst` on the appropriate scope
 * column because uniqueness is enforced via partial unique indexes that
 * Prisma cannot model as a compound unique.
 */
@Injectable()
export class DefaultTaxesSeederService {
  private readonly logger = new Logger(DefaultTaxesSeederService.name);

  /**
   * IVA requires VAT responsibility (O-48) and INC requires INC responsibility
   * (O-33), both read from RUT box 53. ICA is built per municipality in
   * `resolveIcaTemplate`. Withholdings are NOT sales taxes: their concepts
   * live in Contabilidad → Retenciones y declaraciones (`withholding_concepts`).
   * A4 (impuestos-venta): the legacy «Retención en la Fuente 2.5%» template
   * (tax_type `withholding`) is no longer seeded; rows already created stay
   * untouched and are simply not listed (`salesTaxTypeWhere`).
   */
  private readonly defaultTaxes: DefaultTaxTemplate[] = [
    {
      name: 'IVA 19%',
      description: 'Impuesto al Valor Agregado - Tarifa general',
      rate: 0.19,
      tax_type: 'iva',
      priority: 10,
      requires: 'vat',
    },
    {
      name: 'IVA 5%',
      description: 'Impuesto al Valor Agregado - Tarifa reducida',
      rate: 0.05,
      tax_type: 'iva',
      priority: 11,
      requires: 'vat',
    },
    {
      name: 'IVA 0%',
      description: 'Impuesto al Valor Agregado - Exento / Tarifa cero',
      rate: 0.0,
      tax_type: 'iva',
      priority: 12,
      requires: 'vat',
    },
    {
      name: 'Impoconsumo 8%',
      description:
        'Impuesto Nacional al Consumo - Restaurantes/bares (8%, no descontable)',
      rate: 0.08,
      tax_type: 'inc',
      priority: 15,
      requires: 'inc',
    },
  ];

  private readonly bogotaIcaTemplate: DefaultTaxTemplate = {
    name: 'ICA Bogotá',
    description:
      'Impuesto de Industria y Comercio - Bogotá (tarifa común 9.66 x 1000)',
    rate: 0.00966,
    tax_type: 'ica',
    priority: 20,
  };

  constructor(private readonly prisma: GlobalPrismaService) {}

  async seed(params: SeedTaxesParams): Promise<SeedTaxesResult> {
    const { scope, force = false } = params;

    let store_id: number | null = null;
    let organization_id: number | null = null;
    let countWhere: { store_id?: number; organization_id?: number };

    if (scope === 'ORGANIZATION') {
      if (!params.organization_id || !Number.isFinite(params.organization_id)) {
        throw new VendixHttpException(
          ErrorCodes.STORE_CONTEXT_001,
          'organization_id is required for ORGANIZATION-scoped tax seeding.',
        );
      }
      organization_id = params.organization_id;
      countWhere = { organization_id };
    } else {
      if (!params.store_id || !Number.isFinite(params.store_id)) {
        throw new VendixHttpException(
          ErrorCodes.STORE_CONTEXT_001,
          'store_id is required for STORE-scoped tax seeding.',
        );
      }
      store_id = params.store_id;
      if (params.organization_id) {
        const store = await this.prisma.withoutScope().stores.findFirst({
          where: { id: store_id, organization_id: params.organization_id },
          select: { id: true },
        });
        if (!store) {
          throw new VendixHttpException(
            ErrorCodes.STORE_CONTEXT_001,
            'Store does not belong to the current organization.',
          );
        }
      }
      countWhere = { store_id };
    }

    if (!force) {
      // Legacy withholding rows are hidden from «Impuestos de venta» (A4):
      // a scope that only has those still counts as empty.
      const existing = await this.prisma.withoutScope().tax_categories.count({
        where: { ...countWhere, AND: [salesTaxTypeWhere()] },
      });
      if (existing > 0) {
        throw new VendixHttpException(ErrorCodes.TAXES_ALREADY_SEEDED);
      }
    }

    let categories_processed = 0;
    let rates_processed = 0;

    const { templates, skipped } = await this.resolveTemplates({
      store_id,
      organization_id,
    });

    for (const template of templates) {
      // Upsert-by-(scope, name). Partial unique indexes (Postgres) enforce
      // uniqueness but Prisma can't model them — we emulate upsert manually.
      const existingCategory = await this.prisma
        .withoutScope()
        .tax_categories.findFirst({
          where: {
            name: template.name,
            store_id,
            organization_id,
          },
          select: { id: true },
        });

      let categoryId: number;
      if (existingCategory) {
        const updated = await this.prisma
          .withoutScope()
          .tax_categories.update({
            where: { id: existingCategory.id },
            data: {
              description: template.description,
              tax_type: template.tax_type,
            },
            select: { id: true },
          });
        categoryId = updated.id;
      } else {
        const created = await this.prisma
          .withoutScope()
          .tax_categories.create({
            data: {
              name: template.name,
              description: template.description,
              tax_type: template.tax_type,
              store_id,
              organization_id,
            },
            select: { id: true },
          });
        categoryId = created.id;
      }
      categories_processed++;

      const existingRate = await this.prisma.withoutScope().tax_rates.findFirst({
        where: {
          tax_category_id: categoryId,
          store_id,
          name: template.name,
        },
        select: { id: true },
      });

      if (existingRate) {
        await this.prisma.withoutScope().tax_rates.update({
          where: { id: existingRate.id },
          data: {
            rate: template.rate,
            is_compound: template.is_compound ?? false,
            priority: template.priority ?? 0,
          },
        });
      } else {
        await this.prisma.withoutScope().tax_rates.create({
          data: {
            tax_category_id: categoryId,
            store_id,
            rate: template.rate,
            name: template.name,
            is_compound: template.is_compound ?? false,
            priority: template.priority ?? 0,
          },
        });
      }
      rates_processed++;
    }

    this.logger.log(
      `Seeded default Colombian taxes (scope=${scope}, store_id=${store_id}, ` +
        `organization_id=${organization_id}): ` +
        `${categories_processed} categories, ${rates_processed} rates ` +
        `(force=${force})`,
    );

    return {
      scope,
      store_id: store_id ?? undefined,
      organization_id: organization_id ?? undefined,
      categories_processed,
      rates_processed,
      forced: force,
      skipped,
    };
  }

  /**
   * Picks the templates the fiscal entity may actually charge, from its RUT
   * responsibilities (box 53) and its own municipality. Fail-closed: without a
   * declared signal neither IVA nor INC is created.
   */
  private async resolveTemplates(target: {
    store_id: number | null;
    organization_id: number | null;
  }): Promise<{ templates: DefaultTaxTemplate[]; skipped: string[] }> {
    const { fiscal_data, municipality_code } = await this.readFiscalProfile(target);
    const vat = resolveVatResponsibility(fiscal_data).responsible;
    const inc = resolveIncResponsibility(fiscal_data).responsible;

    const templates: DefaultTaxTemplate[] = [];
    const skipped: string[] = [];
    for (const template of this.defaultTaxes) {
      const allowed =
        template.requires === 'vat' ? vat : template.requires === 'inc' ? inc : true;
      if (allowed) templates.push(template);
      else skipped.push(template.name);
    }

    const ica = await this.resolveIcaTemplate(municipality_code);
    if (ica) templates.push(ica);
    else skipped.push('ICA');

    return { templates, skipped };
  }

  /** ICA only for the entity's own municipality; never another city's rate. */
  private async resolveIcaTemplate(
    municipality_code: string | null,
  ): Promise<DefaultTaxTemplate | null> {
    if (!municipality_code) return null;
    if (municipality_code === BOGOTA_MUNICIPALITY_CODE) {
      return this.bogotaIcaTemplate;
    }
    const now = new Date();
    const row = await this.prisma.withoutScope().ica_municipal_rates.findFirst({
      where: {
        municipality_code,
        ciiu_code: null,
        is_active: true,
        effective_date: { lte: now },
        OR: [{ end_date: null }, { end_date: { gt: now } }],
      },
      orderBy: { effective_date: 'desc' },
    });
    if (!row) return null;
    const per_mil = Number(row.rate_per_mil);
    return {
      name: `ICA ${row.municipality_name}`,
      description: `Impuesto de Industria y Comercio - ${row.municipality_name} (${per_mil} x 1000)`,
      rate: per_mil / 1000,
      tax_type: 'ica',
      priority: 20,
    };
  }

  private async readFiscalProfile(target: {
    store_id: number | null;
    organization_id: number | null;
  }): Promise<{
    fiscal_data: Record<string, unknown> | null;
    municipality_code: string | null;
  }> {
    const db = this.prisma.withoutScope();
    const settingsRow = target.store_id
      ? await db.store_settings.findUnique({
          where: { store_id: target.store_id },
          select: { settings: true },
        })
      : target.organization_id
        ? await db.organization_settings.findUnique({
            where: { organization_id: target.organization_id },
            select: { settings: true },
          })
        : null;
    const settings = settingsRow?.settings as Record<string, any> | null;
    const fiscal_data =
      (settings?.fiscal_data as Record<string, unknown> | undefined) ?? null;

    let municipality_code: string | null =
      typeof fiscal_data?.municipality_code === 'string'
        ? (fiscal_data.municipality_code as string)
        : null;
    if (!municipality_code && target.store_id) {
      const address = await db.addresses.findFirst({
        where: { store_id: target.store_id, is_primary: true },
        select: { municipality_code: true },
      });
      municipality_code = address?.municipality_code ?? null;
    }
    return { fiscal_data, municipality_code };
  }
}
