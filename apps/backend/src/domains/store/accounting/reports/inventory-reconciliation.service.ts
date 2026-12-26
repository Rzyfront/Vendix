import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import {
  type StoreVisibilityContext,
  withStoreVisibility,
} from '../../../../common/helpers/store-visibility.helper';
import { resolveStoreVisibilityContext } from '../../../../common/helpers/store-visibility-context';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../common/services/data/default-account-mappings.data';
import { AccountMappingService } from '../account-mappings/account-mapping.service';
import { REPORT_ENTRY_STATUSES } from './accounting-reports.service';
import { InventoryReconciliationQueryDto } from './dto/inventory-reconciliation-query.dto';

/**
 * Papel de trabajo de auditoría READ-ONLY: concilia el auxiliar de inventario
 * (cuentas de inventario resueltas + descendientes, asientos de
 * `REPORT_ENTRY_STATUSES`: publicados y anulados, como el balance) contra el mayor operativo
 * (`inventory_valuation_snapshots`), agrupando SIEMPRE por
 * `accounting_entity_id` — nunca por `store_id` a secas, porque
 * `fiscal_scope` puede ser STORE u ORGANIZATION y agrupar por store rompe la
 * consolidación cuando varias tiendas comparten una entidad fiscal.
 *
 * No persiste nada. No hay sesión de conciliación, no hay "match" 1:1: es un
 * comparativo de dos totales + drill-down para que el contador explique la
 * diferencia (decisión de negocio ya tomada, ver vendix-inventory-valuation
 * y vendix-accounting-rules).
 */
@Injectable()
export class InventoryReconciliationService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly accountMappingService: AccountMappingService,
  ) {}

  /**
   * L31 (CONTRATO-CONTABLE §1): the inventory accounts are the ones the
   * engine resolves for the inventory-asset keys (those whose system default
   * lives in the same PUC group as `inventory.adjusted.inventory`), not a
   * fixed prefix. Returns the distinct 4-digit PUC groups of the resolved
   * codes. R5: a key with no valid account (or whose resolution failed) is
   * never skipped silently: it is returned in `unresolved` so the response
   * says so.
   */
  private async resolveInventoryGroups(
    accounting_entity_id: number,
  ): Promise<{ groups: string[]; unresolved: string[] }> {
    const groupOf = (code: string) => code.slice(0, 4);
    const base = DEFAULT_ACCOUNT_MAPPINGS['inventory.adjusted.inventory'];
    const default_group = base ? groupOf(base.code) : null;
    const keys = Object.entries(DEFAULT_ACCOUNT_MAPPINGS)
      .filter(([, v]) => default_group && v.code.startsWith(default_group))
      .map(([k]) => k);
    const context = RequestContextService.getContext();
    const organization_id = context?.organization_id;
    const groups = new Set<string>();
    const unresolved: string[] = [];
    if (organization_id) {
      const resolved = await Promise.all(
        keys.map((mapping_key) =>
          this.accountMappingService
            .resolve({
              organization_id,
              mapping_key,
              store_id: context?.store_id ?? undefined,
              accounting_entity_id,
            })
            .catch(() => null),
        ),
      );
      resolved.forEach((r, i) => {
        if (r?.account_code) groups.add(groupOf(r.account_code));
        else unresolved.push(keys[i]);
      });
    } else if (default_group) {
      groups.add(default_group);
    }
    return { groups: [...groups], unresolved };
  }

  async getInventoryReconciliation(query: InventoryReconciliationQueryDto) {
    const fiscal_period = await this.prisma.fiscal_periods.findFirst({
      where: { id: query.fiscal_period_id },
    });

    if (!fiscal_period) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
    }

    // accounting_entity_id: explícito en query > el que trae el período.
    // Nunca cae a store_id — si ninguno de los dos existe, es un dato
    // faltante real (fiscal_scope sin migrar) y se reporta como tal, no se
    // adivina agrupando por tienda.
    const accounting_entity_id =
      query.accounting_entity_id ??
      fiscal_period.accounting_entity_id ??
      undefined;

    if (!accounting_entity_id) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        'fiscal_period sin accounting_entity_id: pase accounting_entity_id explícito para conciliar (nunca se agrupa por store_id a secas)',
      );
    }

    // SEGURIDAD CROSS-TENANT: accounting_entity_id puede llegar explícito por
    // query param (no solo derivado del fiscal_period), y el lado inventario
    // de esta conciliación usa withoutScope() (ver getInventorySideTotal) —
    // por lo tanto DEBE validarse aquí, ANTES de esa query sin scope, que la
    // entidad pertenece a la organización del contexto actual. Reutilizamos
    // el scoping ya existente de `accounting_entities` (org_scoped_models en
    // StorePrismaService): si no pertenece a la organización, la query no
    // devuelve nada y cae en el 404 de abajo. No se re-implementa lógica de
    // scoping aquí, solo se apoya en la ya existente.
    const accounting_entity = await this.prisma.accounting_entities.findFirst({
      where: { id: accounting_entity_id },
      select: { id: true },
    });

    if (!accounting_entity) {
      throw new VendixHttpException(
        ErrorCodes.ACC_PERM_001,
        'accounting_entity_id no pertenece a la organización del contexto actual',
      );
    }

    // period_end: override explícito > fin del período fiscal.
    const period_end = query.period_end
      ? new Date(query.period_end)
      : new Date(fiscal_period.end_date);

    // F1 · T1.3 (R7): desde una tienda bajo fiscal_scope ORGANIZATION los dos
    // lados se parten por la tienda (sus bodegas y sus asientos); el
    // consolidado del NIT se ve solo desde la organización.
    const visibility = await resolveStoreVisibilityContext(this.fiscalScope);
    const store_only =
      visibility.fiscal_scope === 'ORGANIZATION' && visibility.store_id != null
        ? visibility.store_id
        : null;

    const [inventory_side, accounting_side] = await Promise.all([
      this.getInventorySideTotal(accounting_entity_id, period_end, store_only),
      this.getAccountingSideTotal(accounting_entity_id, period_end, visibility),
    ]);

    // R5: when no inventory key resolves to an account there is no accounting
    // side to compare against: the difference is unknown (null), never a real 0.
    const no_accounts_resolved = accounting_side.groups_resolved === 0;
    const difference = no_accounts_resolved
      ? null
      : inventory_side.total_value - accounting_side.total_balance;
    const warning = accounting_side.accounts_unresolved.length
      ? `Los conceptos de inventario ${accounting_side.accounts_unresolved.join(', ')} no tienen una cuenta válida en el plan de esta contabilidad${no_accounts_resolved ? ': no hay saldo contable contra el cual conciliar' : ': el saldo contable puede dejar cuentas por fuera'}. Revisa Contabilidad → Configuración → Mapeos.`
      : null;

    return {
      fiscal_period: {
        id: fiscal_period.id,
        name: fiscal_period.name,
        start_date: fiscal_period.start_date,
        end_date: fiscal_period.end_date,
      },
      accounting_entity_id,
      period_end,
      inventory_side: {
        total_value: inventory_side.total_value,
        snapshot_count: inventory_side.snapshot_count,
        snapshots: inventory_side.snapshots,
      },
      accounting_side: {
        total_balance: accounting_side.total_balance,
        accounts: accounting_side.accounts,
        accounts_unresolved: accounting_side.accounts_unresolved,
      },
      difference,
      is_reconciled: difference !== null && Math.abs(difference) < 0.01,
      warning,
      entries_detail: accounting_side.entries_detail,
    };
  }

  /**
   * Lado inventario: último snapshot con `snapshot_at <= period_end` por
   * combinación (location, product, variant). Usa el índice
   * `inventory_valuation_snapshots_entity_snapshot_idx` (accounting_entity_id,
   * snapshot_at) — sin migración, ya existente.
   *
   * Estrategia: traer todos los snapshots de la entidad con
   * snapshot_at <= period_end ordenados desc, y quedarnos con el primero por
   * clave (location_id, product_id, product_variant_id) en JS — el volumen
   * por entidad fiscal es razonable para un papel de trabajo puntual (no un
   * job masivo), y evita SQL crudo con DISTINCT ON fuera de Prisma.
   *
   * BUGFIX (fuga de scope, ver code review C5): `inventory_valuation_snapshots`
   * NO está en `fiscal_entity_scoped_models` de StorePrismaService, por lo que
   * el getter scoped cae en el fallback relacional `{ store_id:
   * context.store_id }` (store-prisma.service.ts). Ese filtro se fusiona con
   * AND sobre todo el where de esta query, así que para una organización
   * fiscal_scope=ORGANIZATION con varias tiendas bajo la misma entidad fiscal,
   * la query solo veía los snapshots de LA TIENDA del contexto de la request,
   * mientras el lado contable (getAccountingSideTotal, que sí usa
   * fiscal_entity_scoped_models) consolida TODAS las tiendas de la entidad.
   * Eso producía `is_reconciled: false` sistemáticamente para orgs
   * multi-tienda con fiscal_scope=ORGANIZATION.
   *
   * Fix: withoutScope() SOLO aquí. No se agregó `inventory_valuation_snapshots`
   * a `fiscal_entity_scoped_models` globalmente porque otros consumidores del
   * modelo (stock-level-manager.service.ts al crear snapshots,
   * inventory-analytics.service.ts que ya usa baseClient directamente,
   * fiscal-close.service.ts) no dependen de scoping por tienda de la misma
   * manera agregada — cambiar el registro global habría alterado su
   * comportamiento sin que lo pidieran. El filtro de tenant se reemplaza aquí
   * manualmente por `accounting_entity_id` (ya explícito abajo), y ese
   * accounting_entity_id se valida contra `context.organization_id` ANTES de
   * llegar a esta query (ver el findFirst de accounting_entities en
   * getInventoryReconciliation) para no abrir una fuga cross-tenant nueva.
   */
  private async getInventorySideTotal(
    accounting_entity_id: number,
    period_end: Date,
    store_only: number | null = null,
  ) {
    const snapshots = await this.prisma
      .withoutScope()
      .inventory_valuation_snapshots.findMany({
        where: {
          accounting_entity_id,
          snapshot_at: { lte: period_end },
          ...(store_only != null && {
            inventory_location: { store_id: store_only },
          }),
        },
        include: {
          inventory_location: { select: { id: true, name: true } },
          product: { select: { id: true, name: true, sku: true } },
          product_variant: { select: { id: true, name: true, sku: true } },
        },
        orderBy: { snapshot_at: 'desc' },
      });

    const latest_by_key = new Map<string, (typeof snapshots)[number]>();
    for (const snap of snapshots) {
      const key = `${snap.location_id}:${snap.product_id}:${snap.product_variant_id ?? 'base'}`;
      // Ya viene ordenado desc por snapshot_at — el primero visto por key es
      // el más reciente <= period_end.
      if (!latest_by_key.has(key)) {
        latest_by_key.set(key, snap);
      }
    }

    const latest_snapshots = Array.from(latest_by_key.values());

    const total_value = latest_snapshots.reduce(
      (sum, s) => sum + Number(s.total_value),
      0,
    );

    return {
      total_value,
      snapshot_count: latest_snapshots.length,
      snapshots: latest_snapshots
        .map((s) => ({
          location_id: s.location_id,
          location_name: s.inventory_location?.name ?? null,
          product_id: s.product_id,
          product_name: s.product?.name ?? null,
          product_sku: s.product?.sku ?? null,
          product_variant_id: s.product_variant_id,
          product_variant_name: s.product_variant?.name ?? null,
          snapshot_at: s.snapshot_at,
          quantity_on_hand: Number(s.quantity_on_hand),
          unit_cost: Number(s.unit_cost),
          total_value: Number(s.total_value),
          costing_method: s.costing_method,
        }))
        .sort((a, b) => {
          const loc = (a.location_name ?? '').localeCompare(
            b.location_name ?? '',
          );
          if (loc !== 0) return loc;
          return (a.product_name ?? '').localeCompare(b.product_name ?? '');
        }),
    };
  }

  /**
   * Lado contable: saldo de las cuentas de inventario resueltas por el motor (y sus
   * descendientes), asientos publicados y anulados, `entry_date <= period_end`, agrupado
   * por accounting_entity_id. El anulado cuenta con su reversión, que lo netea a 0:
   * leer solo `posted` dejaba la reversión sola y restaba dos veces (C-02).
   * Mismo patrón de signo por naturaleza que
   * getTrialBalance (débito - crédito, cuenta de activo = debit-nature).
   */
  private async getAccountingSideTotal(
    accounting_entity_id: number,
    period_end: Date,
    visibility: StoreVisibilityContext = { fiscal_scope: null, store_id: null },
  ) {
    const { groups, unresolved: accounts_unresolved } =
      await this.resolveInventoryGroups(accounting_entity_id);
    const groups_resolved = groups.length;
    if (groups.length === 0) {
      return {
        total_balance: 0,
        accounts: [],
        entries_detail: [],
        accounts_unresolved,
        groups_resolved,
      };
    }
    const accounts = await this.prisma.chart_of_accounts.findMany({
      where: {
        accounting_entity_id,
        OR: groups.map((g) => ({ code: { startsWith: g } })),
      },
      orderBy: { code: 'asc' },
    });

    if (accounts.length === 0) {
      return {
        total_balance: 0,
        accounts: [],
        entries_detail: [],
        accounts_unresolved,
        groups_resolved,
      };
    }

    const account_ids = accounts.map((a) => a.id);
    const account_map = new Map(accounts.map((a) => [a.id, a]));

    const entry_where: Prisma.accounting_entriesWhereInput = {
      accounting_entity_id,
      status: { in: REPORT_ENTRY_STATUSES },
      entry_date: { lte: period_end },
    };

    const entries = await this.prisma.accounting_entries.findMany({
      where: withStoreVisibility(entry_where, 'accounting_entries', visibility),
      select: { id: true },
    });
    const entry_ids = entries.map((e) => e.id);

    if (entry_ids.length === 0) {
      return {
        total_balance: 0,
        accounts: accounts.map((a) => ({
          account_id: a.id,
          account_code: a.code,
          account_name: a.name,
          total_debit: 0,
          total_credit: 0,
          balance: 0,
        })),
        entries_detail: [],
        accounts_unresolved,
        groups_resolved,
      };
    }

    const lines = await this.prisma.accounting_entry_lines.findMany({
      where: {
        account_id: { in: account_ids },
        entry_id: { in: entry_ids },
      },
      include: {
        account: { select: { id: true, code: true, name: true } },
        entry: {
          select: {
            id: true,
            entry_number: true,
            entry_date: true,
            description: true,
            entry_type: true,
            source_type: true,
            source_id: true,
            store: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { entry: { entry_date: 'asc' } },
    });

    const balance_by_account = new Map<
      number,
      { total_debit: number; total_credit: number }
    >();

    for (const line of lines) {
      const debit = Number(line.debit_amount);
      const credit = Number(line.credit_amount);
      const acc = balance_by_account.get(line.account_id) ?? {
        total_debit: 0,
        total_credit: 0,
      };
      acc.total_debit += debit;
      acc.total_credit += credit;
      balance_by_account.set(line.account_id, acc);
    }

    // El inventario es debit-nature (activo): balance = DR - CR. Mismo criterio que
    // el resto del módulo (ver signedBalance en AccountingReportsService) —
    // nunca Math.abs, un saldo negativo es una señal real para el contador.
    let total_balance = 0;
    const accounts_detail = accounts.map((a) => {
      const agg = balance_by_account.get(a.id) ?? {
        total_debit: 0,
        total_credit: 0,
      };
      const balance = agg.total_debit - agg.total_credit;
      total_balance += balance;
      return {
        account_id: a.id,
        account_code: a.code,
        account_name: a.name,
        total_debit: agg.total_debit,
        total_credit: agg.total_credit,
        balance,
      };
    });

    // Drill-down: todas las líneas que tocan las cuentas de inventario en el período, para que
    // el contador pueda explicar cualquier diferencia contra el snapshot.
    const entries_detail = lines.map((line) => ({
      line_id: line.id,
      entry_id: line.entry_id,
      entry_number: line.entry.entry_number,
      entry_date: line.entry.entry_date,
      entry_description: line.entry.description,
      entry_type: line.entry.entry_type,
      source_type: line.entry.source_type,
      source_id: line.entry.source_id,
      store: line.entry.store,
      account_code: line.account.code,
      account_name: line.account.name,
      line_description: line.description,
      debit_amount: Number(line.debit_amount),
      credit_amount: Number(line.credit_amount),
    }));

    return {
      total_balance,
      accounts: accounts_detail,
      entries_detail,
      accounts_unresolved,
      groups_resolved,
    };
  }
}
