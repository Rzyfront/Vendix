import { Component, computed, effect, input, OnInit, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { map, Observable, of, Subscription, switchMap } from 'rxjs';
import { TableAccountActions } from '../../account/table-account-actions.base';
import type { SplitResult, Table, TableSession } from '../../interfaces';
import {
  accountStateFromSummary,
  allowedAccountActions,
  buildTableAccountActions,
  permissionCheck,
  TableAccountAction,
  TableAccountActionId,
} from '../../utils/table-actions.util';
import { TableAccountWindowsComponent } from '../table-account-windows/table-account-windows.component';
import { TableActionsMenuComponent } from '../table-actions-menu/table-actions-menu.component';

interface FreshAccount {
  session: TableSession;
  split: SplitResult | null;
}

/**
 * QUI-1389 — menú «⋯» de una mesa con cuenta abierta, en el plano y en
 * «Ocupadas». Hereda las acciones de la cuenta y abre sus mismas ventanas aquí,
 * sin entrar a ella.
 *
 * El menú sale al instante con el resumen del plano y se corrige al llegar la
 * cuenta. Al elegir se vuelve a consultar: se decide siempre con datos frescos,
 * por si otra persona cobró, cerró o movió la mesa mientras tanto.
 */
@Component({
  selector: 'app-table-quick-actions',
  standalone: true,
  imports: [TableActionsMenuComponent, TableAccountWindowsComponent],
  template: `
    @if (menuOpen()) {
      <app-table-actions-menu
        [anchor]="anchor()"
        [label]="table().name"
        [actions]="actions()"
        [busyId]="checking()"
        (chosen)="choose($event)"
        (dismissed)="dismiss()"
      />
    }
    <app-table-account-windows [account]="this" />
  `,
})
export class TableQuickActionsComponent extends TableAccountActions implements OnInit {
  readonly table = input.required<Table>();
  readonly anchor = input.required<HTMLElement>();

  /** La mesa pudo cambiar: el plano se relee sin moverse. */
  readonly changed = output<void>();
  /** No queda nada por hacer aquí. */
  readonly finished = output<void>();

  readonly menuOpen = signal(true);
  /** Acción elegida mientras se consulta la cuenta. */
  readonly checking = signal<TableAccountActionId | null>(null);
  /** Después de cobrar: releer, preguntar si se cierra y cerrar. */
  private readonly settling = signal(false);
  private acted = false;
  private preload: Subscription | null = null;

  /** Hay algo en curso: el plano no debe retirar este componente. */
  readonly busy = computed(
    () =>
      this.isPaying() ||
      this.isFiring() ||
      this.isClosing() ||
      this.isAddingItems() ||
      this.isAssigningCustomer() ||
      this.isChargingRoom() ||
      this.ticketPrinting() ||
      this.settling(),
  );

  readonly actions = computed<TableAccountAction[]>(() => {
    const actions = this.session()
      ? this.accountActions()
      : buildTableAccountActions(
          accountStateFromSummary(this.table(), {
            checkoutEnabled: this.checkoutEnabled(),
            canChargeToRoom: this.canChargeToRoom(),
          }),
        );
    return allowedAccountActions(
      actions,
      permissionCheck(this.authFacade.userPermissions(), this.authFacade.userRoles()),
    );
  });

  constructor() {
    super();
    // Los cobros por cuenta se hacen dentro de la división: al cerrarla se relee.
    let splitWasOpen = false;
    effect(() => {
      const open = this.isSplitOpen();
      if (splitWasOpen && !open) {
        untracked(() => this.loadSession(this.accountSessionId(), { silent: true }));
      }
      splitWasOpen = open;
    });
  }

  ngOnInit(): void {
    this.preload = this.fetchAccount().subscribe({
      next: (account) => this.adopt(account),
      // Al elegir una acción se consulta de nuevo y ahí sí se avisa.
      error: () => undefined,
    });
  }

  /** El menú pidió una acción: se consulta la cuenta y se decide con lo que diga. */
  choose(id: string): void {
    const action = this.actions().find((a) => a.id === id);
    if (!action || this.checking() !== null) return;
    this.checking.set(action.id);
    this.preload?.unsubscribe();
    this.fetchAccount().subscribe({
      next: (account) => {
        this.checking.set(null);
        this.adopt(account);
        this.runIfStillPossible(action.id);
      },
      error: (err: unknown) => {
        this.checking.set(null);
        this.toastService.error(
          typeof err === 'string' ? err : 'No se pudo consultar la cuenta. Intenta de nuevo.',
        );
      },
    });
  }

  dismiss(): void {
    this.menuOpen.set(false);
    this.finished.emit();
  }

  private runIfStillPossible(id: TableAccountActionId): void {
    const session = this.session();
    if (!session || session.closed_at) {
      this.abandon('Esta mesa ya se cerró en otro equipo.');
      return;
    }
    if (session.table_id !== this.table().id) {
      this.abandon(`Esta cuenta ya está en ${session.table?.name ?? 'otra mesa'}.`);
      return;
    }
    const action = this.actions().find((a) => a.id === id);
    if (!action || action.disabled) {
      this.toastService.warning(action?.disabledReason ?? 'Esta acción ya no está disponible.');
      this.changed.emit();
      return;
    }
    this.menuOpen.set(false);
    // El foco vuelve al «⋯» antes de abrir la ventana: al cerrarla regresa ahí.
    this.anchor().focus({ preventScroll: true });
    this.acted = true;
    this.runAccountAction(id);
  }

  private abandon(reason: string): void {
    this.toastService.warning(reason);
    this.changed.emit();
    this.dismiss();
  }

  private fetchAccount(): Observable<FreshAccount> {
    return this.tablesService.getSession(this.accountSessionId()).pipe(
      switchMap((session) =>
        (session.closed_at ? of(null) : this.tablesService.getFinancialSplit(session.order_id)).pipe(
          map((split) => ({ session, split })),
        ),
      ),
      takeUntilDestroyed(this.destroyRef),
    );
  }

  private adopt({ session, split }: FreshAccount): void {
    this.applyServerSession(session);
    this.seedKitchenStateFromOrder(session);
    this.onFinancialSplitLoaded(split);
  }

  // ── Lo que cambia por estar sobre el plano ──────────────────────────────

  protected override accountSessionId(): number {
    return this.table().active_session?.id ?? 0;
  }

  /** Cada respuesta del servidor tras una acción refresca también el plano. */
  protected override applyServerSession(incoming: TableSession): void {
    super.applyServerSession(incoming);
    if (this.acted) this.changed.emit();
  }

  /** El plano es la misma pantalla: no hay proceso que sacar del historial. */
  protected override finishScreen(): void {}

  /** Ya se está en el plano. */
  protected override leaveToFloor(): void {
    this.settling.set(false);
    this.changed.emit();
    this.finished.emit();
  }

  /** «Volver a asignar mesa» solo existe en la cuenta cerrada. */
  protected override loadReassignmentEvidence(_orderId: number): void {}

  protected override afterTablePayment(sessionId: number): void {
    this.settling.set(true);
    super.afterTablePayment(sessionId);
  }

  protected override onCloseFailed(err: unknown): void {
    this.settling.set(false);
    super.onCloseFailed(err);
  }
}
