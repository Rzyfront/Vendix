import { Injectable, ConflictException, Logger } from '@nestjs/common';
import { Prisma, type tax_declaration_status_enum } from '@prisma/client';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { withStoreVisibility } from '../../../../common/helpers/store-visibility.helper';
import { resolveStoreVisibilityContext } from '../../../../common/helpers/store-visibility-context';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import {
  findLockedYear,
  yearsOfRange,
} from '../fiscal-periods/fiscal-period-lifecycle.service';
import { entryLineStoreId } from '../shared/entry-line-store';
import {
  ADJUSTMENT_SOURCE,
  ROUNDING_SOURCE,
} from '../bank-reconciliation/statement-causes.util';

type EntryStatus = 'draft' | 'posted' | 'voided';

const VALID_TRANSITIONS: Record<EntryStatus, EntryStatus[]> = {
  draft: ['posted'],
  posted: ['voided'],
  voided: [],
};

const STATUS_LABEL: Record<string, string> = {
  draft: 'en borrador',
  posted: 'contabilizado',
  voided: 'anulado',
};

const ENTRY_INCLUDE = {
  accounting_entry_lines: {
    include: {
      account: {
        select: {
          id: true,
          code: true,
          name: true,
          account_type: true,
          nature: true,
        },
      },
    },
    orderBy: { id: 'asc' as const },
  },
  fiscal_period: {
    select: {
      id: true,
      name: true,
      start_date: true,
      end_date: true,
      status: true,
    },
  },
  created_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  posted_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  store: {
    select: { id: true, name: true },
  },
};

const DECLARATION_LABELS: Record<string, string> = {
  vat: 'IVA',
  inc: 'impuesto al consumo',
  withholding: 'retención en la fuente',
  reteiva: 'retención de IVA',
  reteica: 'retención de ICA',
  ica: 'ICA',
  exogenous: 'información exógena',
  income_tax_precierre: 'renta',
};

function startOfUtcDay(date: Date): Date {
  const d = new Date(date);
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  );
}

/** Statuses of a declaration that freeze the figures it covers. */
export const PRESENTED_DECLARATION_STATUSES: readonly tax_declaration_status_enum[] =
  ['submitted', 'accepted', 'paid'];

/**
 * Presented declaration of the entity whose range covers `entry_date`: the
 * single rule shared by «Anular» (P-FQ6.2 B) and the import undo (u3-02).
 */
export function presentedDeclarationWhere(
  accounting_entity_id: number,
  entry_date: Date,
) {
  return {
    accounting_entity_id,
    status: { in: [...PRESENTED_DECLARATION_STATUSES] },
    period_start: { lte: entry_date },
    period_end: { gte: startOfUtcDay(entry_date) },
  };
}

function formatDay(date: Date): string {
  const d = new Date(date);
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
}

/**
 * «IVA del 01/01/2027 al 28/02/2027»: how the void and the import undo name a
 * presented declaration (exported for the undo, u3-02).
 */
export function presentedDeclarationLabel(declaration: {
  declaration_type: string;
  period_start: Date;
  period_end: Date;
}): string {
  const label =
    DECLARATION_LABELS[declaration.declaration_type] ??
    declaration.declaration_type;
  return `${label} del ${formatDay(declaration.period_start)} al ${formatDay(declaration.period_end)}`;
}

/** Money as the void texts show it (exported for the import undo, u3-02). */
export function formatMoney(amount: number): string {
  return `$${amount.toLocaleString('es-CO', { maximumFractionDigits: 2 })}`;
}

/**
 * Voids a posted entry and books its reversal (debits and credits swapped)
 * inside the caller's transaction. Shared by the manual «Anular» action and
 * by flows that must undo their own automatic entry atomically with other
 * writes (FQ3 r2 · P2-2: revert a payroll approval).
 */
export async function voidEntryWithReversal(
  tx: any,
  entry: {
    id: number;
    entry_number: string;
    entry_type: any;
    description: string | null;
    store_id: number | null;
    accounting_entity_id: number;
    fiscal_period_id: number | null;
    total_debit: any;
    total_credit: any;
    /** FT1 · M4: la reversión hereda el documento del original. */
    source_document_type?: string | null;
    source_document_id?: number | null;
    source_reference?: string | null;
    accounting_entry_lines?: Array<{
      account_id: number;
      description: string | null;
      debit_amount: any;
      credit_amount: any;
      third_party_id?: number | null;
      third_party_type?: string | null;
      third_party_name?: string | null;
      third_party_tax_id?: string | null;
      third_party_dv?: string | null;
      third_party_document_type?: string | null;
      store_id?: number | null;
      /** FV6 · P-FV6.2 = A: centro de costo opcional por línea. */
      cost_center_id?: number | null;
    }>;
  },
  actor: { organization_id: number; user_id?: number | null },
  /**
   * Where the reversal is booked. Default: the original's period, dated now.
   * A void of a closed month books it in the open period (P-FQ6.2 B).
   */
  placement?: {
    fiscal_period_id: number;
    entry_date: Date;
    description_suffix?: string;
  },
  /** FV2 · TV2: motivo de la anulación (Vex lo exige); queda en la reversión. */
  reason?: string | null,
) {
  // Void the original entry
  const voided_entry = await tx.accounting_entries.update({
    where: { id: entry.id },
    data: {
      status: 'voided',
    },
  });

  // QUI-1330 (H8): un asiento de una conciliación completada con el método
  // nuevo no se anula. Va después del update: ya con el asiento bloqueado, se
  // ve la conciliación que se haya completado al mismo tiempo.
  const reconciled = await tx.bank_reconciliation_matches.findFirst({
    where: {
      OR: [
        { accounting_entry_id: entry.id },
        { items: { some: { accounting_entry_id: entry.id } } },
      ],
      reconciliation: { status: 'completed', closing_basis: { not: null } },
    },
    select: { id: true },
  });
  // El redondeo del periodo no tiene movimiento con el que cruzarse.
  const adjusted =
    reconciled ??
    (await tx.bank_reconciliation_adjustments.findFirst({
      where: {
        accounting_entry_id: entry.id,
        status: 'approved',
        reconciliation: { status: 'completed', closing_basis: { not: null } },
      },
      select: { id: true },
    }));
  if (adjusted) {
    throw new VendixHttpException(ErrorCodes.ACC_ENTRY_RECONCILED);
  }

  // Generate reversal entry number
  const year = new Date().getFullYear();
  const prefix = `AE-${year}-`;
  const latest = await tx.accounting_entries.findFirst({
    where: {
      organization_id: actor.organization_id,
      accounting_entity_id: entry.accounting_entity_id,
      entry_number: { startsWith: prefix },
    },
    orderBy: { entry_number: 'desc' },
  });

  let sequence = 1;
  if (latest) {
    const last_number = parseInt(latest.entry_number.replace(prefix, ''), 10);
    if (!isNaN(last_number)) {
      sequence = last_number + 1;
    }
  }
  const reversal_number = `${prefix}${String(sequence).padStart(6, '0')}`;

  // Create reversal entry (swap debits and credits)
  const reversal_entry = await tx.accounting_entries.create({
    data: {
      organization_id: actor.organization_id,
      store_id: entry.store_id,
      accounting_entity_id: entry.accounting_entity_id,
      entry_number: reversal_number,
      entry_type: entry.entry_type,
      status: 'posted',
      fiscal_period_id: placement?.fiscal_period_id ?? entry.fiscal_period_id,
      entry_date: placement?.entry_date ?? new Date(),
      description: (
        `Reversal of ${entry.entry_number}: ${entry.description || ''}`.trim() +
        (placement?.description_suffix ? ` ${placement.description_suffix}` : '') +
        (reason?.trim() ? ` Motivo: ${reason.trim()}` : '')
      ).slice(0, 500),
      source_type: 'reversal',
      source_id: entry.id,
      // FT1 · M4: enlace explícito al original y mismo documento origen, para
      // que el panel «Asientos contables» del documento muestre la reversión.
      reversal_of_entry_id: entry.id,
      source_document_type: entry.source_document_type ?? null,
      source_document_id: entry.source_document_id ?? null,
      source_reference: entry.source_reference ?? null,
      total_debit: entry.total_debit,
      total_credit: entry.total_credit,
      created_by_user_id: actor.user_id,
      posted_by_user_id: actor.user_id,
      posted_at: new Date(),
    },
  });

  // Create reversed lines (swap debit/credit). `copyReversedLines`
  // (imports/accounting/import-entry-reversal.adapter.ts) writes these same
  // lines in SQL for big entries: whoever changes one has to change the other.
  const original_lines = entry.accounting_entry_lines;
  if (original_lines && original_lines.length > 0) {
    await tx.accounting_entry_lines.createMany({
      data: original_lines.map((line) => ({
        entry_id: reversal_entry.id,
        account_id: line.account_id,
        // By characters, as the column (500) and `left()` count them.
        description: Array.from(`Reversal: ${line.description || ''}`.trim()).slice(0, 500).join(''),
        debit_amount: line.credit_amount, // Swap
        credit_amount: line.debit_amount, // Swap
        // The reversal keeps the third party of each line (C-02), so the
        // auxiliary by third party also nets to zero.
        third_party_id: line.third_party_id ?? null,
        third_party_type: line.third_party_type ?? null,
        third_party_name: line.third_party_name ?? null,
        third_party_tax_id: line.third_party_tax_id ?? null,
        third_party_dv: line.third_party_dv ?? null,
        third_party_document_type: line.third_party_document_type ?? null,
        // F9 · M5a: the reversal keeps the store of each original line.
        store_id: entryLineStoreId(line.store_id, entry.store_id),
        // FV6 fix1: and its cost center, so the filter by center nets to zero.
        ...(line.cost_center_id != null && { cost_center_id: line.cost_center_id }),
      })),
    });
  }

  return { voided_entry, reversal_entry };
}

/** What `resolveVoidPlacement` reads of the entry being voided. */
export interface VoidPlacementEntry {
  entry_number: string;
  entry_date: Date;
  accounting_entity_id: number | null;
  /**
   * QUI-1330: an adjustment of an open month keeps its own period. Required
   * so no caller loses that rule by leaving them out; `null` says there is none.
   */
  fiscal_period_id: number | null;
  source_type: string | null;
  total_debit: unknown;
  fiscal_period: { name: string; status: string };
}

/** Where a reversal is booked when the original's month is not open. */
export interface VoidPlacement {
  fiscal_period_id: number;
  entry_date: Date;
  description_suffix?: string;
}

/**
 * Client `resolveVoidPlacement` reads with: the scoped service or a caller's
 * transaction. Both reads filter by `accounting_entity_id` (unique id), so
 * they are unambiguous without the store scope.
 *
 * Structural on purpose (`any` justified): `StorePrismaService` exposes its
 * delegates through the scoped extension, whose types differ from
 * `Prisma.TransactionClient`; this reader accepts both without casts. The
 * two calls below pin their own `where`/`select`.
 */
export interface VoidPlacementReader {
  tax_declaration_drafts: { findFirst(args: any): Promise<any> };
  fiscal_periods: { findFirst(args: any): Promise<any> };
}

/** Why a void of a closed month needs the accountant (ACC_CONFLICT_001). */
export type VoidPlacementBlockReason =
  | 'closed_period_other_year'
  | 'declaration_presented'
  | 'no_open_period';

/**
 * P-FQ6.2 B (Q39 · DT-77): voiding an entry of a closed month never changes
 * that month. The reversal is booked in the open period of today only when
 * the entry is of the current year and no declaration covering its date was
 * presented; otherwise the void stops with «Requiere decisión del contador»
 * and the impact in view. Open month: the reversal stays in the same period.
 *
 * QUI-1330: la reversión de un ajuste de conciliación lleva además la fecha
 * del original. Con la de hoy, el mes que se está conciliando se queda con
 * el gasto anulado.
 */
export async function resolveVoidPlacement(
  entry: VoidPlacementEntry,
  db: VoidPlacementReader,
  /**
   * Additive (u3-02): the «now» of a caller that already fixed one (the undo
   * passes `ctx.now`, so its preview and its write use the same day).
   * Default: the current time, as «Anular» always did.
   */
  now: Date = new Date(),
): Promise<VoidPlacement | null> {
  const period = entry.fiscal_period;
  if (period.status === 'open') {
    return entry.fiscal_period_id != null &&
      (entry.source_type === ADJUSTMENT_SOURCE ||
        entry.source_type === ROUNDING_SOURCE)
      ? {
          fiscal_period_id: entry.fiscal_period_id,
          entry_date: entry.entry_date,
        }
      : null;
  }

  const entry_year = new Date(entry.entry_date).getUTCFullYear();
  const amount = Number(entry.total_debit);
  const impact = {
    entry_number: entry.entry_number,
    closed_period: period.name,
    amount,
  };

  if (entry_year !== now.getUTCFullYear()) {
    throw new VendixHttpException(
      ErrorCodes.ACC_CONFLICT_001,
      `Requiere decisión del contador: el asiento ${entry.entry_number} es de ${period.name}, ` +
        `un mes cerrado de ${entry_year}. Anularlo cambiaría los estados financieros de ese año ` +
        `por ${formatMoney(amount)}. Registra el ajuste con un asiento manual en el periodo abierto.`,
      { reason: 'closed_period_other_year', ...impact },
    );
  }

  const declaration = entry.accounting_entity_id
    ? await db.tax_declaration_drafts.findFirst({
        where: presentedDeclarationWhere(
          entry.accounting_entity_id,
          entry.entry_date,
        ),
        select: {
          declaration_type: true,
          period_start: true,
          period_end: true,
        },
      })
    : null;
  if (declaration) {
    const declared = presentedDeclarationLabel(declaration);
    throw new VendixHttpException(
      ErrorCodes.ACC_CONFLICT_001,
      `Requiere decisión del contador: el asiento ${entry.entry_number} es de ${period.name}, ` +
        `un mes cerrado, y la declaración de ${declared} ya se presentó. ` +
        `Anularlo cambiaría cifras ya declaradas por ${formatMoney(amount)}. ` +
        `Registra el ajuste con un asiento manual en el periodo abierto o corrige la declaración.`,
      {
        reason: 'declaration_presented',
        declaration: declared,
        ...impact,
      },
    );
  }

  const open_period = entry.accounting_entity_id
    ? await db.fiscal_periods.findFirst({
        where: {
          accounting_entity_id: entry.accounting_entity_id,
          status: 'open',
          start_date: { lte: now },
          end_date: { gte: startOfUtcDay(now) },
        },
        select: { id: true, name: true },
      })
    : null;
  if (!open_period) {
    throw new VendixHttpException(
      ErrorCodes.ACC_CONFLICT_001,
      `El mes ${period.name} está cerrado y no hay un periodo abierto para hoy donde registrar ` +
        `la anulación del asiento ${entry.entry_number}. Crea o abre el periodo del mes actual y vuelve a anular.`,
      { reason: 'no_open_period', ...impact },
    );
  }

  return {
    fiscal_period_id: open_period.id,
    entry_date: now,
    description_suffix: `(registrada en ${open_period.name}: ${period.name} está cerrado)`,
  };
}

/**
 * Same decision as `resolveVoidPlacement`, without throwing: the blocks of
 * P-FQ6.2 B (ACC_CONFLICT_001 with its `reason`) come back as `{ blocked }`
 * so a caller inside a transaction (the import undo, u3-02) decides before
 * writing. Any other error is rethrown.
 */
export async function tryResolveVoidPlacement(
  entry: VoidPlacementEntry,
  db: VoidPlacementReader,
  now?: Date,
): Promise<
  | { placement: VoidPlacement | null; blocked?: undefined }
  | { placement?: undefined; blocked: VoidPlacementBlockReason; message: string }
> {
  try {
    return { placement: await resolveVoidPlacement(entry, db, now) };
  } catch (error) {
    const block = voidPlacementBlock(error);
    if (!block) throw error;
    return block;
  }
}

const VOID_PLACEMENT_BLOCK_REASONS: readonly VoidPlacementBlockReason[] = [
  'closed_period_other_year',
  'declaration_presented',
  'no_open_period',
];

function voidPlacementBlock(
  error: unknown,
): { blocked: VoidPlacementBlockReason; message: string } | null {
  if (!(error instanceof VendixHttpException)) return null;
  if (error.errorCode !== ErrorCodes.ACC_CONFLICT_001.code) return null;
  const body = error.getResponse() as {
    message?: unknown;
    details?: { reason?: unknown };
  };
  const reason = body?.details?.reason as VoidPlacementBlockReason;
  if (!VOID_PLACEMENT_BLOCK_REASONS.includes(reason)) return null;
  return {
    blocked: reason,
    message: typeof body.message === 'string' ? body.message : error.message,
  };
}

@Injectable()
export class JournalEntryFlowService {
  private readonly logger = new Logger(JournalEntryFlowService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  private async getEntry(id: number) {
    // F1 · T1.3: un asiento de otra tienda no se publica ni se anula (404).
    const entry = await this.prisma.accounting_entries.findFirst({
      where: withStoreVisibility(
        { id },
        'accounting_entries',
        await resolveStoreVisibilityContext(this.fiscalScope),
      ),
      include: ENTRY_INCLUDE,
    });

    if (!entry) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_002);
    }

    return entry;
  }

  private validateTransition(
    current_status: string,
    target_status: EntryStatus,
  ): void {
    const valid_targets =
      VALID_TRANSITIONS[current_status as EntryStatus] || [];
    if (!valid_targets.includes(target_status)) {
      throw new ConflictException(
        target_status === 'posted'
          ? `Solo se contabilizan asientos en borrador y este está ${STATUS_LABEL[current_status] ?? current_status}.`
          : `Solo se anulan asientos contabilizados y este está ${STATUS_LABEL[current_status] ?? current_status}.`,
      );
    }
  }

  async post(id: number) {
    const entry = await this.getEntry(id);
    const context = this.getContext();

    this.validateTransition(entry.status, 'posted');

    // Validate double-entry balance
    const total_debit = Number(entry.total_debit);
    const total_credit = Number(entry.total_credit);

    if (Math.abs(total_debit - total_credit) > 0.001) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        `El asiento no cuadra: débitos ${formatMoney(total_debit)} y créditos ${formatMoney(total_credit)}.`,
      );
    }

    // Validate fiscal period is open
    if (entry.fiscal_period.status !== 'open') {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_PERIOD_NOT_OPEN,
        `El asiento no se puede contabilizar: el periodo «${entry.fiscal_period.name}» no está abierto.`,
      );
    }

    // r5 H5: año cerrado según la entidad del asiento (el período legado
    // puede no tener entidad).
    const entry_day = new Date(entry.entry_date);
    const locked_year = await findLockedYear(
      this.prisma.withoutScope(),
      entry.accounting_entity_id,
      yearsOfRange(entry_day, entry_day),
    );
    if (locked_year !== null) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_PERIOD_YEAR_LOCKED,
        `El año ${locked_year} está cerrado (FISCAL_PERIOD_YEAR_LOCKED): no se pueden contabilizar asientos en una fecha de ese año. Un año cerrado no se reabre.`,
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const posted = await tx.accounting_entries.update({
        where: { id },
        data: {
          status: 'posted',
          posted_by_user_id: context.user_id,
          posted_at: new Date(),
        },
        include: ENTRY_INCLUDE,
      });
      // Flujos P1.1: journal_entry.posted in the same transaction
      await recordTriggerEvent(tx, 'journal_entry.posted', {
        store_id: posted.store_id ?? context.store_id,
        journal_entry_id: posted.id,
        entry_number: posted.entry_number,
        entry_type: posted.entry_type,
        total_debit: posted.total_debit,
      });
      return posted;
    });

    this.logger.log(
      `Journal entry #${id} (${entry.entry_number}) posted by user #${context.user_id}`,
    );
    return updated;
  }

  async void(id: number, options?: { reason?: string | null }) {
    const entry = await this.getEntry(id);
    const context = this.getContext();

    this.validateTransition(entry.status, 'voided');

    const placement = await this.resolveVoidPlacement(entry);

    // Create reversal entry and void the original in a transaction
    const result = await this.prisma.$transaction((tx: any) =>
      voidEntryWithReversal(
        tx,
        entry,
        {
          organization_id: context.organization_id!,
          user_id: context.user_id,
        },
        placement ?? undefined,
        options?.reason ?? null,
      ),
    );

    this.logger.log(
      `Journal entry #${id} (${entry.entry_number}) voided by user #${context.user_id}. ` +
        `Reversal entry created: ${result.reversal_entry.entry_number}`,
    );

    // Return the voided entry with full includes
    return this.getEntry(id);
  }

  /**
   * P-FQ6.2 B: where the reversal of `entry` is booked (see the exported
   * `resolveVoidPlacement`). `db` is additive (u3-02): a caller already inside
   * a transaction passes its `tx` so the reads see the same snapshot; without
   * it the scoped client is used, as before.
   *
   * QUI-1330: la reversión de un ajuste de conciliación lleva además la fecha
   * del original. Con la de hoy, el mes que se está conciliando se queda con
   * el gasto anulado.
   */
  resolveVoidPlacement(
    entry: VoidPlacementEntry,
    db?: VoidPlacementReader,
  ): Promise<VoidPlacement | null> {
    return resolveVoidPlacement(entry, db ?? this.prisma);
  }

  getValidTransitions(current_status: string): EntryStatus[] {
    return VALID_TRANSITIONS[current_status as EntryStatus] || [];
  }
}
