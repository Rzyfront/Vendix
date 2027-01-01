import {
  Inject,
  Injectable,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { readLoyaltyPlatform } from '../../loyalty/settings/loyalty-platform';

export { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../common/services/data/default-account-mappings.data';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  MAPPING_BALANCE_GROUPS,
  canonicalMappingKey,
  mappingBalanceGroup,
  mappingKeysForOrganization,
} from '../../../../common/services/data/default-account-mappings.data';
import {
  decideMappingAccount,
  equivalentPrefix,
  mappingAllowedPrefixes,
  mappingExpectedMeaning,
  MappingDecision,
  MappingOrigin,
  MappingSource,
  userAccountMismatch,
} from './account-mapping-resolver';
import {
  matchMeaning,
  namesMatch,
  SUSPENSE_ACCOUNT,
} from '../../../../common/services/data/system-account-meanings.data';
import {
  INDUSTRY_ACCOUNT_PRESETS,
  PresetIndustry,
  industryMappingProposal,
  pickPresetIndustry,
} from '../../../../common/services/data/industry-account-presets.data';
import {
  decideManyInPlan,
  loadPlanAccounts,
  PLAN_ACCOUNT_SELECT,
  PlanAccount,
  PlanClient,
  toPlanAccountMap,
} from './account-mapping-plan';

export {
  PLAN_ACCOUNT_SELECT,
  toPlanAccountMap,
} from './account-mapping-plan';
export type { PlanAccount } from './account-mapping-plan';

/**
 * Human label for the *event* half of a mapping key (everything before the
 * account role). `DEFAULT_ACCOUNT_MAPPINGS[key].description` already names the
 * account role, so `label = MAPPING_EVENT_LABELS[event] + ' · ' + description`
 * reproduces the label format the frontend used to hardcode.
 *
 * Adding a mapping key with a new event prefix only requires one entry here;
 * anything missing degrades to the raw prefix instead of breaking the catalog.
 */
/**
 * Status of a Mapeos row = the decision of the single resolver
 * (`account-mapping-resolver.ts`), the same one the engine applies:
 * - `ok`: the engine posts to the configured account.
 * - `equivalent`: the configured system code means something else in this
 *   plan; the engine posts to the single equivalent (`effective_account_*`).
 * - `meaning_mismatch`: the system code means something else and there is
 *   no single equivalent; the engine posts to «Partidas por Clasificar».
 * - `missing` / `inactive` / `not_postable`: the configured account cannot
 *   take movements (user rows or system codes); the engine also posts to
 *   «Partidas por Clasificar» (P1 = B) until the merchant picks another.
 */
export type MappingAccountStatus =
  | 'ok'
  | 'equivalent'
  | 'meaning_mismatch'
  | 'missing'
  | 'inactive'
  | 'not_postable';

export function mappingAccountStatus(
  account?: { is_active: boolean; accepts_entries: boolean } | null,
): MappingAccountStatus {
  if (!account) return 'missing';
  if (!account.is_active) return 'inactive';
  if (!account.accepts_entries) return 'not_postable';
  return 'ok';
}

/** Status shown on Mapeos for a resolver decision. */
export function decisionStatus(decision: MappingDecision): MappingAccountStatus {
  if (decision.status === 'ok') return 'ok';
  if (decision.status === 'equivalent') return 'equivalent';
  if (
    decision.reason === 'missing' ||
    decision.reason === 'inactive' ||
    decision.reason === 'not_postable'
  ) {
    return decision.reason;
  }
  return 'meaning_mismatch';
}

export interface ConfiguredMapping {
  account_code: string;
  account_id?: number;
  source: MappingSource;
  origin: MappingOrigin;
}

export interface ResolvedMapping extends Omit<ConfiguredMapping, 'account_code'> {
  status: MappingDecision['status'];
  /** Account the engine uses; null = suspense («Partidas por Clasificar»). */
  account_code: string | null;
  account_name: string | null;
  configured_code: string;
  reason?: string;
  reason_text?: string;
}


/** Meaning of the suspense account «Partidas por Clasificar» (D7). */
/**
 * r8 H4 — parents that may hold the suspense account: 2895 «Diversos», and
 * 2890 when the imported plan uses 2895 for something else (2890 is free in
 * the Decreto 2650). Accepted names of an existing parent.
 */
const SUSPENSE_PARENT_CODES = [SUSPENSE_ACCOUNT.parent_code, '2890'] as const;
const SUSPENSE_PARENT_NAMES = [SUSPENSE_ACCOUNT.parent_name, 'Otros'];
/** Auxiliary codes tried under one parent: XXXX90, XXXX80, XXXX70. */
function suspenseCodesUnder(parent_code: string): string[] {
  return [SUSPENSE_ACCOUNT.code, ...SUSPENSE_ACCOUNT.alternative_codes].map(
    (code) => `${parent_code}${code.slice(4)}`,
  );
}

const SUSPENSE_MEANING = {
  code: SUSPENSE_ACCOUNT.code,
  names: [SUSPENSE_ACCOUNT.name],
  account_type: SUSPENSE_ACCOUNT.account_type,
  nature: SUSPENSE_ACCOUNT.nature,
};


const NATURE_LABELS: Record<string, string> = {
  debit: 'débito',
  credit: 'crédito',
};

const ACCOUNT_TYPE_LABELS: Record<string, string> = {
  asset: 'activo',
  liability: 'pasivo',
  equity: 'patrimonio',
  revenue: 'ingreso',
  expense: 'gasto o costo',
};

/**
 * D6 (r4 H3, r14 H3) — one rule for every Mapeos (store, organization,
 * platform): the person may pick any name, but the account must be of the
 * accounting type and nature the concept expects (CONTRATO-CONTABLE §2).
 * Returns the reason (without the concept) or null when it fits.
 */
export function mappingAccountTypeProblem(
  mapping_key: string,
  account: {
    code: string;
    name: string;
    account_type?: string | null;
    nature?: string | null;
  },
): string | null {
  const expected = mappingExpectedMeaning(mapping_key);
  const mismatch = userAccountMismatch(mapping_key, account);
  if (!expected || !mismatch) return null;
  if (mismatch === 'type') {
    return `la cuenta ${account.code} ${account.name} es de tipo ${ACCOUNT_TYPE_LABELS[account.account_type ?? ''] ?? account.account_type} y este concepto necesita una cuenta de ${ACCOUNT_TYPE_LABELS[expected.account_type]}`;
  }
  return `la cuenta ${account.code} ${account.name} tiene naturaleza ${NATURE_LABELS[account.nature ?? ''] ?? account.nature} y este concepto necesita una cuenta de naturaleza ${NATURE_LABELS[expected.nature]}`;
}

/** «Evento · rol» label of a mapping key, as shown on Mapeos. */
export function mappingConceptLabel(key: string): string {
  const def = DEFAULT_ACCOUNT_MAPPINGS[key];
  if (!def) return key;
  const { event } = splitMappingKey(key);
  return `${MAPPING_EVENT_LABELS[event] ?? event} · ${def.description}`;
}

export const MAPPING_EVENT_LABELS: Record<string, string> = {
  'ap.payment': 'Pago de CxP',
  'ap.write_off': 'Castigo de CxP',
  'ar.write_off': 'Castigo de cartera (CxC)',
  'cash_register.closed': 'Cierre de caja',
  'cash_register.movement': 'Movimiento de caja',
  'cash_register.opened': 'Apertura de caja',
  'commission.calculated': 'Comisión calculada',
  'credit_note.accepted': 'Nota crédito aceptada',
  'credit_sale.created': 'Venta a crédito',
  'depreciation.monthly': 'Depreciación mensual',
  'dispatch_note.delivered': 'Remisión entregada',
  'dispatch_note.received': 'Remisión recibida',
  'dispatch_note.return': 'Remisión devuelta',
  'dispatch_route.closed': 'Cierre de planilla de ruta',
  'dispatch_route.settlement': 'Cuadre de planilla de ruta',
  'disposal.fixed_asset': 'Baja de activo fijo',
  'expense.approved': 'Gasto aprobado',
  'expense.cancelled': 'Gasto cancelado',
  'expense.paid': 'Gasto pagado',
  'expense.refunded': 'Gasto reembolsado',
  'intercompany_transfer.received': 'Transferencia intercompany recibida',
  'intercompany_transfer.shipped': 'Transferencia intercompany enviada',
  'installment_payment.received': 'Abono a cuota de crédito',
  'inventory.adjusted': 'Ajuste de inventario',
  'inventory.initial_load': 'Carga inicial de inventario',
  'invoice.validated': 'Factura validada',
  'kitchen.fired': 'Fired a cocina',
  'layaway.cancelled': 'Plan separe cancelado',
  'layaway.completed': 'Plan separe completado',
  'layaway.payment': 'Pago plan separe',
  'loyalty.credit_granted': 'Premio de la tarjeta de sellos',
  'lodging.folio_payment': 'Pago de folio hotelero',
  'lodging.folio_settlement': 'Cruce de anticipos de factura de folio hotelero',
  'lodging.folio_sale': 'Venta de folio hotelero sin factura electrónica',
  'lodging.folio_sale_settlement': 'Cruce de anticipos de venta de folio hotelero',
  'lodging.deposit': 'Depósito de reserva hotelera',
  'lodging.deposit_retained': 'Penalidad retenida del depósito',
  service_deposit: 'Anticipo de estación',
  'service_deposit.received': 'Anticipo de estación recibido',
  'service_deposit.refunded': 'Anticipo de estación devuelto',
  'lodging.reservation_payment_retained': 'Penalidad retenida del pago en línea',
  opening_balance: 'Saldos y cartera de apertura',
  'order.completed': 'Orden completada',
  'order_item.prepared_waste': 'Merma de plato preparado',
  'order_item.prepared_reuse': 'Reuso de insumos de plato preparado',
  'order_item.prepared_disposition': 'Reclasificación de plato preparado',
  'order_item.prepared_disposition_partial': 'Reclasificación de unidades canceladas de un plato',
  'payment.received': 'Pago recibido',
  'payroll.approved': 'Nómina aprobada',
  'payroll.paid': 'Nómina pagada',
  'production.completed': 'Producción completada',
  'purchase.vat_recognized': 'IVA descontable de compra (POP)',
  'purchase_order.payment': 'Pago orden de compra',
  'purchase_order.received': 'Orden de compra recibida',
  'refund.completed': 'Reembolso completado',
  saas_bad_debt: 'Cartera incobrable SaaS',
  saas_partner_payout: 'Pago comisión partner SaaS',
  saas_refund: 'Reembolso suscripción SaaS',
  saas_revenue: 'Ingreso suscripción SaaS',
  saas_subscription_expense: 'Gasto suscripción SaaS',
  'settlement.approved': 'Liquidación aprobada',
  'settlement.paid': 'Liquidación pagada',
  'stock_transfer.completed': 'Transferencia de stock',
  'support_document.accepted': 'Documento soporte aceptado',
  'vat.declaration': 'Declaración de IVA',
  'wallet.debit': 'Uso de wallet',
  'wallet.topup': 'Recarga de wallet',
  'withholding.applied': 'Retención aplicada',
  'withholding.late_absorbed': 'Retención tardía asumida',
  'withholding.practiced': 'Retención practicada',
  'withholding.self': 'Autorretención',
  'withholding.suffered': 'Retención sufrida',
};

/** One row of the mapping-key catalog served to the frontend. */
export interface MappingKeyCatalogEntry {
  key: string;
  label: string;
  /** Event half of the key (`invoice.validated`), for grouping in the UI. */
  event: string;
  /** Account role half of the key (`accounts_receivable`). */
  role: string;
  /** PUC code the default cascade falls back to. */
  default_code: string;
  /** Raw account description from `DEFAULT_ACCOUNT_MAPPINGS`. */
  description: string;
  /** Accounting type the account of this key must have (null = unknown). */
  account_type: string | null;
  /** PUC classes an account picker may offer for this key (empty = any). */
  allowed_prefixes: string[];
}

/** Splits `invoice.validated.accounts_receivable` into event + role. */
function splitMappingKey(key: string): { event: string; role: string } {
  const parts = key.split('.');
  if (parts.length >= 3) {
    return { event: parts.slice(0, 2).join('.'), role: parts.slice(2).join('.') };
  }
  return { event: parts[0], role: parts.slice(1).join('.') };
}

/**
 * Canonical catalog of every mapping key the accounting engine understands.
 *
 * This is the single source of truth. The frontend used to re-declare a
 * partial copy of it (and drifted: 234 keys here vs 179 there), so it is now
 * exposed over HTTP instead of being duplicated.
 */
export function buildMappingKeyCatalog(
  is_platform = false,
  with_loyalty = false,
): MappingKeyCatalogEntry[] {
  // L11/L12: the same key set Mapeos and the fiscal coverage use.
  return mappingKeysForOrganization(is_platform, with_loyalty).map((key) => {
    const def = DEFAULT_ACCOUNT_MAPPINGS[key];
    const { event, role } = splitMappingKey(key);
    const eventLabel = MAPPING_EVENT_LABELS[event] ?? event;
    return {
      key,
      label: `${eventLabel} · ${def.description}`,
      event,
      role,
      default_code: def.code,
      description: def.description,
      account_type: mappingExpectedMeaning(key)?.account_type ?? null,
      allowed_prefixes: mappingAllowedPrefixes(key),
    };
  });
}

@Injectable()
export class AccountMappingService {
  private readonly logger = new Logger(AccountMappingService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly fiscalScopeService: FiscalScopeService,
  ) {}

  /** Whether the organization is the platform's own (`organizations.is_platform`). */
  private async isPlatformOrganization(org_id: number): Promise<boolean> {
    const organization = await this.prisma.withoutScope().organizations.findUnique({
      where: { id: org_id },
      select: { is_platform: true },
    });
    return organization?.is_platform === true;
  }

  /** QUI-1492 — Vendix offers the loyalty card to a store of this organization. */
  private async hasLoyalty(org_id: number): Promise<boolean> {
    const db = this.prisma.withoutScope();
    const { enabled, all_stores, stores } = await readLoyaltyPlatform(db);
    if (!enabled || all_stores) return enabled;
    return (await db.stores.count({ where: { organization_id: org_id, id: { in: stores } } })) > 0;
  }

  /** `/keys`: the catalog of the keys that apply to this organization. */
  async getMappingKeyCatalog(org_id: number): Promise<MappingKeyCatalogEntry[]> {
    return buildMappingKeyCatalog(
      await this.isPlatformOrganization(org_id),
      await this.hasLoyalty(org_id),
    );
  }

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  private async invalidateCache(
    org_id: number,
    store_id?: number,
  ): Promise<void> {
    const pattern = `acctmap:${org_id}:${store_id || 'org'}:*`;
    const keys = await this.redis.keys(pattern);
    if (keys.length > 0) {
      await this.redis.del(...keys);
    }
    if (store_id) {
      const orgKeys = await this.redis.keys(`acctmap:${org_id}:org:*`);
      if (orgKeys.length > 0) {
        await this.redis.del(...orgKeys);
      }
    }
  }

  private async resolveEffectiveMappingStoreId(
    org_id: number,
    store_id?: number,
  ): Promise<number | undefined> {
    const fiscalScope =
      await this.fiscalScopeService.requireFiscalScope(org_id);
    if (fiscalScope === 'ORGANIZATION') {
      return undefined;
    }

    const contextStoreId = RequestContextService.getStoreId();
    const requestedStoreId = store_id ?? contextStoreId;
    if (requestedStoreId) {
      const store = await this.prisma.withoutScope().stores.findFirst({
        where: {
          id: requestedStoreId,
          organization_id: org_id,
          is_active: true,
        },
        select: { id: true },
      });
      if (!store) {
        throw new BadRequestException(
          'La tienda elegida no pertenece a esta organización.',
        );
      }
      return store.id;
    }

    const stores = await this.prisma.withoutScope().stores.findMany({
      where: { organization_id: org_id, is_active: true },
      select: { id: true },
      take: 2,
    });
    if (stores.length === 1) return stores[0].id;

    throw new BadRequestException(
      'Elige la tienda: con contabilidad por tienda, los mapeos se configuran para cada una.',
    );
  }

  /**
   * C3 — accounts the setup wizard proposes for this store's type of
   * business: the system defaults plus the operating revenue and cost of
   * sales of its industry (restaurant 414010/614010, hotel 414005/614005…).
   * Only accounts that exist in the store's PUC as active auxiliaries are
   * proposed; nothing is saved here — the wizard shows the proposal and the
   * merchant reviews it and saves through `bulkUpsertMappings`.
   */
  async getIndustrySuggestions(
    org_id: number,
    store_id?: number,
  ): Promise<{
    industry: PresetIndustry;
    industry_label: string;
    /** Set when the proposal had to fall back to the general accounts. */
    notice?: string;
    items: Array<{
      mapping_key: string;
      account_code: string;
      account_id: number;
      account_name: string;
      differs_from_default: boolean;
      /** Set when the account is the plan's equivalent of this system code. */
      equivalent_of?: string;
    }>;
    /** Concepts whose proposed code does not mean them in this plan. */
    requires_choice: Array<{
      mapping_key: string;
      proposed_code: string;
      reason_text: string;
    }>;
  }> {
    const base_client = this.prisma.withoutScope();
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );
    let industry: PresetIndustry;
    let notice: string | undefined;
    if (effective_store_id) {
      // Per-store mappings: the industry of that store.
      const store = await base_client.stores.findFirst({
        where: { organization_id: org_id, is_active: true, id: effective_store_id },
        select: { industries: true },
      });
      industry = pickPresetIndustry(store?.industries as string[] | undefined);
    } else {
      // H10 — organization-wide mappings apply to EVERY store: the industry
      // is only proposed when all active stores agree; otherwise the general
      // accounts (retail = system defaults) and a notice, never the industry
      // of whichever store happens to be the oldest.
      const stores = await base_client.stores.findMany({
        where: { organization_id: org_id, is_active: true },
        select: { industries: true },
      });
      const picked = new Set(
        stores.map((s: { industries?: unknown }) =>
          pickPresetIndustry(s.industries as string[] | undefined),
        ),
      );
      if (picked.size === 1) {
        industry = [...picked][0];
      } else {
        industry = 'retail';
        if (picked.size > 1) {
          notice =
            'Las tiendas de la organización tienen tipos de negocio distintos y comparten los mismos mapeos: se proponen las cuentas generales de ingresos y costo de ventas.';
        }
      }
    }
    const proposal = industryMappingProposal(industry);

    const entity = await this.fiscalScopeService.resolveAccountingEntityForFiscal({
      organization_id: org_id,
      store_id: effective_store_id ?? null,
    });
    // S6 / r11 H1, H8 — the proposal goes through the resolver: a proposed
    // code that means something else in this plan is replaced by its single
    // equivalent, or left out as «requires your choice» (never applied).
    // L11/L12: only the keys that apply to this organization (same set as
    // Mapeos and the coverage), never `saas_*` or hidden keys.
    const applicable = new Set(
      mappingKeysForOrganization(await this.isPlatformOrganization(org_id)),
    );
    const entries = Object.entries(proposal).filter(([key]) => applicable.has(key));
    const { decisions } = await this.decideManyInPlan(
      org_id,
      entity.id,
      entries.map(([mapping_key, code]) => ({ mapping_key, code, origin: 'system' as const })),
    );

    const items: Array<{
      mapping_key: string;
      account_code: string;
      account_id: number;
      account_name: string;
      differs_from_default: boolean;
      equivalent_of?: string;
    }> = [];
    const requires_choice: Array<{
      mapping_key: string;
      proposed_code: string;
      reason_text: string;
    }> = [];
    // Keys whose CURRENT configuration (stored row or system default) already
    // resolves to an account the engine posts to are never «requires choice»:
    // the merchant configured them right and nothing goes to the suspense.
    const stored_rows = await base_client.accounting_account_mappings.findMany({
      where: {
        organization_id: org_id,
        store_id: effective_store_id ?? null,
        is_active: true,
      },
      select: { mapping_key: true, origin: true, account: { select: { code: true } } },
    });
    const stored_by_key = new Map<
      string,
      { code: string; origin: MappingOrigin }
    >(
      stored_rows.map(
        (r: { mapping_key: string; origin: string; account: { code: string } }) => [
          r.mapping_key,
          {
            code: r.account.code,
            origin: (r.origin === 'system' ? 'system' : 'user') as MappingOrigin,
          },
        ],
      ),
    );
    const current_items = entries.map(([mapping_key]) => {
      const stored = stored_by_key.get(mapping_key);
      return {
        mapping_key,
        code: stored?.code ?? DEFAULT_ACCOUNT_MAPPINGS[mapping_key]?.code ?? '',
        origin: stored?.origin ?? ('system' as MappingOrigin),
      };
    });
    const { decisions: current } = await this.decideManyInPlan(
      org_id,
      entity.id,
      current_items,
    );
    const configured_ok = new Set(
      current_items
        .filter((_, i) => current[i].account && current[i].status !== 'meaning_mismatch')
        .map((c) => c.mapping_key),
    );

    entries.forEach(([mapping_key, code], i) => {
      const decision = decisions[i];
      // Same scope as the save path (`assertAccountsUsableForMapping`): the
      // accounts of this accounting entity plus legacy organization-wide ones
      // without entity (the plan already prefers the entity's own account).
      if (
        decision.account &&
        decision.status !== 'meaning_mismatch' &&
        (decision.account.accounting_entity_id === entity.id ||
          decision.account.accounting_entity_id == null)
      ) {
        items.push({
          mapping_key,
          account_code: decision.account.code,
          account_id: decision.account.id as number,
          account_name: decision.account.name,
          differs_from_default:
            DEFAULT_ACCOUNT_MAPPINGS[mapping_key]?.code !== decision.account.code,
          ...(decision.status === 'equivalent' && { equivalent_of: code }),
        });
      } else if (!configured_ok.has(mapping_key)) {
        requires_choice.push({
          mapping_key,
          proposed_code: code,
          reason_text: decision.reason_text ?? `la cuenta ${code} no se puede usar`,
        });
      }
    });

    // The proposal only uses accounts the save path accepts (see
    // assertAccountsUsableForMapping). When the chart has none of them, say so
    // instead of showing nothing.
    if (items.length === 0) {
      notice = [
        notice,
        'El plan de cuentas de esta contabilidad no tiene las subcuentas auxiliares que se proponen. Créelas o importe el PUC en Contabilidad → Plan de cuentas y vuelva a este paso; mientras tanto puede elegir las cuentas a mano.',
      ]
        .filter(Boolean)
        .join(' ');
    }

    return {
      industry,
      industry_label: INDUSTRY_ACCOUNT_PRESETS[industry].label,
      ...(notice && { notice }),
      items,
      requires_choice,
    };
  }

  /**
   * Configured row of a mapping key with cascade resolution (store override,
   * organization base, system default) and its origin. PRIVATE on purpose:
   * nobody may use a code without the meaning decision (`resolve` for readers,
   * `resolveForPosting` + `createAutoEntry` for the engine). Pinned by
   * `account-mapping.architecture.spec.ts`.
   */
  private async getMappingRow(
    org_id: number,
    mapping_key: string,
    store_id?: number,
  ): Promise<ConfiguredMapping | null> {
    // One balance, one account: a key of a balance group (receivables,
    // payables) reads the canonical key's row in the same scope.
    mapping_key = canonicalMappingKey(mapping_key);
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );
    return this.readMappingRow(org_id, mapping_key, effective_store_id);
  }

  /** Row of a mapping key in one scope (a store, or the organization). */
  private async readMappingRow(
    org_id: number,
    mapping_key: string,
    effective_store_id?: number | null,
  ): Promise<ConfiguredMapping | null> {
    const cacheKey = `acctmap:${org_id}:${effective_store_id || 'org'}:v2:${mapping_key}`;
    const cached = await this.cache.get<ConfiguredMapping>(cacheKey);
    if (cached) return cached;

    const base_client = this.prisma.withoutScope();
    let result: ConfiguredMapping | null = null;

    // Store override (fiscal STORE) or organization base (fiscal ORGANIZATION).
    const row = await base_client.accounting_account_mappings.findFirst({
      where: {
        organization_id: org_id,
        store_id: effective_store_id ?? null,
        mapping_key,
        is_active: true,
      },
      select: {
        origin: true,
        account: { select: { id: true, code: true } },
      },
    });
    if (row) {
      result = {
        account_code: row.account.code,
        account_id: row.account.id,
        source: effective_store_id ? 'store' : 'organization',
        origin: row.origin === 'system' ? 'system' : 'user',
      };
    }

    if (!result) {
      const default_mapping = DEFAULT_ACCOUNT_MAPPINGS[mapping_key];
      if (!default_mapping) {
        this.logger.debug(`Mapping key '${mapping_key}' not found, skipping`);
        return null;
      }
      result = {
        account_code: default_mapping.code,
        source: 'default',
        origin: 'system',
      };
    }

    await this.cache.set(cacheKey, result, 300_000);
    return result;
  }

  /**
   * Engine entry point: the configured code and its origin. The meaning
   * decision runs in `AutoEntryService.createAutoEntry` (where the plan of the
   * entry's accounting entity is already loaded) with the same
   * `decideMappingAccount`, so every posted mapping line is validated.
   */
  async resolveForPosting(
    org_id: number,
    mapping_key: string,
    store_id?: number,
  ): Promise<ConfiguredMapping | null> {
    return this.getMappingRow(org_id, mapping_key, store_id);
  }

  /**
   * QUI-1451 — engine entry point for a book that is no longer the current one
   * (a store's, or the organization's when `store_id` is null): the account
   * chosen FOR THAT BOOK, or the system default, never the current book's, so
   * the balance is settled where it sits.
   */
  async resolveForPreviousBook(
    org_id: number,
    mapping_key: string,
    store_id: number | null,
  ): Promise<ConfiguredMapping | null> {
    return this.readMappingRow(org_id, canonicalMappingKey(mapping_key), store_id);
  }

  /**
   * Key selection only (payroll cost-center variant vs «Gastos de Personal»):
   * the saved row of a key in the engine's scope, or the system default, with
   * its origin and source. No meaning decision and never used to post: the
   * line itself is built afterwards through `resolveForPosting`.
   */
  async configuredMapping(
    org_id: number,
    mapping_key: string,
    store_id?: number,
  ): Promise<ConfiguredMapping | null> {
    return this.getMappingRow(org_id, mapping_key, store_id);
  }

  /**
   * Reader entry point (VAT settlement, provisions, AI tools, wizard,
   * withholding concepts): the account the engine would post to for this key
   * in the given accounting entity, after the meaning decision. `account_code`
   * is null when the configured code does not mean the concept and the plan
   * has no single equivalent (the engine would use the suspense account).
   */
  async resolve(params: {
    organization_id: number;
    mapping_key: string;
    store_id?: number;
    accounting_entity_id?: number | null;
  }): Promise<ResolvedMapping | null> {
    const configured = await this.getMappingRow(
      params.organization_id,
      params.mapping_key,
      params.store_id,
    );
    if (!configured) return null;
    let entity_id = params.accounting_entity_id ?? null;
    if (entity_id == null) {
      try {
        const entity =
          await this.fiscalScopeService.resolveAccountingEntityForFiscal({
            organization_id: params.organization_id,
            store_id: params.store_id ?? null,
          });
        entity_id = entity?.id ?? null;
      } catch {
        entity_id = null;
      }
    }
    const decision = await this.decideInPlan(
      params.organization_id,
      entity_id,
      params.mapping_key,
      configured.account_code,
      configured.origin,
    );
    return {
      ...configured,
      status: decision.status,
      account_code: decision.account?.code ?? null,
      configured_code: configured.account_code,
      account_name: decision.account?.name ?? null,
      ...(decision.reason && { reason: decision.reason }),
      ...(decision.reason_text && { reason_text: decision.reason_text }),
    };
  }

  /**
   * Loads what `decideMappingAccount` needs from the plan of one accounting
   * entity (legacy organization-wide accounts without entity included, the
   * entity's own account wins) and decides.
   */
  async decideInPlan(
    organization_id: number,
    accounting_entity_id: number | null,
    mapping_key: string,
    code: string,
    origin: MappingOrigin,
  ): Promise<MappingDecision<PlanAccount>> {
    const accounts = await this.loadPlanAccounts(
      organization_id,
      accounting_entity_id,
      { codes: [code] },
    );
    const account = accounts.get(code) ?? null;
    const first = decideMappingAccount({ mapping_key, code, origin, account });
    if (first.status === 'ok' || origin === 'user') return first;
    const prefix = equivalentPrefix(mapping_key, code);
    if (!prefix) return first;
    const candidates = await this.loadPlanAccounts(
      organization_id,
      accounting_entity_id,
      { prefix },
    );
    return decideMappingAccount({
      mapping_key,
      code,
      origin,
      account,
      candidates: [...candidates.values()],
    });
  }

  /**
   * Plan accounts (with parent name) by code list or 4-digit prefix. Entity
   * accounts win over legacy organization-wide ones with the same code.
   */
  loadPlanAccounts(
    organization_id: number,
    accounting_entity_id: number | null,
    filter: { codes?: string[]; prefix?: string },
  ): Promise<Map<string, PlanAccount>> {
    return loadPlanAccounts(
      this.prisma.withoutScope(),
      organization_id,
      accounting_entity_id,
      filter,
    );
  }

  /**
   * The resolver decision for many (key, code, origin) at once against one
   * plan (`decideManyInPlan` of `account-mapping-plan.ts`, also used by the
   * fiscal status). Used by the Mapeos screen and the wizard proposal.
   */
  decideManyInPlan(
    organization_id: number,
    accounting_entity_id: number | null,
    items: ReadonlyArray<{ mapping_key: string; code: string; origin: MappingOrigin }>,
  ): Promise<{ plan: Map<string, PlanAccount>; decisions: MappingDecision<PlanAccount>[] }> {
    return decideManyInPlan(
      this.prisma.withoutScope(),
      organization_id,
      accounting_entity_id,
      items,
    );
  }

  /**
   * Read-only part of `ensureSuspenseAccount`: what the plan of one
   * accounting entity offers for the suspense account. `existing` = an active
   * postable liability meaning «Partidas por Clasificar» (any code of class
   * 2); else the chain to create, each link reused when present:
   * class 2 (liability grouping) → 28 → 2895 «Diversos» (or 2890 when 2895
   * means something else) → first free code of that parent.
   *
   * r8 H4 (Rafael P9: «la transitoria existe/se crea en todos los planes,
   * incluidos los importados»): a plan imported without 28 gets 28 «Otros
   * Pasivos» under its class 2, and a 28 named otherwise («Pasivos diversos»)
   * is accepted when it is a liability grouping. null only when the plan has
   * no liability class 2, or its 28 / both parents are postable or of another
   * type (not a PUC structure): the entry then goes to the pending tray.
   */
  private async suspensePlan(
    db: PlanClient,
    organization_id: number,
    accounting_entity_id: number,
  ): Promise<
    | { kind: 'existing'; account: PlanAccount }
    | {
        kind: 'create';
        /** Class 2 «Pasivo»: only read when 28 has to be created. */
        root: PlanAccount | null;
        /** 28, null = to create under `root`. */
        group: PlanAccount | null;
        /** Parent grouping, null = to create with `parent_code`. */
        parent: PlanAccount | null;
        parent_code: string;
        free_codes: string[];
      }
    | null
  > {
    const scope = {
      organization_id,
      OR: [{ accounting_entity_id }, { accounting_entity_id: null }],
    };
    const liabilities = toPlanAccountMap(
      await db.chart_of_accounts.findMany({
        where: { ...scope, code: { startsWith: '2' } },
        select: PLAN_ACCOUNT_SELECT,
        orderBy: { accounting_entity_id: 'desc' },
      }),
      accounting_entity_id,
    );
    const existing = [...liabilities.values()]
      .filter((a) => matchMeaning(SUSPENSE_MEANING, a).ok)
      .sort((a, b) => a.code.localeCompare(b.code))[0];
    if (existing) return { kind: 'existing', account: existing };

    const isLiabilityGrouping = (a: PlanAccount | undefined | null) =>
      !!a && !a.accepts_entries && a.account_type === SUSPENSE_ACCOUNT.account_type;

    let root: PlanAccount | null = null;
    const group = liabilities.get(SUSPENSE_ACCOUNT.grandparent_code) ?? null;
    if (group) {
      // r3 H13 / r8 H4: never hang it from a postable 28 or one of another
      // type; any liability grouping 28 is accepted, whatever its name.
      if (!isLiabilityGrouping(group)) return null;
    } else {
      root = liabilities.get('2') ?? null;
      if (!isLiabilityGrouping(root)) return null;
    }

    for (const parent_code of SUSPENSE_PARENT_CODES) {
      const parent = liabilities.get(parent_code) ?? null;
      if (
        parent &&
        (!isLiabilityGrouping(parent) ||
          !namesMatch(SUSPENSE_PARENT_NAMES, parent.name))
      ) {
        continue; // Means something else: try the next parent code.
      }
      const free_codes = suspenseCodesUnder(parent_code).filter(
        (code) => !liabilities.has(code), // Taken codes mean something else.
      );
      if (free_codes.length === 0) continue;
      return { kind: 'create', root, group, parent, parent_code, free_codes };
    }
    return null;
  }

  /**
   * r1 H5 — the suspense account the engine WOULD use for this entity, without
   * writing anything (Mapeos and the wizard say exactly what the engine does):
   * the existing one, or the code it would create; null = the plan has no
   * place for it and the entry goes to the pending tray.
   */
  async previewSuspenseAccount(
    organization_id: number,
    accounting_entity_id: number | null,
  ): Promise<{ code: string; name: string } | null> {
    if (accounting_entity_id == null) return null;
    const plan = await this.suspensePlan(
      this.prisma.withoutScope(),
      organization_id,
      accounting_entity_id,
    );
    if (!plan) return null;
    if (plan.kind === 'existing') {
      return { code: plan.account.code, name: plan.account.name };
    }
    return { code: plan.free_codes[0], name: SUSPENSE_ACCOUNT.name };
  }

  /**
   * D7 (P1 = B) — the suspense account «Partidas por Clasificar» of one
   * accounting entity, created on demand when missing (see `suspensePlan`):
   * 1. an active postable liability account whose name means it (any code);
   * 2. else 289590 (then 289580, 289570) under 2895 «Diversos»; 2895 is
   *    created under 28 when missing, and 28 «Otros Pasivos» under class 2
   *    when the imported plan lacks it (r8 H4). When 2895 means something
   *    else, 2890 «Diversos» takes its place. A code already used with
   *    another meaning is never reused.
   * Returns null only when the plan has no PUC liability structure.
   * `db` = the caller's client (the entry transaction when there is one).
   */
  async ensureSuspenseAccount(
    db: PlanClient,
    organization_id: number,
    accounting_entity_id: number,
  ): Promise<PlanAccount | null> {
    const plan = await this.suspensePlan(db, organization_id, accounting_entity_id);
    if (!plan) return null;
    if (plan.kind === 'existing') return plan.account;
    const { free_codes, parent_code } = plan;
    const levelOf = async (id: number, fallback: number) =>
      (
        await db.chart_of_accounts.findFirst({
          where: { id },
          select: { id: true, level: true },
        })
      )?.level ?? fallback;
    const grouping = (code: string, name: string, parent_id: number, level: number) => ({
      organization_id,
      accounting_entity_id,
      code,
      name,
      account_type: 'liability' as const,
      nature: 'credit' as const,
      parent_id,
      level,
      is_active: true,
      accepts_entries: false,
    });
    const stillGrouping = (a: PlanAccount | null) =>
      !!a && !a.accepts_entries && a.account_type === SUSPENSE_ACCOUNT.account_type;

    let group = plan.group;
    if (!group) {
      const root = plan.root as PlanAccount;
      group = await this.insertChartAccountOnce(
        db,
        accounting_entity_id,
        grouping(
          SUSPENSE_ACCOUNT.grandparent_code,
          SUSPENSE_ACCOUNT.grandparent_name,
          root.id,
          (await levelOf(root.id, 1)) + 1,
        ),
      );
      // A concurrent writer may have created another 28: same checks.
      if (!stillGrouping(group)) return null;
    }
    let parent = plan.parent;
    if (!parent) {
      const g = group as PlanAccount;
      parent = await this.insertChartAccountOnce(
        db,
        accounting_entity_id,
        grouping(parent_code, SUSPENSE_ACCOUNT.parent_name, g.id, (await levelOf(g.id, 2)) + 1),
      );
      if (
        !stillGrouping(parent) ||
        !namesMatch(SUSPENSE_PARENT_NAMES, (parent as PlanAccount).name)
      ) {
        return null;
      }
    }
    const p = parent as PlanAccount;
    const parent_level = await levelOf(p.id, 3);
    for (const code of free_codes) {
      const created = await this.insertChartAccountOnce(db, accounting_entity_id, {
        organization_id,
        accounting_entity_id,
        code,
        name: SUSPENSE_ACCOUNT.name,
        account_type: 'liability',
        nature: 'credit',
        parent_id: p.id,
        level: parent_level + 1,
        is_active: true,
        accepts_entries: true,
      });
      // Ours or a concurrent one: it is used only if it is the suspense account.
      if (!created || !matchMeaning(SUSPENSE_MEANING, created).ok) continue;
      this.logger.warn(
        `Suspense account ${code} «${SUSPENSE_ACCOUNT.name}» ready for org=${organization_id} entity=${accounting_entity_id}`,
      );
      return created;
    }
    return null;
  }

  /**
   * r1 H4 — creates a chart account unless it already exists and reads it
   * back. Two entries in flight on a plan without the suspense account both
   * try to create it: `createMany({ skipDuplicates })` is INSERT … ON CONFLICT
   * DO NOTHING, which (unlike catching P2002) never aborts the caller's
   * transaction; the second writer waits for the first and then reads its row.
   */
  private async insertChartAccountOnce(
    db: PlanClient,
    accounting_entity_id: number,
    data: {
      organization_id: number;
      accounting_entity_id: number;
      code: string;
      name: string;
      account_type: 'liability';
      nature: 'credit';
      parent_id: number;
      level: number;
      is_active: boolean;
      accepts_entries: boolean;
    },
  ): Promise<PlanAccount | null> {
    await db.chart_of_accounts.createMany({ data: [data], skipDuplicates: true });
    const row = await db.chart_of_accounts.findFirst({
      where: {
        organization_id: data.organization_id,
        accounting_entity_id: data.accounting_entity_id,
        code: data.code,
      },
      select: PLAN_ACCOUNT_SELECT,
    });
    return row ? (toPlanAccountMap([row], accounting_entity_id).get(row.code) ?? null) : null;
  }

  /**
   * List all mapping keys with the configured account, its origin and the
   * decision of the single resolver (the same one the engine applies), so a
   * row is green only when the engine posts to that account.
   * If prefix provided, filter by mapping_key starting with prefix.
   */
  async getMappings(
    org_id: number,
    prefix?: string,
    store_id?: number,
  ): Promise<
    Array<{
      mapping_key: string;
      account_code: string;
      account_id?: number;
      description: string;
      source: MappingSource;
      origin: MappingOrigin;
      account_status: MappingAccountStatus;
      /** Name of the configured account in the plan (when it exists). */
      plan_account_name?: string;
      /** Account the engine really uses when it differs (equivalent). */
      effective_account_code?: string;
      effective_account_id?: number;
      effective_account_name?: string;
      /** Plain-language reason when the row is not `ok`. */
      reason_text?: string;
      /**
       * r1 H5 — only on rows the engine cannot post to their account: the
       * suspense account it uses instead for this entity (null = the plan has
       * no place for it and the entry waits in the pending tray).
       */
      suspense_account_code?: string | null;
      suspense_account_name?: string | null;
      /**
       * Balance groups (receivables, payables): the key whose account this
       * row follows and its human label. Absent on the canonical key and on
       * ungrouped keys.
       */
      follows_key?: string;
      follows_label?: string;
      /**
       * The merchant had saved another account on this member key (legacy
       * separation, ignored by the engine): the notice that says so.
       */
      follows_notice?: string;
      is_system_default: boolean;
    }>
  > {
    const base_client = this.prisma.withoutScope();
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );

    // Fiscal ORGANIZATION: organization rows. Fiscal STORE: that store's rows
    // (store mappings fall back directly to the defaults, never to stale
    // organization rows).
    const rows = await base_client.accounting_account_mappings.findMany({
      where: {
        organization_id: org_id,
        store_id: effective_store_id ?? null,
        is_active: true,
        // The canonical rows of the balance groups are always read: a member
        // key inside the prefix follows them even when they are outside it.
        ...(prefix && {
          OR: [
            { mapping_key: { startsWith: prefix } },
            {
              mapping_key: {
                in: MAPPING_BALANCE_GROUPS.map((g) => g.canonical_key),
              },
            },
          ],
        }),
      },
      select: {
        mapping_key: true,
        origin: true,
        account: { select: { id: true, code: true, name: true } },
      },
    });
    const row_by_key = new Map(rows.map((r) => [r.mapping_key, r]));

    // L11/L12: `saas_*` keys are listed only for the platform organization and
    // the IVA self-withholding keys for nobody (same set as the fiscal coverage).
    const all_keys = mappingKeysForOrganization(
      await this.isPlatformOrganization(org_id),
      await this.hasLoyalty(org_id),
    ).filter(
      (key) => !prefix || key.startsWith(prefix),
    );

    let entity_id: number | null = null;
    try {
      const accountingEntity =
        await this.fiscalScopeService.resolveAccountingEntityForFiscal({
          organization_id: org_id,
          store_id: effective_store_id ?? null,
        });
      entity_id = accountingEntity?.id ?? null;
    } catch (err) {
      // Accounting entity not materialised yet (wizard before the PUC seed):
      // every row resolves against an empty plan (`missing`).
      this.logger.debug(
        `Could not resolve accounting entity for org=${org_id} store=${effective_store_id ?? 'org'}: ${(err as Error).message}`,
      );
    }

    // Balance groups: a member key shows the canonical key's account (the one
    // the engine posts to). Its own saved row, when it differs, is a legacy
    // separation and only produces a notice.
    const legacy_own = new Map<string, string>();
    const configured = all_keys.map((mapping_key) => {
      const canonical_key = canonicalMappingKey(mapping_key);
      const own_row = row_by_key.get(mapping_key);
      const row = row_by_key.get(canonical_key);
      if (canonical_key !== mapping_key && own_row && own_row.account.code !== (row?.account.code ?? DEFAULT_ACCOUNT_MAPPINGS[canonical_key].code)) {
        legacy_own.set(mapping_key, own_row.account.code);
      }
      return row
        ? {
            mapping_key,
            code: row.account.code,
            origin: (row.origin === 'system' ? 'system' : 'user') as MappingOrigin,
            source: (effective_store_id ? 'store' : 'organization') as MappingSource,
            description: row.account.name,
          }
        : {
            mapping_key,
            code: DEFAULT_ACCOUNT_MAPPINGS[canonical_key].code,
            origin: 'system' as MappingOrigin,
            source: 'default' as MappingSource,
            description: DEFAULT_ACCOUNT_MAPPINGS[mapping_key].description,
          };
    });

    const { plan, decisions } = await this.decideManyInPlan(
      org_id,
      entity_id,
      configured.map((c) => ({ mapping_key: c.mapping_key, code: c.code, origin: c.origin })),
    );

    const suspense = decisions.some((d) => !d.account)
      ? await this.previewSuspenseAccount(org_id, entity_id)
      : null;

    return configured.map((c, i) => {
      const account = plan.get(c.code) ?? null;
      const decision = decisions[i];
      const status = decisionStatus(decision);
      const canonical_key = canonicalMappingKey(c.mapping_key);
      const group = mappingBalanceGroup(c.mapping_key);
      const own_code = legacy_own.get(c.mapping_key);
      const follows = canonical_key !== c.mapping_key;
      const separated_text =
        follows && own_code && group
          ? `Tenías otra cuenta aquí (${own_code}); las ${group.noun} ${group.verbs} con la cuenta de «${mappingConceptLabel(canonical_key)}», cámbiala allí.`
          : undefined;
      return {
        mapping_key: c.mapping_key,
        account_code: c.code,
        account_id: account?.id,
        description: c.description,
        source: c.source,
        origin: c.origin,
        account_status: status,
        ...(account && { plan_account_name: account.name }),
        ...(decision.status === 'equivalent' &&
          decision.account && {
            effective_account_code: decision.account.code,
            effective_account_id: decision.account.id,
            effective_account_name: decision.account.name,
          }),
        ...(decision.reason_text && { reason_text: decision.reason_text }),
        ...(follows && {
          follows_key: canonical_key,
          follows_label: mappingConceptLabel(canonical_key),
        }),
        ...(separated_text && { follows_notice: separated_text }),
        ...(!decision.account && {
          suspense_account_code: suspense?.code ?? null,
          suspense_account_name: suspense?.name ?? null,
        }),
        is_system_default:
          DEFAULT_ACCOUNT_MAPPINGS[canonical_key]?.code === c.code,
      };
    });
  }

  /**
   * Create or update a single mapping.
   * Validates mapping_key exists in DEFAULT_ACCOUNT_MAPPINGS.
   * Validates account_id exists in chart_of_accounts.
   */
  async upsertMapping(
    org_id: number,
    mapping_key: string,
    account_id: number,
    store_id?: number,
    /** D4 — 'user' from the Mapeos selector; 'system' for wizard proposals. */
    origin: MappingOrigin = 'user',
  ) {
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );
    const accountingEntity =
      await this.fiscalScopeService.resolveAccountingEntityForFiscal({
        organization_id: org_id,
        store_id: effective_store_id ?? null,
      });
    // Validate mapping_key
    if (!DEFAULT_ACCOUNT_MAPPINGS[mapping_key]) {
      throw new VendixHttpException(
        ErrorCodes.ACC_MAPPING_002,
        `El concepto «${mapping_key}» no existe en el catálogo de mapeos.`,
      );
    }

    // QUI-1112: the account must exist in this entity's PUC, be active and
    // accept entries — otherwise the automatic entries would fail (or post to
    // a grouping account) the next time the event fires.
    await this.assertAccountsUsableForMapping(accountingEntity.id, [
      { mapping_key, account_id },
    ]);
    // Editing any key of a balance group edits the group (its canonical row).
    mapping_key = canonicalMappingKey(mapping_key);

    const base_client = this.prisma.withoutScope();

    // Use findFirst + create/update to handle nullable store_id safely
    // (PostgreSQL treats NULLs as distinct in unique constraints)
    const existing = await base_client.accounting_account_mappings.findFirst({
      where: {
        organization_id: org_id,
        store_id: effective_store_id ?? null,
        mapping_key: mapping_key,
      },
    });

    let result;
    if (existing) {
      result = await base_client.accounting_account_mappings.update({
        where: { id: existing.id },
        data: {
          account_id: account_id,
          origin,
          is_active: true,
          updated_at: new Date(),
        },
      });
    } else {
      result = await base_client.accounting_account_mappings.create({
        data: {
          organization_id: org_id,
          store_id: effective_store_id ?? null,
          mapping_key: mapping_key,
          account_id: account_id,
          origin,
        },
      });
    }

    await this.invalidateCache(org_id, effective_store_id);

    return result;
  }

  /**
   * QUI-1112 (FQ7): a mapping decides which account every automatic entry of
   * its event posts to, so it is rejected *before* saving when the account is
   * missing from the entity's PUC, inactive, or a grouping account that does
   * not accept entries. The message names the concept and the account code
   * (never internal ids) so the accountant knows which row to fix.
   */
  private async assertAccountsUsableForMapping(
    accounting_entity_id: number,
    mappings: Array<{ mapping_key: string; account_id: number }>,
  ): Promise<void> {
    const account_ids = [...new Set(mappings.map((m) => Number(m.account_id)))];
    // r9 H5: the plan of an accounting entity is its own accounts plus the
    // legacy organization rows without entity (the same filter as
    // `loadPlanAccounts`, which the screen and the engine read). A legacy row
    // only counts while the entity has no account with that code: the engine
    // resolves the code to the entity account, so choosing the legacy one
    // would post somewhere else.
    const accounts: Array<{
      id: number;
      code: string;
      name: string;
      account_type?: string | null;
      nature?: string | null;
      is_active: boolean;
      accepts_entries: boolean;
      accounting_entity_id: number | null;
    }> = await this.prisma.chart_of_accounts.findMany({
      where: {
        id: { in: account_ids },
        OR: [{ accounting_entity_id }, { accounting_entity_id: null }],
      },
      select: {
        id: true,
        code: true,
        name: true,
        account_type: true,
        nature: true,
        is_active: true,
        accepts_entries: true,
        accounting_entity_id: true,
      },
    });
    const legacy_codes = accounts
      .filter((a) => a.accounting_entity_id == null)
      .map((a) => a.code);
    const shadowed = new Set<string>(
      legacy_codes.length
        ? (
            await this.prisma.chart_of_accounts.findMany({
              where: { accounting_entity_id, code: { in: legacy_codes } },
              select: { code: true },
            })
          ).map((a: { code: string }) => a.code)
        : [],
    );
    const by_id = new Map(
      accounts
        .filter((a) => a.accounting_entity_id != null || !shadowed.has(a.code))
        .map((a) => [a.id, a]),
    );
    const conceptLabel = mappingConceptLabel;

    const problems: string[] = [];
    for (const m of mappings) {
      const account = by_id.get(Number(m.account_id));
      const concept = conceptLabel(m.mapping_key);
      if (!account) {
        problems.push(
          `«${concept}»: la cuenta elegida no existe en el plan de cuentas de esta contabilidad`,
        );
      } else if (!account.is_active) {
        problems.push(
          `«${concept}»: la cuenta ${account.code} ${account.name} está inactiva`,
        );
      } else if (!account.accepts_entries) {
        problems.push(
          `«${concept}»: la cuenta ${account.code} ${account.name} es de agrupación y no acepta movimientos`,
        );
      } else {
        // D6 — the merchant may pick any name, but the account must be of the
        // accounting type the concept expects (revenue for a revenue concept…).
        const type_problem = mappingAccountTypeProblem(m.mapping_key, account);
        if (type_problem) problems.push(`«${concept}»: ${type_problem}`);
      }
    }

    if (problems.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.ACC_MAPPING_001,
        `No se guardó ningún cambio. ${problems.join('; ')}. Elige una cuenta auxiliar activa del plan de cuentas.`,
      );
    }
  }

  /**
   * Bulk create/update mappings.
   */
  async bulkUpsertMappings(
    org_id: number,
    mappings: Array<{
      mapping_key: string;
      account_id: number;
      /** D4 — default 'user' (explicit choice); 'system' = wizard proposal. */
      origin?: MappingOrigin;
    }>,
    store_id?: number,
  ) {
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );
    const accountingEntity =
      await this.fiscalScopeService.resolveAccountingEntityForFiscal({
        organization_id: org_id,
        store_id: effective_store_id ?? null,
      });
    // Validate all mapping_keys
    const invalid_keys = mappings.filter(
      (m) => !DEFAULT_ACCOUNT_MAPPINGS[m.mapping_key],
    );
    if (invalid_keys.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.ACC_MAPPING_002,
        `Estos conceptos no existen en el catálogo de mapeos: ${invalid_keys.map((k) => k.mapping_key).join(', ')}.`,
      );
    }

    // QUI-1112: every account must exist in this entity's PUC, be active and
    // accept entries. Nothing is written when one of them fails.
    await this.assertAccountsUsableForMapping(accountingEntity.id, mappings);

    // Balance groups: every key of a group writes the canonical row. Two keys
    // of one group with different accounts cannot be both honoured.
    const merged = new Map<
      string,
      { mapping_key: string; account_id: number; origin?: MappingOrigin }
    >();
    for (const m of mappings) {
      const canonical_key = canonicalMappingKey(m.mapping_key);
      const previous = merged.get(canonical_key);
      if (previous && Number(previous.account_id) !== Number(m.account_id)) {
        const group = mappingBalanceGroup(canonical_key);
        throw new VendixHttpException(
          ErrorCodes.ACC_MAPPING_001,
          `No se guardó ningún cambio. Las ${group?.noun ?? 'cuentas'} ${group?.verbs ?? 'se crean y se cierran'} con la misma cuenta: elige una sola.`,
        );
      }
      merged.set(canonical_key, {
        mapping_key: canonical_key,
        account_id: m.account_id,
        origin:
          previous?.origin === 'user' || m.origin !== 'system' ? 'user' : 'system',
      });
    }
    mappings = [...merged.values()];

    const base_client = this.prisma.withoutScope();

    // Fetch existing mappings for this org/store combination
    const existing_mappings =
      await base_client.accounting_account_mappings.findMany({
        where: {
          organization_id: org_id,
          store_id: effective_store_id ?? null,
          mapping_key: { in: mappings.map((m) => m.mapping_key) },
        },
      });

    const existing_map = new Map(
      existing_mappings.map((m) => [m.mapping_key, m]),
    );

    // Execute creates and updates in a transaction
    const operations = mappings.map((m) => {
      const existing = existing_map.get(m.mapping_key);
      if (existing) {
        return base_client.accounting_account_mappings.update({
          where: { id: existing.id },
          data: {
            account_id: m.account_id,
            origin: m.origin === 'system' ? 'system' : 'user',
            is_active: true,
            updated_at: new Date(),
          },
        });
      }
      return base_client.accounting_account_mappings.create({
        data: {
          organization_id: org_id,
          store_id: effective_store_id ?? null,
          mapping_key: m.mapping_key,
          account_id: m.account_id,
          origin: m.origin === 'system' ? 'system' : 'user',
        },
      });
    });

    const results = await base_client.$transaction(operations);

    await this.invalidateCache(org_id, effective_store_id);

    return results;
  }

  /**
   * Delete the saved row of ONE key in the effective scope, so the key goes
   * back to the system default. A key of a balance group resets its group
   * (the canonical row), the same row `upsertMapping` writes. Returns how many
   * rows were removed (0 = the key had no saved row).
   */
  async resetMapping(
    org_id: number,
    mapping_key: string,
    store_id?: number,
  ): Promise<number> {
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );
    const { count } = await this.prisma
      .withoutScope()
      .accounting_account_mappings.deleteMany({
        where: {
          organization_id: org_id,
          store_id: effective_store_id ?? null,
          mapping_key: canonicalMappingKey(mapping_key),
        },
      });
    await this.invalidateCache(org_id, effective_store_id);
    return count;
  }

  /**
   * Delete custom mappings (all for org, or just store-level overrides).
   */
  async resetToDefaults(org_id: number, store_id?: number) {
    const base_client = this.prisma.withoutScope();
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );

    if (effective_store_id) {
      // Delete only store-level overrides
      await base_client.accounting_account_mappings.deleteMany({
        where: {
          organization_id: org_id,
          store_id: effective_store_id,
        },
      });
    } else {
      // Delete the current organization-level mapping source of truth.
      await base_client.accounting_account_mappings.deleteMany({
        where: {
          organization_id: org_id,
          store_id: null,
        },
      });
    }

    await this.invalidateCache(org_id, effective_store_id);
  }
}
