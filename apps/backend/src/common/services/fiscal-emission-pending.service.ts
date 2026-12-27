import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { OnEvent } from '@nestjs/event-emitter';
import {
  FISCAL_DATA_UPDATED_EVENT,
  FiscalDataUpdatedEvent,
} from '../constants/fiscal-data-events';
import type { Cache } from 'cache-manager';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { FiscalStatusService } from './fiscal-status.service';
import { isDefaultTaxesStepSatisfied } from '../interfaces/fiscal-status.interface';
import { computeNitDv, onlyDigits } from '../utils/nit.util';

/**
 * F5 · S7 — one thing still missing for a fiscal process to work. The keys are
 * the ones the emission 403 of F2 uses (`dian.certificate`, …) so the wizard,
 * the module band, Operación fiscal and the 403 read the same list (DT-5).
 */
export type PendingFamily =
  | 'invoicing'
  | 'support_document'
  | 'pos'
  | 'payroll'
  | 'accounting';

export interface PendingItem {
  key: string;
  label: string;
  family: PendingFamily;
  /** `true` → nothing is sent to the DIAN until it is completed (Q6 = A). */
  blocks_emission: boolean;
  detail?: string;
  /** Frontend route that resolves it, never with ids (DT-68). */
  action_route: string;
  store_id?: number | null;
  /** R8: the store is named, never numbered. */
  store_name?: string | null;
}

export type EmissionPendingByFamily = Partial<Record<PendingFamily, PendingItem[]>>;

export interface EmissionPendingContext {
  organization_id: number;
  store_id?: number | null;
}

type EmissionPendingSources = Awaited<
  ReturnType<FiscalStatusService['readEmissionPendingSources']>
>;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const WIZARD = '/admin/fiscal/wizard';
const ACTIVATION = '/admin/invoicing/activation';

/** F5-R1 · cache TTL (r6 B6: pending items are never persisted). */
export const EMISSION_PENDING_TTL_MS = 60_000;

/**
 * F5-R1 (DT-5) · the single list of what is still missing, per family.
 *
 * It does not recompute anything on its own: it reads the activation wizard
 * sources (`FiscalStatusService.readEmissionPendingSources`, the same input of
 * `satisfied_steps`) and the active numbering resolutions, and turns the gaps
 * into {@link PendingItem}s. Cached 60 s per (organization, store) in Redis;
 * every write that changes the answer calls {@link invalidate}.
 */
@Injectable()
export class FiscalEmissionPendingService {
  private readonly logger = new Logger(FiscalEmissionPendingService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly fiscalStatus: FiscalStatusService,
    @Optional() @Inject(CACHE_MANAGER) private readonly cache?: Cache,
  ) {}

  /** Pending items of one family (F5-R1). */
  async emissionPending(
    ctx: EmissionPendingContext,
    family: PendingFamily,
  ): Promise<PendingItem[]> {
    const all = await this.all(ctx);
    return all[family] ?? [];
  }

  /** Every family at once, as `config-checklist` returns it (F5-R2). */
  async all(
    ctx: EmissionPendingContext,
    /** QUI-1396: sources the caller already reads, so they are not read again. */
    readSources?: () => Promise<EmissionPendingSources>,
  ): Promise<EmissionPendingByFamily> {
    const key = await this.cacheKey(ctx);
    if (key) {
      const hit = await this.safeGet<EmissionPendingByFamily>(key);
      if (hit) return hit;
    }
    const value = await this.compute(ctx, readSources);
    if (key) await this.safeSet(key, value);
    return value;
  }

  /**
   * F5-R3: what the merchant still has to complete after finishing the
   * assistant, for the areas just activated (flat, in family order). Drops the
   * cache first: finishing changes the answer (F5-R1).
   */
  async afterFinalize(
    ctx: EmissionPendingContext,
    areas: string[],
  ): Promise<PendingItem[]> {
    await this.invalidate(ctx.organization_id);
    const all = await this.all(ctx);
    const families: PendingFamily[] = (['invoicing', 'accounting', 'payroll'] as const).filter(
      (f) => areas.includes(f),
    );
    return families.flatMap((f) => all[f] ?? []);
  }

  /**
   * Drops every cached list of the organization (its stores included): a
   * certificate or resolution saved at organization level changes the answer
   * of every establishment.
   */
  async invalidate(organization_id: number): Promise<void> {
    if (!this.cache || !Number.isFinite(organization_id)) return;
    try {
      await this.cache.set(
        this.versionKey(organization_id),
        String(Date.now()),
        // The version outlives the entries it guards.
        24 * 60 * 60 * 1000,
      );
    } catch (error) {
      this.logger.warn(
        `emission pending invalidate failed (org=${organization_id}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * F5-R10: legal data saved (store or organization) and fiscal status
   * changes (step finished, assistant finished) change the pending list.
   */
  @OnEvent(FISCAL_DATA_UPDATED_EVENT)
  async onFiscalDataUpdated(event: FiscalDataUpdatedEvent): Promise<void> {
    await this.invalidate(event.organization_id);
  }

  @OnEvent('fiscal_status.changed')
  async onFiscalStatusChanged(event: { organization_id: number }): Promise<void> {
    await this.invalidate(event.organization_id);
  }

  private async compute(
    ctx: EmissionPendingContext,
    readSources = () => this.fiscalStatus.readEmissionPendingSources(ctx),
  ): Promise<EmissionPendingByFamily> {
    const sources = await readSources();
    const store_name = await this.storeName(sources.store_id);
    const invoicing: PendingItem[] = [];
    const accounting: PendingItem[] = [];
    const payroll: PendingItem[] = [];

    // ── Legal data (F5-R10): saved as typed, reported here. ──────────────
    const legal = sources.legal_data;
    const nit_raw = legal?.nit ?? null;
    if (!nit_raw || !String(nit_raw).trim()) {
      invoicing.push(this.item('legal_data.nit', 'NIT', 'invoicing', true, WIZARD, 'Falta el NIT'));
    } else if (!/^[\d.\s-]+$/.test(String(nit_raw))) {
      invoicing.push(
        this.item('legal_data.nit', 'NIT', 'invoicing', true, WIZARD, 'El NIT tiene caracteres no válidos'),
      );
    } else if (
      legal?.nit_dv &&
      (legal.nit_type ?? 'NIT') === 'NIT' &&
      computeNitDv(onlyDigits(String(nit_raw))) !== String(legal.nit_dv)
    ) {
      invoicing.push(
        this.item(
          'legal_data.nit_dv',
          'Dígito de verificación',
          'invoicing',
          true,
          WIZARD,
          'No coincide con el NIT según el cálculo de la DIAN',
        ),
      );
    }
    if (!legal?.fiscal_regime) {
      invoicing.push(
        this.item('legal_data.tax_regime', 'Régimen tributario', 'invoicing', true, WIZARD, 'Falta el régimen tributario'),
      );
    }
    if (sources.legal_data_missing.length > 0) {
      const names: Record<string, string> = {
        legal_name: 'razón social',
        municipality_code: 'municipio',
        department: 'departamento',
      };
      invoicing.push(
        this.item(
          'legal_data.identity',
          'Datos legales',
          'invoicing',
          true,
          WIZARD,
          `Falta: ${sources.legal_data_missing.map((m) => names[m] ?? m).join(', ')}`,
        ),
      );
    }
    if (sources.legal_data_withholding_agent === null) {
      invoicing.push(
        this.item(
          'legal_data.withholding_role',
          'Agente de retención',
          'invoicing',
          false,
          WIZARD,
          'Falta indicar si eres agente de retención',
        ),
      );
    }

    // ── DIAN (F5-R5): what the enablement still lacks. ───────────────────
    const dian = sources.dian_config;
    if (!dian || !dian.software_id) {
      invoicing.push(this.item('dian.software_id', 'Software ID', 'invoicing', true, ACTIVATION, 'Falta el Software ID'));
    } else if (!UUID_RE.test(dian.software_id)) {
      invoicing.push(
        this.item('dian.software_id', 'Software ID', 'invoicing', true, ACTIVATION, 'no tiene formato válido'),
      );
    }
    if (!dian?.has_software_pin) {
      invoicing.push(this.item('dian.pin', 'PIN del software', 'invoicing', true, ACTIVATION, 'Falta el PIN'));
    }
    const cert_expiry = dian?.certificate_expiry
      ? new Date(dian.certificate_expiry).getTime()
      : null;
    if (!dian?.has_certificate) {
      invoicing.push(this.item('dian.certificate', 'Certificado digital', 'invoicing', true, ACTIVATION));
    } else if (cert_expiry !== null && cert_expiry <= Date.now()) {
      invoicing.push(
        this.item('dian.certificate', 'Certificado digital', 'invoicing', true, ACTIVATION, 'Está vencido'),
      );
    }
    const live =
      dian?.environment === 'production' && dian?.enablement_status === 'enabled';
    if (!live) {
      const test_passed =
        dian?.enablement_status === 'test_set_passed' ||
        dian?.enablement_status === 'enabled';
      invoicing.push(
        test_passed
          ? this.item('dian.production', 'Paso a producción', 'invoicing', true, ACTIVATION)
          : this.item('dian.test_set', 'Set de pruebas DIAN', 'invoicing', true, ACTIVATION),
      );
    }

    // ── Numbering resolutions (F5-R6), per establishment when the NIT is the
    // organization's (R7, R8: the store is named). ───────────────────────
    invoicing.push(...(await this.resolutionPending(ctx.organization_id, sources)));

    // Same rule as the activation guard (H1): categories, or no sales tax
    // applies to the fiscal entity.
    if (!isDefaultTaxesStepSatisfied(sources.default_taxes)) {
      invoicing.push(this.item('taxes.default', 'Impuestos de venta', 'invoicing', false, '/admin/taxes'));
    }

    // ── Accounting and payroll: never block emission (DT-40). ────────────
    if (!sources.puc?.exists) {
      accounting.push(this.item('accounting.puc', 'Plan de cuentas', 'accounting', false, WIZARD));
    }
    if (!sources.accounting_period) {
      accounting.push(this.item('accounting.period', 'Período contable abierto', 'accounting', false, WIZARD));
    }
    if (!sources.accounting_mappings?.complete) {
      accounting.push(this.item('accounting.mappings', 'Mapeos contables', 'accounting', false, WIZARD));
    }
    if (!(sources.payroll_config?.has_minimal || sources.payroll_config?.enabled)) {
      payroll.push(this.item('payroll.config', 'Configuración de nómina', 'payroll', false, WIZARD));
    }

    const withStore = (items: PendingItem[]) =>
      items.map((i) =>
        i.store_id !== undefined || sources.store_id == null
          ? i
          : { ...i, store_id: sources.store_id, store_name },
      );
    return {
      invoicing: withStore(invoicing),
      accounting: withStore(accounting),
      payroll: withStore(payroll),
    };
  }

  private async resolutionPending(
    organization_id: number,
    sources: EmissionPendingSources,
  ): Promise<PendingItem[]> {
    const client = this.prisma.withoutScope();
    const label = 'Resolución de facturación';
    const route = '/admin/invoicing/resolutions';

    if (sources.fiscal_scope === 'ORGANIZATION' && sources.store_id == null) {
      const [stores, resolutions] = await Promise.all([
        client.stores.findMany({
          where: { organization_id, is_active: true },
          select: { id: true, name: true },
          orderBy: { id: 'asc' },
        }),
        client.invoice_resolutions.findMany({
          where: {
            organization_id,
            is_active: true,
            document_type: 'sales_invoice',
          },
          select: { store_id: true },
        }),
      ]);
      if (resolutions.some((r) => r.store_id == null)) return [];
      const covered = new Set(resolutions.map((r) => r.store_id));
      if (stores.length === 0) {
        return resolutions.length > 0
          ? []
          : [this.item('resolution.invoice', label, 'invoicing', true, route)];
      }
      return stores
        .filter((s) => !covered.has(s.id))
        .map((s) => ({
          ...this.item('resolution.invoice', label, 'invoicing', true, route),
          store_id: s.id,
          store_name: s.name,
        }));
    }

    const count = await client.invoice_resolutions.count({
      where: {
        organization_id,
        is_active: true,
        document_type: 'sales_invoice',
        ...(sources.store_id != null
          ? { OR: [{ store_id: sources.store_id }, { store_id: null }] }
          : {}),
      },
    });
    return count > 0
      ? []
      : [this.item('resolution.invoice', label, 'invoicing', true, route)];
  }

  private item(
    key: string,
    label: string,
    family: PendingFamily,
    blocks_emission: boolean,
    action_route: string,
    detail?: string,
  ): PendingItem {
    return { key, label, family, blocks_emission, action_route, ...(detail && { detail }) };
  }

  private async storeName(store_id: number | null): Promise<string | null> {
    if (store_id == null) return null;
    const row = await this.prisma
      .withoutScope()
      .stores.findUnique({ where: { id: store_id }, select: { name: true } });
    return row?.name ?? null;
  }

  private versionKey(organization_id: number): string {
    return `fiscal:emission_pending:ver:${organization_id}`;
  }

  private async cacheKey(ctx: EmissionPendingContext): Promise<string | null> {
    if (!this.cache) return null;
    const version = (await this.safeGet<string>(this.versionKey(ctx.organization_id))) ?? '0';
    return `fiscal:emission_pending:v1:${ctx.organization_id}:${ctx.store_id ?? 'org'}:${version}`;
  }

  private async safeGet<T>(key: string): Promise<T | null> {
    try {
      return ((await this.cache?.get<T>(key)) ?? null) as T | null;
    } catch {
      return null;
    }
  }

  private async safeSet(key: string, value: unknown): Promise<void> {
    try {
      await this.cache?.set(key, value, EMISSION_PENDING_TTL_MS);
    } catch {
      /* the cache is an optimization; a miss recomputes */
    }
  }
}
