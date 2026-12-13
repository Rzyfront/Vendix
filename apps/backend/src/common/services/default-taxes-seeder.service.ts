import { Injectable, Logger } from '@nestjs/common';

import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from '../errors';
import { salesTaxTypeWhere } from '../../domains/store/taxes/utils/sales-tax-type.util';
import { getDefaultStoreSettings } from '../../domains/store/settings/defaults/default-store-settings';
import { getDefaultOrganizationSettings } from '../../domains/organization/settings/defaults/default-organization-settings';
import {
  readTargetSettings,
  resolveSalesTaxTemplates,
  SALES_TAXES_SETTINGS_KEY,
  SalesTaxesSettingsSection,
  SalesTaxTemplatesTarget,
} from './sales-tax-templates.util';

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

    // Applicable templates come from the shared resolver (RUT box 53 +
    // own municipality). Withholdings are never seeded (A4).
    const target: SalesTaxTemplatesTarget = { store_id, organization_id };
    const { templates, skipped, conclusive } = await resolveSalesTaxTemplates(
      this.prisma.withoutScope(),
      target,
    );

    // H1 (impuestos-venta): a conclusive profile with nothing to charge (e.g.
    // O-49 without INC and without a municipal ICA rate) is recorded so the
    // «Impuestos de venta» step can be satisfied without any category.
    if (templates.length === 0 && conclusive) {
      await this.markNoSalesTaxes(target, skipped);
    }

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
   * Persists `settings.sales_taxes.no_sales_taxes_confirmed_at` on the fiscal
   * target's settings JSON (store_settings or organization_settings), merging
   * so no other key is overwritten. Never cleared: the reader re-resolves the
   * templates live, so a later VAT/INC responsibility re-opens the step.
   */
  private async markNoSalesTaxes(
    target: SalesTaxTemplatesTarget,
    skipped: string[],
  ): Promise<void> {
    const db = this.prisma.withoutScope();
    const current = (await readTargetSettings(db, target)) ?? {};
    const section: SalesTaxesSettingsSection = {
      ...((current[SALES_TAXES_SETTINGS_KEY] as SalesTaxesSettingsSection) ??
        {}),
      no_sales_taxes_confirmed_at: new Date().toISOString(),
      skipped,
    };

    if (target.store_id) {
      await db.store_settings.upsert({
        where: { store_id: target.store_id },
        create: {
          store_id: target.store_id,
          settings: {
            ...getDefaultStoreSettings(),
            [SALES_TAXES_SETTINGS_KEY]: section,
          } as any,
        },
        update: {
          settings: { ...current, [SALES_TAXES_SETTINGS_KEY]: section },
          updated_at: new Date(),
        },
      });
    } else if (target.organization_id) {
      await db.organization_settings.upsert({
        where: { organization_id: target.organization_id },
        create: {
          organization_id: target.organization_id,
          settings: {
            ...getDefaultOrganizationSettings(),
            [SALES_TAXES_SETTINGS_KEY]: section,
          } as any,
        },
        update: {
          settings: { ...current, [SALES_TAXES_SETTINGS_KEY]: section },
          updated_at: new Date(),
        },
      });
    }
  }
}
