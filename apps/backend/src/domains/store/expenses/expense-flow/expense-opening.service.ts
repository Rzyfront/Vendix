import { Injectable, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { FiscalGateService } from '../../../../common/services/fiscal-gate.service';
import { FiscalScopeService } from '../../../../common/services/fiscal-scope.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  OPENING_SOURCE_TYPE,
  findExistingOpenings,
} from '../../accounting/journal-entries/journal-entries.service';
import { MANUAL_ENTRY_MARKS } from '../../accounting/source-documents/source-document-registry';
import { readEntryChains } from '../../imports/accounting/entry-reversal-chain';
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';

/**
 * Gastos con fecha hasta el corte de los saldos iniciales
 * (odd/tasks/importador-universal.md §5.3.3, PERLA-E215C punto 5; u5-41).
 *
 * Como dueño que cargó sus saldos iniciales, quiero que Vendix me pregunte por
 * los gastos anteriores a ese corte, para no contar dos veces el gasto, su
 * deuda y, si lo pago, la salida de caja.
 *
 * Una sola regla, que leen la importación (al revisar y al cargar) y la
 * aprobación: el corte de los saldos iniciales vivos del libro donde queda el
 * asiento de `expense.approved`. Sin asiento automático no hay nada que contar
 * dos veces y no se pregunta.
 */

export interface ExpenseBooksTenant {
  store_id: number;
  organization_id: number;
}

/** Unos saldos iniciales que hoy cuentan en el libro. */
export interface LiveOpening {
  entry_id: number;
  /** AAAA-MM-DD. */
  cutoff: string;
}

type Db = Prisma.TransactionClient;

/** `AAAA-MM-DD` → `dd/mm/aaaa`. */
export const openingDay = (cutoff: string): string =>
  cutoff.split('-').reverse().join('/');

/** `expense_date` guarda solo el día (medianoche sin zona). */
export const expenseDay = (expense_date: Date): string =>
  expense_date.toISOString().slice(0, 10);

/** Lo que la persona lee al aprobar (texto de Perla). */
export const expenseBeforeOpeningText = (cutoff: string): string =>
  `Este gasto es anterior a tus saldos iniciales (corte ${openingDay(cutoff)}). Si ya está incluido, anúlalo. Si no, continúa.`;

/** El corte que cubre más gastos: el último. */
export const lastCutoff = (cutoffs: readonly string[]): string | null =>
  cutoffs.reduce<string | null>(
    (last, cutoff) => (last === null || cutoff > last ? cutoff : last),
    null,
  );

@Injectable()
export class ExpenseOpeningService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly fiscalGate: FiscalGateService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {}

  /**
   * Saldos iniciales vivos del libro donde queda el asiento de un gasto de
   * esta tienda; ninguno si aprobarlo no crea asiento. Unos anulados no
   * cuentan, salvo que su anulación también se haya anulado.
   */
  async liveOpenings(
    tenant: ExpenseBooksTenant,
    db: Db = this.root(),
  ): Promise<LiveOpening[]> {
    const accounting_entity_id = (await this.bookOf(tenant, db))
      ?.accounting_entity_id;
    if (!accounting_entity_id) return [];
    const scope = {
      organization_id: tenant.organization_id,
      accounting_entity_id,
    };
    const posted = (await findExistingOpenings(db, scope)).filter(
      (opening) => opening.status === 'posted',
    );
    const voided = await db.accounting_entries.findMany({
      where: {
        ...scope,
        status: 'voided',
        source_type: { in: [OPENING_SOURCE_TYPE, MANUAL_ENTRY_MARKS.opening] },
      },
      select: { id: true, entry_date: true },
    });
    const chains = await readEntryChains(
      db,
      scope,
      voided.map(({ id }) => id),
    );
    return [
      ...posted.map(({ entry_id, entry_date }) => ({
        entry_id,
        cutoff: entry_date,
      })),
      ...voided
        .filter(({ id }) => chains.get(id)?.kind === 'live')
        .map(({ id, entry_date }) => ({
          entry_id: id,
          cutoff: expenseDay(entry_date),
        })),
    ];
  }

  /**
   * Libro donde queda el asiento de aprobar un gasto de esta tienda, con los
   * mismos interruptores que lee ese asiento. `null` = no se crea ninguno;
   * `accounting_entity_id: null` = la tienda todavía no tiene libro.
   */
  async bookOf(
    tenant: ExpenseBooksTenant,
    db: Db = this.root(),
  ): Promise<{ accounting_entity_id: number | null } | null> {
    const { organization_id, store_id } = tenant;
    // Si no se puede leer, falla: un «apagado» supuesto aprobaría sin preguntar.
    const on = await this.fiscalGate.isSubflowEnabled(
      organization_id,
      store_id,
      'expenses',
      db,
      'throw',
    );
    if (!on) return null;
    if (
      this.planFeatures &&
      !(await this.planFeatures.isEnabled('auto_accounting', store_id))
    ) {
      return null;
    }
    return {
      accounting_entity_id: await this.fiscalScope.findFiscalAccountingEntityId({
        ...tenant,
        tx: db,
      }),
    };
  }

  /**
   * Corte que hay que confirmar antes de aprobar este gasto; `null` = se
   * aprueba como siempre. Solo los importados: los reconoce por la fila que
   * dejó la importación, nunca por las notas.
   */
  async cutoffToConfirm(
    expense: { id: number; expense_date: Date },
    tenant: ExpenseBooksTenant,
  ): Promise<string | null> {
    const db = this.root();
    const imported = await db.import_run_items.findFirst({
      where: {
        store_id: tenant.store_id,
        entity: 'expenses',
        entity_id: expense.id,
        action: 'created',
        revert_status: { not: 'reverted' },
      },
      select: { id: true },
    });
    if (!imported) return null;
    const cutoff = lastCutoff(
      (await this.liveOpenings(tenant, db)).map((opening) => opening.cutoff),
    );
    return cutoff !== null && expenseDay(expense.expense_date) <= cutoff
      ? cutoff
      : null;
  }

  private root(): Db {
    return this.prisma.withoutScope() as unknown as Db;
  }
}
