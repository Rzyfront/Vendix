import { PrismaClient } from '@prisma/client';
import { TaxFiscalTypeValue } from '../interfaces/tax-breakdown.interface';
import {
  resolveIncResponsibility,
  resolveVatResponsibility,
} from '../helpers/vat-responsibility.helper';

/**
 * Single source of the Colombian default sales-tax templates a fiscal entity
 * may charge (IVA by VAT responsibility, INC by INC responsibility, ICA of its
 * own municipality). Shared by `DefaultTaxesSeederService` (what to create)
 * and `FiscalStatusService.readDefaultTaxes` (whether «no sales taxes» still
 * holds), so both always agree on what "applicable" means.
 *
 * Withholdings are NOT sales taxes: their concepts live in Contabilidad →
 * Retenciones y declaraciones (`withholding_concepts`). A4 (impuestos-venta):
 * the legacy «Retención en la Fuente 2.5%» template is no longer seeded.
 */

/** DIAN municipality code of Bogotá D.C.; the only city the fixed ICA template fits. */
const BOGOTA_MUNICIPALITY_CODE = '11001';

export interface DefaultTaxTemplate {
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
 * Delegates of the unscoped Prisma client (`withoutScope()`) this module reads.
 * A `Pick` so callers may pass the full client or a transaction client.
 */
export type SalesTaxTemplatesDb = Pick<
  PrismaClient,
  'store_settings' | 'organization_settings' | 'ica_municipal_rates' | 'addresses'
>;

export interface SalesTaxTemplatesTarget {
  store_id: number | null;
  organization_id: number | null;
}

export interface SalesTaxTemplatesResolution {
  templates: DefaultTaxTemplate[];
  /** Names of base taxes NOT applicable because the RUT/municipality does not support them. */
  skipped: string[];
  /**
   * True when BOTH the VAT and the INC axes came from a conclusive fiscal
   * signal (VAT: declared box 53 or tax regime; INC: declared box 53 only).
   * An undeclared axis is fail-closed (no IVA/INC) but is NOT proof that the
   * entity charges no sales taxes.
   */
  conclusive: boolean;
}

/** Settings JSON section holding the «no sales taxes apply» marker. */
export const SALES_TAXES_SETTINGS_KEY = 'sales_taxes';

export interface SalesTaxesSettingsSection {
  /** ISO timestamp of the seeder run that found no applicable sales tax. */
  no_sales_taxes_confirmed_at?: string;
  /** Templates skipped by that run. */
  skipped?: string[];
}

const DEFAULT_SALES_TAX_TEMPLATES: readonly DefaultTaxTemplate[] = [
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

const BOGOTA_ICA_TEMPLATE: DefaultTaxTemplate = {
  name: 'ICA Bogotá',
  description:
    'Impuesto de Industria y Comercio - Bogotá (tarifa común 9.66 x 1000)',
  rate: 0.00966,
  tax_type: 'ica',
  priority: 20,
};

/**
 * Reads the settings JSON of the fiscal target: `store_settings` when the
 * target is a store, `organization_settings` otherwise.
 */
export async function readTargetSettings(
  db: SalesTaxTemplatesDb,
  target: SalesTaxTemplatesTarget,
): Promise<Record<string, any> | null> {
  const row = target.store_id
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
  return (row?.settings as Record<string, any> | null) ?? null;
}

/**
 * Picks the templates the fiscal entity may actually charge, from its RUT
 * responsibilities (box 53) and its own municipality. Fail-closed: without a
 * declared signal neither IVA nor INC is created.
 *
 * @param db unscoped Prisma client (`withoutScope()`).
 */
export async function resolveSalesTaxTemplates(
  db: SalesTaxTemplatesDb,
  target: SalesTaxTemplatesTarget,
): Promise<SalesTaxTemplatesResolution> {
  const { fiscal_data, municipality_code } = await readFiscalProfile(db, target);
  const vatResult = resolveVatResponsibility(fiscal_data);
  const incResult = resolveIncResponsibility(fiscal_data);
  const vat = vatResult.responsible;
  const inc = incResult.responsible;

  const templates: DefaultTaxTemplate[] = [];
  const skipped: string[] = [];
  for (const template of DEFAULT_SALES_TAX_TEMPLATES) {
    const allowed =
      template.requires === 'vat' ? vat : template.requires === 'inc' ? inc : true;
    if (allowed) templates.push(template);
    else skipped.push(template.name);
  }

  const ica = await resolveIcaTemplate(db, municipality_code);
  if (ica) templates.push(ica);
  else skipped.push('ICA');

  // H1 (impuestos-venta): «no sales taxes» needs both axes decided. E.g.
  // SIMPLIFICADO with an empty box 53 settles VAT (not responsible) but leaves
  // INC undetermined, so the 8% impoconsumo is still an open question.
  return {
    templates,
    skipped,
    conclusive: !vatResult.indeterminate && !incResult.indeterminate,
  };
}

/** ICA only for the entity's own municipality; never another city's rate. */
async function resolveIcaTemplate(
  db: SalesTaxTemplatesDb,
  municipality_code: string | null,
): Promise<DefaultTaxTemplate | null> {
  if (!municipality_code) return null;
  if (municipality_code === BOGOTA_MUNICIPALITY_CODE) {
    return BOGOTA_ICA_TEMPLATE;
  }
  const now = new Date();
  const row = await db.ica_municipal_rates.findFirst({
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

async function readFiscalProfile(
  db: SalesTaxTemplatesDb,
  target: SalesTaxTemplatesTarget,
): Promise<{
  fiscal_data: Record<string, unknown> | null;
  municipality_code: string | null;
}> {
  const settings = await readTargetSettings(db, target);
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

/**
 * True when the target has the persisted «no sales taxes apply» marker AND a
 * live re-resolution still finds no applicable template from a conclusive
 * fiscal signal. If the entity became VAT/INC-responsible (or moved to a
 * municipality with an ICA rate) the step is pending again.
 */
export async function isNoSalesTaxesApplicable(
  db: SalesTaxTemplatesDb,
  target: SalesTaxTemplatesTarget,
): Promise<boolean> {
  const settings = await readTargetSettings(db, target);
  const section = settings?.[SALES_TAXES_SETTINGS_KEY] as
    | SalesTaxesSettingsSection
    | undefined;
  if (typeof section?.no_sales_taxes_confirmed_at !== 'string') return false;
  const { templates, conclusive } = await resolveSalesTaxTemplates(db, target);
  return conclusive && templates.length === 0;
}
