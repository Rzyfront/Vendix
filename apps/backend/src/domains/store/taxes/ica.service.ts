import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  resolveCiiu,
  tryResolveTenantFiscalIdentity,
} from '@common/helpers/fiscal-identity.helper';
import { isSimpleRegime } from '../withholding-tax/withholding-classification.util';

export type IcaStoreStatus =
  | 'RESOLVED'
  | 'SIMPLE_REGIME'
  | 'PENDING_MUNICIPALITY'
  | 'RATE_NOT_CONFIGURED';

export interface IcaResolvedRateData {
  rate_per_mil: number | null;
  municipality_name: string | null;
  municipality_code: string | null;
  ciiu_code: string | null;
  ciiu_description: string | null;
}

/** One store's ICA situation, resolved from the single rate source. */
export interface IcaStoreContext {
  store_id: number;
  store_name: string;
  status: IcaStoreStatus;
  municipality_code: string | null;
  ciiu_code: string | null;
  rate: IcaResolvedRateData | null;
  /** Readable explanation for every status other than RESOLVED. */
  note: string | null;
}

export interface IcaReportWarning {
  code: string;
  store_id?: number | null;
  store_name?: string | null;
  municipality_code?: string | null;
}

const SIMPLE_REGIME_NOTE =
  'Esta tienda pertenece al Régimen Simple de Tributación: el ICA se integra al impuesto unificado SIMPLE y no se declara de forma independiente.';
const PENDING_MUNICIPALITY_NOTE =
  'Falta el municipio de la tienda. Complétalo en los datos fiscales para resolver la tarifa ICA.';
const RATE_NOT_CONFIGURED_NOTE =
  'No hay una tarifa ICA configurada para el municipio y la actividad de esta tienda.';

@Injectable()
export class IcaService {
  constructor(
    private readonly store_prisma: StorePrismaService,
    private readonly global_prisma: GlobalPrismaService,
  ) {}

  /**
   * SINGLE SOURCE for the store's ICA situation in the taxes module: rate
   * lookup, calculate and report all use these inputs. The official
   * declaration (`TaxDeclarationDraftService.calculateIca`) shares the rate
   * cascade and the store→org CIIU order, but not yet the fiscal-identity
   * fallbacks nor the SIMPLE guard (pending for the declarations phase):
   *  - municipality: `stores.municipality_code`, falling back to the fiscal
   *    identity (fiscal_data / primary address) only when the column is empty;
   *  - CIIU: `resolveCiiu` — the store (fiscal_data `ciiu` > `ciiu_code` >
   *    `stores.ciiu_code` > legacy `ica.ciiu_code`), then the organization;
   *  - rate: `resolveIcaRateForMunicipality` cascade.
   * Never throws for missing data: the status tells the caller what is pending.
   */
  async resolveStoreIcaContext(store_id: number): Promise<IcaStoreContext> {
    const store = await this.global_prisma.stores.findUnique({
      where: { id: store_id },
      select: {
        id: true,
        name: true,
        organization_id: true,
        municipality_code: true,
        ciiu_code: true,
      },
    });
    if (!store) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const [organization, store_settings, address] = await Promise.all([
      this.global_prisma.organizations.findUnique({
        where: { id: store.organization_id },
        select: { name: true, ciiu_code: true, fiscal_responsibilities: true },
      }),
      this.global_prisma.store_settings.findFirst({ where: { store_id } }),
      this.global_prisma.addresses.findFirst({
        where: { store_id, is_primary: true },
      }),
    ]);

    const store_data = store_settings?.settings as Record<string, any> | null;
    let settings = store_data;
    let org_data: Record<string, any> | null | undefined;
    const loadOrgData = async () => {
      if (org_data === undefined) {
        const org_settings =
          await this.global_prisma.organization_settings.findUnique({
            where: { organization_id: store.organization_id },
          });
        org_data = (org_settings?.settings as Record<string, any>) ?? null;
      }
      return org_data;
    };
    if (!settings?.fiscal_data) {
      const org = await loadOrgData();
      if (org?.fiscal_data) {
        settings = { ...(settings ?? {}), fiscal_data: org.fiscal_data };
      }
    }

    const { identity } = tryResolveTenantFiscalIdentity({
      nit: '',
      fiscal_data: settings?.fiscal_data ?? null,
      organization: organization
        ? {
            name: organization.name,
            fiscal_responsibilities: organization.fiscal_responsibilities,
          }
        : null,
      address: address
        ? {
            municipality_code: address.municipality_code,
            state_province: address.state_province,
            city: address.city,
            address_line1: address.address_line1,
          }
        : null,
    });

    const municipality_code =
      (store.municipality_code ? String(store.municipality_code).trim() : '') ||
      identity.municipality_code ||
      null;
    // C7d (r1 H6): una sola regla de lectura del CIIU (`resolveCiiu`); la
    // organización solo se consulta si la tienda no tiene ningún CIIU.
    const store_ciiu = resolveCiiu({
      fiscal_data: store_data?.fiscal_data,
      ciiu_code: store.ciiu_code,
      ica_ciiu_code: store_data?.ica?.ciiu_code,
    });
    const ciiu_code: string | null =
      store_ciiu ??
      resolveCiiu({
        fiscal_data: (await loadOrgData())?.fiscal_data,
        ciiu_code: organization?.ciiu_code,
        ica_ciiu_code: (await loadOrgData())?.ica?.ciiu_code,
      });

    const base = {
      store_id,
      store_name: store.name,
      municipality_code,
      ciiu_code,
    };

    const is_simple =
      isSimpleRegime(identity.tax_regime) ||
      identity.tax_responsibilities.some(
        (code) => String(code).trim().toUpperCase() === 'O-47',
      );
    if (is_simple) {
      return { ...base, status: 'SIMPLE_REGIME', rate: null, note: SIMPLE_REGIME_NOTE };
    }

    if (!municipality_code) {
      return {
        ...base,
        status: 'PENDING_MUNICIPALITY',
        rate: null,
        note: PENDING_MUNICIPALITY_NOTE,
      };
    }

    const rate = await this.resolveIcaRateForMunicipality(
      municipality_code,
      this.normalizeMunicipality(municipality_code),
      ciiu_code,
    );
    if (!rate) {
      return {
        ...base,
        status: 'RATE_NOT_CONFIGURED',
        rate: null,
        note: RATE_NOT_CONFIGURED_NOTE,
      };
    }

    return {
      ...base,
      status: 'RESOLVED',
      rate: {
        rate_per_mil: Number(rate.rate_per_mil),
        municipality_name: rate.municipality_name,
        municipality_code: rate.municipality_code,
        ciiu_code: rate.ciiu_code,
        ciiu_description: rate.ciiu_description,
      },
      note: null,
    };
  }

  /**
   * Resolves the ICA rate for the current store. Same source as the report.
   * - No municipality → ICA_STORE_NO_ADDRESS (422).
   * - SIMPLE regime → `status: 'SIMPLE_REGIME'` with a readable note, no figure.
   * - No configured rate → `null`.
   */
  async resolveStoreIcaRate(store_id?: number) {
    const context = RequestContextService.getContext();
    const resolved_store_id = store_id || context?.store_id;

    if (!resolved_store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const ica = await this.resolveStoreIcaContext(resolved_store_id);

    if (ica.status === 'PENDING_MUNICIPALITY') {
      throw new VendixHttpException(ErrorCodes.ICA_STORE_NO_ADDRESS);
    }
    if (ica.status === 'SIMPLE_REGIME') {
      return {
        status: ica.status,
        rate_per_mil: null,
        municipality_name: null,
        municipality_code: ica.municipality_code,
        ciiu_code: ica.ciiu_code,
        ciiu_description: null,
        note: ica.note,
      };
    }
    if (!ica.rate) {
      return null;
    }
    return { ...ica.rate, status: ica.status, note: null };
  }

  private normalizeMunicipality(code: string): string {
    return code.length >= 5 ? code.slice(0, 5) : code;
  }

  /**
   * Calculates ICA tax for a given amount and municipality.
   * Uses the same rate cascade as the report (and the declaration).
   */
  async calculateICA(
    amount: number,
    municipality_code: string,
    ciiu_code?: string,
  ) {
    const rate = await this.resolveIcaRateForMunicipality(
      municipality_code,
      this.normalizeMunicipality(municipality_code),
      ciiu_code ?? null,
    );

    if (!rate) {
      throw new VendixHttpException(ErrorCodes.ICA_RATE_NOT_FOUND);
    }

    const rate_per_mil = Number(rate.rate_per_mil);
    const tax_amount = amount * (rate_per_mil / 1000);

    return {
      rate_per_mil,
      tax_amount: Math.round(tax_amount * 100) / 100,
      municipality_name: rate.municipality_name,
      municipality_code: rate.municipality_code,
      ciiu_code: rate.ciiu_code,
    };
  }

  /**
   * Finds ICA municipal rates with optional filters, free-text search and
   * pagination.
   */
  async findAllRates(query: {
    municipality_code?: string;
    department_code?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const {
      municipality_code,
      department_code,
      search,
      page = 1,
      limit = 50,
    } = query;
    const skip = (page - 1) * limit;

    const where: any = {
      is_active: true,
    };

    if (municipality_code) {
      where.municipality_code = municipality_code;
    }

    if (department_code) {
      where.department_code = department_code;
    }

    const term = search?.trim();
    if (term) {
      where.OR = [
        { municipality_name: { contains: term, mode: 'insensitive' } },
        { department_name: { contains: term, mode: 'insensitive' } },
        { municipality_code: { contains: term } },
        { ciiu_code: { contains: term } },
      ];
    }

    const [data, total] = await Promise.all([
      this.global_prisma.ica_municipal_rates.findMany({
        where,
        skip,
        take: limit,
        orderBy: [
          { department_name: 'asc' },
          { municipality_name: 'asc' },
          { ciiu_code: 'asc' },
        ],
      }),
      this.global_prisma.ica_municipal_rates.count({ where }),
    ]);

    return {
      data: data.map((r) => ({
        ...r,
        rate_per_mil: Number(r.rate_per_mil),
      })),
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Generates an ICA tax report for a given period.
   * Period format: 'YYYY-BN' (bimonthly, N=1..6), 'YYYY-MM' (monthly, used for
   * the month KPI) or 'YYYY' (annual). Ranges are computed in UTC.
   *
   * Same source as `resolveStoreIcaRate` (and the declaration's rate cascade)
   * (`resolveStoreIcaContext`). ICA is self-assessed and never persisted as
   * `invoice_taxes`: the base is the sum of the store's `invoices.subtotal_amount`
   * (credit notes subtract; cancelled/voided/rejected are excluded).
   *
   * Non-resolved situations never invent a figure:
   *  - SIMPLE regime → `ica_not_applicable` + readable `note` (R5);
   *  - no municipality / no rate → warning `ICA_RATE_NOT_CONFIGURED`.
   * Consolidation across stores is done by `OrgIcaService.getIcaReport`.
   */
  async getIcaReport(period: string) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const date_range = this.parsePeriod(period);
    const warnings: IcaReportWarning[] = [];

    const ica = await this.resolveStoreIcaContext(store_id);

    const date_range_out = {
      start: date_range.start.toISOString(),
      end: date_range.end.toISOString(),
    };
    const empty_breakdown: Array<{
      municipality: string;
      municipality_code: string;
      base: number;
      ica_amount: number;
      rate_per_mil: number;
      invoice_count: number;
    }> = [];

    if (ica.status === 'SIMPLE_REGIME') {
      warnings.push({
        code: 'ICA_SIMPLE_REGIME',
        store_id,
        store_name: ica.store_name,
        municipality_code: ica.municipality_code,
      });
      return {
        period,
        date_range: date_range_out,
        total_base: 0,
        total_ica: 0,
        invoice_count: 0,
        breakdown: empty_breakdown,
        ica_not_applicable: true,
        note: ica.note,
        warnings,
      };
    }

    // No municipality or no configured rate → warning, no base, no row.
    if (ica.status !== 'RESOLVED' || !ica.rate || !ica.municipality_code) {
      warnings.push({
        code: 'ICA_RATE_NOT_CONFIGURED',
        store_id,
        store_name: ica.store_name,
        municipality_code: ica.municipality_code,
      });
      return {
        period,
        date_range: date_range_out,
        total_base: 0,
        total_ica: 0,
        invoice_count: 0,
        breakdown: empty_breakdown,
        ica_not_applicable: false,
        note: ica.note,
        warnings,
      };
    }

    const invoices = await this.store_prisma.invoices.findMany({
      where: {
        invoice_type: { in: ['sales_invoice', 'debit_note', 'credit_note'] },
        status: { notIn: ['cancelled', 'voided', 'rejected'] },
        issue_date: {
          gte: date_range.start,
          lt: date_range.end,
        },
      },
      select: {
        id: true,
        invoice_type: true,
        subtotal_amount: true,
      },
    });

    const rate_per_mil = Number(ica.rate.rate_per_mil || 0);
    const base = invoices.reduce((sum, invoice) => {
      const sign = invoice.invoice_type === 'credit_note' ? -1 : 1;
      return sum + Number(invoice.subtotal_amount || 0) * sign;
    }, 0);
    const ica_amount = (base * rate_per_mil) / 1000;

    const base_rounded = Math.round(base * 100) / 100;
    const ica_rounded = Math.round(ica_amount * 100) / 100;

    return {
      period,
      date_range: date_range_out,
      total_base: base_rounded,
      total_ica: ica_rounded,
      invoice_count: invoices.length,
      breakdown: [
        {
          municipality: ica.rate.municipality_name ?? '',
          municipality_code: ica.municipality_code,
          base: base_rounded,
          ica_amount: ica_rounded,
          rate_per_mil,
          invoice_count: invoices.length,
        },
      ],
      ica_not_applicable: false,
      note: null,
      warnings,
    };
  }

  /**
   * Resolves the applicable ICA rate for a municipality using the SAME cascade
   * as the official declaration (`calculateIca`): (municipality+CIIU) →
   * (municipality+NULL generic) → retry with the first 5 DANE/Divipola digits.
   * Returns `null` when no rate is configured — never invents one.
   */
  private async resolveIcaRateForMunicipality(
    municipality_code: string,
    municipality_normalized: string | null,
    ciiu_code: string | null,
  ) {
    const select = {
      rate_per_mil: true,
      municipality_code: true,
      municipality_name: true,
      ciiu_code: true,
      ciiu_description: true,
    };

    // 1) Match exacto (municipio + CIIU).
    let rate = ciiu_code
      ? await this.global_prisma.ica_municipal_rates.findFirst({
          where: { municipality_code, ciiu_code, is_active: true },
          orderBy: { effective_date: 'desc' },
          select,
        })
      : null;

    // 2) Fallback: tarifa genérica municipal (ciiu_code IS NULL).
    if (!rate) {
      rate = await this.global_prisma.ica_municipal_rates.findFirst({
        where: { municipality_code, ciiu_code: null, is_active: true },
        orderBy: { effective_date: 'desc' },
        select,
      });
    }

    // 3) Reintento con los primeros 5 dígitos DANE (Divipola) si difiere.
    if (
      !rate &&
      municipality_normalized &&
      municipality_normalized !== municipality_code
    ) {
      if (ciiu_code) {
        rate = await this.global_prisma.ica_municipal_rates.findFirst({
          where: {
            municipality_code: municipality_normalized,
            ciiu_code,
            is_active: true,
          },
          orderBy: { effective_date: 'desc' },
          select,
        });
      }
      if (!rate) {
        rate = await this.global_prisma.ica_municipal_rates.findFirst({
          where: {
            municipality_code: municipality_normalized,
            ciiu_code: null,
            is_active: true,
          },
          orderBy: { effective_date: 'desc' },
          select,
        });
      }
    }

    return rate;
  }

  /**
   * Parses a period string into a UTC date range [start, end).
   * Supports: 'YYYY-BN' (bimonthly), 'YYYY-MM' (monthly) or 'YYYY' (annual).
   * Quarterly periods are not an ICA periodicity and are rejected.
   */
  private parsePeriod(period: string): { start: Date; end: Date } {
    const bimonthly_match = period.match(/^(\d{4})-B([1-6])$/i);
    if (bimonthly_match) {
      const year = parseInt(bimonthly_match[1], 10);
      const bimester = parseInt(bimonthly_match[2], 10);
      const start_month = (bimester - 1) * 2;
      return {
        start: new Date(Date.UTC(year, start_month, 1)),
        end: new Date(Date.UTC(year, start_month + 2, 1)),
      };
    }

    const monthly_match = period.match(/^(\d{4})-(\d{2})$/);
    if (monthly_match) {
      const year = parseInt(monthly_match[1], 10);
      const month = parseInt(monthly_match[2], 10);
      if (month < 1 || month > 12) {
        throw new VendixHttpException(ErrorCodes.ICA_INVALID_PERIOD);
      }
      return {
        start: new Date(Date.UTC(year, month - 1, 1)),
        end: new Date(Date.UTC(year, month, 1)),
      };
    }

    const yearly_match = period.match(/^(\d{4})$/);
    if (yearly_match) {
      const year = parseInt(yearly_match[1], 10);
      return {
        start: new Date(Date.UTC(year, 0, 1)),
        end: new Date(Date.UTC(year + 1, 0, 1)),
      };
    }

    throw new VendixHttpException(ErrorCodes.ICA_INVALID_PERIOD);
  }
}
