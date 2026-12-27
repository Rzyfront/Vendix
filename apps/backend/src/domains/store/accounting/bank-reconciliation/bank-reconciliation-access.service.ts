import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalGateService } from '../../../../common/services/fiscal-gate.service';
import { FiscalScopeService } from '../../../../common/services/fiscal-scope.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  BankAccountAvailabilityRow,
  BankAccountPolicy,
  canModifyBankAccount,
  resolveBankAccountPolicy,
} from '../../../../common/helpers/bank-account-availability.helper';

/** Con qué se compara el banco: los libros, o ventas y gastos. */
export type ReconciliationBasis = 'ledger' | 'sales';

/**
 * QUI-1330 — interruptor por tienda de la conciliación bancaria nueva
 * (`store_settings.settings.bank_reconciliation.enabled`) y reglas de quién
 * concilia una cuenta compartida. QUI-1438: sin clave está encendida; solo la
 * apaga un `false` guardado.
 */
@Injectable()
export class BankReconciliationAccessService {
  private readonly logger = new Logger(BankReconciliationAccessService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScopeService: FiscalScopeService,
    private readonly fiscalGate: FiscalGateService,
  ) {}

  /**
   * Si no se puede leer el ajuste se avisa: elegir un flujo a ciegas podría
   * operar una conciliación con el método que no es.
   */
  async isEnabled(): Promise<boolean> {
    if (!RequestContextService.getContext()?.store_id) return false;
    const settings = await this.settings();
    if (settings === null) {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_SETTINGS_UNREADABLE,
      );
    }
    return settings.enabled !== false;
  }

  /**
   * P11: la tienda puede decidir que nadie reabre. En una cuenta con dueña
   * manda ella, aunque la persona esté en otra tienda.
   */
  async allowsReopen(owner_store_id?: number | null): Promise<boolean> {
    const settings = await this.settings(owner_store_id);
    return settings !== null && settings.allow_reopen !== false;
  }

  /** `null` = no se pudo leer. */
  private async settings(owner_store_id?: number | null): Promise<{
    enabled?: unknown;
    allow_reopen?: unknown;
  } | null> {
    const current = RequestContextService.getContext()?.store_id;
    const store_id = owner_store_id ?? current;
    if (!store_id) return null;
    try {
      // Quien llama ya comprobó que la cuenta de esa tienda está a su cargo.
      const db =
        store_id === current ? this.prisma : this.prisma.withoutScope();
      const row = await db.store_settings.findFirst({
        where: { store_id },
        select: { settings: true },
      });
      const settings = row?.settings as {
        bank_reconciliation?: { enabled?: unknown; allow_reopen?: unknown };
      } | null;
      return settings?.bank_reconciliation ?? {};
    } catch (error) {
      this.logger.warn(
        `Bank reconciliation switch unreadable for store ${store_id}: ${(error as Error).name}`,
      );
      return null;
    }
  }

  /** P1: sin contabilidad activa se cruza contra ventas y gastos. */
  async resolveBasis(): Promise<ReconciliationBasis> {
    const { organization_id, store_id } = await this.policy();
    return (await this.fiscalGate.isAreaEnabled(
      organization_id,
      store_id || null,
      'accounting',
    ))
      ? 'ledger'
      : 'sales';
  }

  async policy(): Promise<BankAccountPolicy> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new VendixHttpException(
        ErrorCodes.ORG_CONTEXT_001,
        'Se requiere contexto de organización para operar conciliaciones bancarias.',
      );
    }
    return resolveBankAccountPolicy(this.fiscalScopeService, {
      organization_id: context.organization_id,
      store_id: context.store_id ?? 0,
      context,
    });
  }

  /**
   * P12: una cuenta que usan varias tiendas la concilia un responsable de la
   * organización; las demás personas ven solo lo de su tienda.
   */
  async isResponsible(
    account: BankAccountAvailabilityRow,
    policy: BankAccountPolicy,
  ): Promise<boolean> {
    if (!canModifyBankAccount(account, policy)) return false;
    if (account.store_id !== null || policy.can_manage_organization_accounts) {
      return true;
    }
    return !(await this.isShared(account, policy.store_id));
  }

  /** ¿Otra tienda activa además de esta usa la cuenta? */
  async isShared(
    account: BankAccountAvailabilityRow,
    store_id: number,
  ): Promise<boolean> {
    if (account.store_id !== null) return false;
    if (account.available_in_all_stores === false) {
      return (account.store_assignments ?? []).some(
        (assignment) => assignment.store_id !== store_id,
      );
    }
    const others = await this.prisma.withoutScope().stores.count({
      where: {
        organization_id: account.organization_id,
        is_active: true,
        id: { not: store_id },
      },
    });
    return others > 0;
  }

  /**
   * P12: los saldos de una cuenta compartida no salen a quien no la concilia.
   * Con el interruptor apagado la cuenta se devuelve igual que siempre.
   */
  async hideBalances<T extends BankAccountAvailabilityRow>(
    accounts: T[],
  ): Promise<T[]> {
    if (accounts.length === 0 || !(await this.isEnabled())) return accounts;
    const policy = await this.policy();
    return Promise.all(
      accounts.map(async (account) =>
        (await this.isResponsible(account, policy))
          ? account
          : { ...account, opening_balance: null, current_balance: null },
      ),
    );
  }

  /** Líneas del banco que ve quien no es responsable: las de su tienda. */
  ownLinesWhere(store_id: number): Prisma.bank_transactionsWhereInput {
    const own_record = {
      OR: [
        { accounting_entry: { store_id } },
        { payment: { orders: { store_id } } },
        { expense: { store_id } },
      ],
    };
    return {
      OR: [
        { store_id },
        {
          bank_reconciliation_matches: {
            some: {
              OR: [
                own_record,
                // Un abono que junta ventas de varias tiendas no es de una.
                { items: { some: {}, every: own_record } },
              ],
            },
          },
        },
      ],
    };
  }
}
