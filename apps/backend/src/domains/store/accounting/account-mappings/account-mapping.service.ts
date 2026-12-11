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

export { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../common/services/data/default-account-mappings.data';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  defaultAccountNameMismatch,
} from '../../../../common/services/data/default-account-mappings.data';
import {
  INDUSTRY_ACCOUNT_PRESETS,
  PresetIndustry,
  industryMappingProposal,
  pickPresetIndustry,
} from '../../../../common/services/data/industry-account-presets.data';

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
 * Whether the account a mapping points to can take the automatic entry, read
 * up front so the screen flags broken rows before anyone edits them. Same
 * three failures `assertAccountsUsableForMapping` rejects on save (QUI-1112),
 * in the same order: missing from the entity's PUC, inactive, grouping.
 * `name_mismatch` only applies to `source: 'default'` rows: the system code
 * exists in the store's plan but under another meaning
 * (`DEFAULT_ACCOUNT_NAME_GUARD`), so automatic entries do not use it.
 */
export type MappingAccountStatus =
  | 'ok'
  | 'missing'
  | 'inactive'
  | 'not_postable'
  | 'name_mismatch';

export function mappingAccountStatus(
  account?: { is_active: boolean; accepts_entries: boolean } | null,
): MappingAccountStatus {
  if (!account) return 'missing';
  if (!account.is_active) return 'inactive';
  if (!account.accepts_entries) return 'not_postable';
  return 'ok';
}

const MAPPED_ACCOUNT_SELECT = {
  id: true,
  code: true,
  name: true,
  is_active: true,
  accepts_entries: true,
} as const;

interface ResolvedMappingAccount {
  account_code: string;
  account_id: number;
  description: string;
  account_status: MappingAccountStatus;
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
  'order.completed': 'Orden completada',
  'order_item.prepared_waste': 'Merma de plato preparado',
  'order_item.prepared_reuse': 'Reuso de insumos de plato preparado',
  'order_item.prepared_disposition': 'Reclasificación de plato preparado',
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
export function buildMappingKeyCatalog(): MappingKeyCatalogEntry[] {
  return Object.entries(DEFAULT_ACCOUNT_MAPPINGS).map(([key, def]) => {
    const { event, role } = splitMappingKey(key);
    const eventLabel = MAPPING_EVENT_LABELS[event] ?? event;
    return {
      key,
      label: `${eventLabel} · ${def.description}`,
      event,
      role,
      default_code: def.code,
      description: def.description,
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
    const accounts = await base_client.chart_of_accounts.findMany({
      where: {
        accounting_entity_id: entity.id,
        code: { in: Array.from(new Set(Object.values(proposal))) },
        is_active: true,
        accepts_entries: true,
      },
      select: { id: true, code: true, name: true },
    });
    const by_code = new Map(accounts.map((a) => [a.code, a]));

    const items = Object.entries(proposal).flatMap(([mapping_key, code]) => {
      const account = by_code.get(code);
      if (!account) return [];
      return [
        {
          mapping_key,
          account_code: account.code,
          account_id: account.id,
          account_name: account.name,
          differs_from_default:
            DEFAULT_ACCOUNT_MAPPINGS[mapping_key]?.code !== account.code,
        },
      ];
    });

    // r8 H4: the proposal only uses accounts of this accounting entity (the
    // save path rejects any other, see assertAccountsUsableForMapping). When
    // its chart has none of them (e.g. a legacy chart without entity), say so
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
    };
  }

  /**
   * Get a single mapping with cascade resolution:
   * 1. Store override (if store_id provided)
   * 2. Org base (store_id = null)
   * 3. Fallback to DEFAULT_ACCOUNT_MAPPINGS
   */
  async getMapping(
    org_id: number,
    mapping_key: string,
    store_id?: number,
  ): Promise<{
    account_code: string;
    account_id?: number;
    source: 'store' | 'organization' | 'default';
  } | null> {
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );
    const cacheKey = `acctmap:${org_id}:${effective_store_id || 'org'}:${mapping_key}`;
    const cached = await this.cache.get<{
      account_code: string;
      account_id?: number;
      source: 'store' | 'organization' | 'default';
    }>(cacheKey);
    if (cached) return cached;

    const base_client = this.prisma.withoutScope();

    let result: {
      account_code: string;
      account_id?: number;
      source: 'store' | 'organization' | 'default';
    } | null = null;

    // 1. Check store override
    if (effective_store_id) {
      const store_mapping =
        await base_client.accounting_account_mappings.findFirst({
          where: {
            organization_id: org_id,
            store_id: effective_store_id,
            mapping_key: mapping_key,
            is_active: true,
          },
          include: { account: { select: { id: true, code: true } } },
        });

      if (store_mapping) {
        result = {
          account_code: store_mapping.account.code,
          account_id: store_mapping.account.id,
          source: 'store',
        };
      }
    }

    // 2. Check org base (store_id = null)
    if (!result && !effective_store_id) {
      const org_mapping =
        await base_client.accounting_account_mappings.findFirst({
          where: {
            organization_id: org_id,
            store_id: null,
            mapping_key: mapping_key,
            is_active: true,
          },
          include: { account: { select: { id: true, code: true } } },
        });

      if (org_mapping) {
        result = {
          account_code: org_mapping.account.code,
          account_id: org_mapping.account.id,
          source: 'organization',
        };
      }
    }

    // 3. Fallback to defaults
    if (!result) {
      const default_mapping = DEFAULT_ACCOUNT_MAPPINGS[mapping_key];
      if (!default_mapping) {
        this.logger.debug(`Mapping key '${mapping_key}' not found, skipping`);
        return null;
      }

      result = {
        account_code: default_mapping.code,
        source: 'default',
      };
    }

    if (result) {
      await this.cache.set(cacheKey, result, 300_000);
    }

    return result;
  }

  /**
   * List all mappings (merge store overrides + org base + defaults) with source indicator.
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
      source: 'store' | 'organization' | 'default';
      account_status: MappingAccountStatus;
      /** Name of the account in the store's plan when it is `name_mismatch`. */
      plan_account_name?: string;
    }>
  > {
    const base_client = this.prisma.withoutScope();
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );

    // Fetch org-level mappings only when they are the current fiscal source of
    // truth. In fiscal STORE mode, store mappings fall back directly to
    // defaults instead of inheriting stale org-level mappings.
    const org_mappings = effective_store_id
      ? []
      : await base_client.accounting_account_mappings.findMany({
          where: {
            organization_id: org_id,
            store_id: null,
            is_active: true,
            ...(prefix && { mapping_key: { startsWith: prefix } }),
          },
          include: { account: { select: MAPPED_ACCOUNT_SELECT } },
        });

    // Fetch store-level mappings if store_id provided
    let store_mappings: typeof org_mappings = [];
    if (effective_store_id) {
      store_mappings = await base_client.accounting_account_mappings.findMany({
        where: {
          organization_id: org_id,
          store_id: effective_store_id,
          is_active: true,
          ...(prefix && { mapping_key: { startsWith: prefix } }),
        },
        include: { account: { select: MAPPED_ACCOUNT_SELECT } },
      });
    }

    // Build org map
    const org_map = new Map<string, ResolvedMappingAccount>();
    for (const m of org_mappings) {
      org_map.set(m.mapping_key, {
        account_code: m.account.code,
        account_id: m.account.id,
        description: m.account.name,
        account_status: mappingAccountStatus(m.account),
      });
    }

    // Build store map
    const store_map = new Map<string, ResolvedMappingAccount>();
    for (const m of store_mappings) {
      store_map.set(m.mapping_key, {
        account_code: m.account.code,
        account_id: m.account.id,
        description: m.account.name,
        account_status: mappingAccountStatus(m.account),
      });
    }

    // Merge: iterate all default keys and resolve with cascade
    const all_keys = Object.keys(DEFAULT_ACCOUNT_MAPPINGS).filter(
      (key) => !prefix || key.startsWith(prefix),
    );

    // Resolve account_id for the `default` cascade branch in a single query.
    // Without this, `default` entries return `account_code` but no `account_id`,
    // which breaks the frontend mapping selector (it binds by numeric id).
    //
    // We scope the lookup to the accounting_entity that the cascade would
    // target if the user actually persisted a default value. This matches
    // ORG vs STORE operating_scope behavior in `chart_of_accounts`.
    const default_account_by_code = new Map<
      string,
      {
        id: number;
        name: string;
        account_type: string;
        nature: string;
        is_active: boolean;
        accepts_entries: boolean;
      }
    >();
    try {
      const accountingEntity =
        await this.fiscalScopeService.resolveAccountingEntityForFiscal({
          organization_id: org_id,
          store_id: effective_store_id ?? null,
        });

      const default_codes = Array.from(
        new Set(all_keys.map((key) => DEFAULT_ACCOUNT_MAPPINGS[key].code)),
      );

      if (default_codes.length > 0) {
        const default_accounts = await base_client.chart_of_accounts.findMany({
          where: {
            accounting_entity_id: accountingEntity.id,
            code: { in: default_codes },
          },
          select: {
            id: true,
            code: true,
            name: true,
            account_type: true,
            nature: true,
            is_active: true,
            accepts_entries: true,
          },
        });

        for (const acc of default_accounts) {
          default_account_by_code.set(acc.code, acc);
        }
      }
    } catch (err) {
      // If accounting entity is not yet materialised (e.g. wizard still in
      // progress before COA seed), fall back to undefined `account_id` on
      // default entries — the frontend tolerates that.
      this.logger.debug(
        `Could not prefetch default chart_of_accounts ids for org=${org_id} store=${effective_store_id ?? 'org'}: ${(err as Error).message}`,
      );
    }

    // `is_system_default`: the row points at exactly the system default code.
    // Seeded and migrated organisation rows carry the system code without
    // the merchant having chosen it, so the fiscal wizard treats them as
    // «follows the default» when proposing the industry accounts (r6 H2).
    const followsSystemCode = (mapping_key: string, code: string) =>
      DEFAULT_ACCOUNT_MAPPINGS[mapping_key]?.code === code;

    const result = all_keys.map((mapping_key) => {
      // Store override takes priority
      if (store_map.has(mapping_key)) {
        const store_entry = store_map.get(mapping_key)!;
        return {
          mapping_key,
          account_code: store_entry.account_code,
          account_id: store_entry.account_id,
          description: store_entry.description,
          source: 'store' as const,
          account_status: store_entry.account_status,
          is_system_default: followsSystemCode(
            mapping_key,
            store_entry.account_code,
          ),
        };
      }

      // Then org base
      if (org_map.has(mapping_key)) {
        const org_entry = org_map.get(mapping_key)!;
        return {
          mapping_key,
          account_code: org_entry.account_code,
          account_id: org_entry.account_id,
          description: org_entry.description,
          source: 'organization' as const,
          account_status: org_entry.account_status,
          is_system_default: followsSystemCode(
            mapping_key,
            org_entry.account_code,
          ),
        };
      }

      // Fallback to default — resolve account_id from prefetched map when the
      // PUC code already exists in chart_of_accounts; otherwise leave it
      // undefined (frontend will handle missing id).
      const default_entry = DEFAULT_ACCOUNT_MAPPINGS[mapping_key];
      const default_account = default_account_by_code.get(default_entry.code);
      // H1 r10 — same guard as `resolveAccountLine`: a default code that
      // means something else in this plan is not green.
      const name_mismatch =
        !!default_account &&
        defaultAccountNameMismatch(default_entry.code, default_account);
      return {
        mapping_key,
        account_code: default_entry.code,
        account_id: default_account?.id,
        description: default_entry.description,
        source: 'default' as const,
        account_status: name_mismatch
          ? ('name_mismatch' as const)
          : mappingAccountStatus(default_account),
        ...(name_mismatch && { plan_account_name: default_account.name }),
        is_system_default: true,
      };
    });

    return result;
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
    const accounts: Array<{
      id: number;
      code: string;
      name: string;
      is_active: boolean;
      accepts_entries: boolean;
    }> = await this.prisma.chart_of_accounts.findMany({
      where: { id: { in: account_ids }, accounting_entity_id },
      select: {
        id: true,
        code: true,
        name: true,
        is_active: true,
        accepts_entries: true,
      },
    });
    const by_id = new Map(accounts.map((a) => [a.id, a]));
    const conceptLabel = (key: string) => {
      const def = DEFAULT_ACCOUNT_MAPPINGS[key];
      if (!def) return key;
      const { event } = splitMappingKey(key);
      return `${MAPPING_EVENT_LABELS[event] ?? event} · ${def.description}`;
    };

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
    mappings: Array<{ mapping_key: string; account_id: number }>,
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
        },
      });
    });

    const results = await base_client.$transaction(operations);

    await this.invalidateCache(org_id, effective_store_id);

    return results;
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
