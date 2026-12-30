import { Component, computed, effect, inject, input, OnInit, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { map, Observable, of, Subscription, switchMap } from 'rxjs';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { TableAccountActions } from '../../account/table-account-actions.base';
import type { PaymentPendingView, SplitResult, Table, TableSession } from '../../interfaces';
import {
  accountStateFromSummary,
  buildTableMenuActions,
  permissionCheck,
  summaryIsEnough,
  TableAccountAction,
  TableAccountActionId,
  TableAccountState,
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
 * El menú sale con el resumen del plano si alcanza; si no, espera la cuenta para
 * no mostrar opciones que después desaparecen. Al elegir se vuelve a consultar:
 * se decide siempre con datos frescos, por si otra persona cobró, cerró o movió
 * la mesa mientras tanto.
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
        [loading]="waiting()"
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
  /** Se va a otra página: el plano recuerda dónde estaba para el regreso. */
  readonly leaving = output<void>();
  /** No queda nada por hacer aquí. */
  readonly finished = output<void>();

  readonly menuOpen = signal(true);
  /** Acción elegida mientras se consulta la cuenta. */
  readonly checking = signal<TableAccountActionId | null>(null);
  /** Después de cobrar: releer, preguntar si se cierra y cerrar. */
  private readonly settling = signal(false);
  private readonly currencyFormat = inject(CurrencyFormatService);
  /** Pagos por confirmar que la persona ya vio aquí: no se le repiten. */
  private readonly seenPending = new Set<number>();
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

  /** Llegó la cuenta con su división: antes de eso `session` puede estar a medias. */
  private readonly ready = signal(false);
  readonly waiting = computed(() => !this.ready() && !summaryIsEnough(this.table()));

  readonly actions = computed<TableAccountAction[]>(() => {
    if (this.waiting()) return [];
    return buildTableMenuActions(
      this.ready() ? this.menuState() : accountStateFromSummary(this.table(), this.accountState()),
      permissionCheck(this.authFacade.userPermissions(), this.authFacade.userRoles()),
    );
  });

  /**
   * La cuenta no dice qué preparados salen de inventario y no van a cocina; el
   * plano sí: si no cuenta ninguno por enviar, no se ofrece enviarlos.
   */
  private readonly menuState = computed<TableAccountState>(() => {
    const state = this.accountState();
    const nothingToFire =
      this.table().active_session?.account?.to_fire_count === 0 &&
      // QUI-1507: el plano solo cuenta platos.
      this.paperPendingIds().size === 0;
    return nothingToFire ? { ...state, pendingFire: 0 } : state;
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
    // Un cambio en otro equipo pudo dejar el menú sin nada que ofrecer.
    effect(() => {
      if (!this.ready() || !this.menuOpen() || this.checking() !== null) return;
      if (this.actions().length > 0) return;
      untracked(() => this.abandon('Esta mesa ya no tiene opciones disponibles.'));
    });
  }

  ngOnInit(): void {
    this.preload = this.fetchAccount().subscribe({
      next: (account) => {
        this.adopt(account);
        this.leaveIfGone();
      },
      error: (err: unknown) => {
        // Con el resumen basta: al elegir se consulta de nuevo y ahí se avisa.
        if (!this.waiting()) return;
        this.warnUnread(err);
        this.anchor().focus({ preventScroll: true });
        this.dismiss();
      },
    });
  }

  /** El menú pidió una acción: se consulta la cuenta y se decide con lo que diga. */
  choose(id: string): void {
    const action = this.actions().find((a) => a.id === id);
    if (!action || this.checking() !== null) return;
    this.checking.set(action.id);
    this.preload?.unsubscribe();
    this.fetchAccount()
      .pipe(
        switchMap((account) =>
          this.fetchPendingPayments(action.id, account).pipe(map((pending) => ({ account, pending }))),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: ({ account, pending }) => {
          this.checking.set(null);
          this.adopt(account);
          this.runIfStillPossible(action.id, pending);
        },
        error: (err: unknown) => {
          this.checking.set(null);
          this.warnUnread(err);
        },
      });
  }

  private warnUnread(err: unknown): void {
    this.toastService.error(
      typeof err === 'string' ? err : 'No se pudo consultar la cuenta. Intenta de nuevo.',
    );
  }

  dismiss(): void {
    this.menuOpen.set(false);
    this.finished.emit();
  }

  /** La cuenta se cerró o se pasó a otra mesa: se dice y se cierra el menú. */
  private leaveIfGone(): boolean {
    const session = this.session();
    if (!session || session.closed_at) {
      this.abandon('Esta mesa ya se cerró en otro equipo.');
      return true;
    }
    if (session.table_id !== this.table().id) {
      this.abandon(`Esta cuenta ya está en ${session.table?.name ?? 'otra mesa'}.`);
      return true;
    }
    return false;
  }

  private runIfStillPossible(id: TableAccountActionId, pending: PaymentPendingView[]): void {
    if (this.leaveIfGone()) return;
    if (!this.actions().some((a) => a.id === id)) {
      const reason = this.accountActions().find((a) => a.id === id)?.disabledReason;
      this.toastService.warning(reason ?? 'Esta acción ya no está disponible.');
      this.changed.emit();
      return;
    }
    this.menuOpen.set(false);
    // El foco vuelve al «⋯» antes de abrir la ventana: al cerrarla regresa ahí.
    this.anchor().focus({ preventScroll: true });
    if (pending.length > 0) {
      void this.askAboutPending(id, pending);
      return;
    }
    this.start(id);
  }

  private start(id: TableAccountActionId): void {
    this.acted = true;
    this.runAccountAction(id);
  }

  /**
   * El comensal ya pidió pagar y nadie lo ha confirmado. Dentro de la cuenta ese
   * aviso está a la vista; aquí se dice antes de abrir el cobro, porque al saldar
   * la cuenta ese pago se anula y la persona pagaría dos veces.
   */
  private async askAboutPending(id: TableAccountActionId, pending: PaymentPendingView[]): Promise<void> {
    pending.forEach((payment) => this.seenPending.add(payment.id));
    const total = this.currencyFormat.format(pending.reduce((sum, payment) => sum + Number(payment.amount), 0));
    const method = pending[0].method?.display_name;
    const one = pending.length === 1;
    const choice = await this.dialogService.confirmChoice({
      title: one ? 'Hay un pago por confirmar' : `Hay ${pending.length} pagos por confirmar`,
      message:
        (one
          ? `Se registró un pago de ${total}${method ? ` (${method})` : ''} que nadie ha confirmado.`
          : `Se registraron ${pending.length} pagos por ${total} que nadie ha confirmado.`) +
        ' Si cobras sin revisar, la persona podría pagar dos veces.',
      confirmText: one ? 'Revisar pago' : 'Revisar pagos',
      cancelText: 'Continuar sin revisar',
    });
    if (choice === 'cancel') {
      this.start(id);
      return;
    }
    if (choice === 'confirm') {
      // La cuenta muestra «por confirmar» a la vista, con su comprobante.
      this.leaving.emit();
      void this.router.navigate(['/admin/restaurant-ops/tables/session', this.accountSessionId()]);
    }
    this.finished.emit();
  }

  private abandon(reason: string): void {
    this.toastService.warning(reason);
    this.anchor().focus({ preventScroll: true });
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

  /** Solo para lo que lleva a cobrar. Si no se puede leer, no se cobra a ciegas. */
  private fetchPendingPayments(
    id: TableAccountActionId,
    { session, split }: FreshAccount,
  ): Observable<PaymentPendingView[]> {
    // Ya dividida, cada cuenta muestra ahí su pago por confirmar.
    const charges = id === 'pay' || id === 'room-charge' || (id === 'split' && !split);
    return charges && !session.closed_at
      ? this.tablesService.listPendingPayments(session.id)
      : of([]);
  }

  private adopt({ session, split }: FreshAccount): void {
    this.applyServerSession(session);
    this.seedKitchenStateFromOrder(session);
    this.onFinancialSplitLoaded(split);
    this.ready.set(true);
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

  /** El pago del comensal llegó con el cobro ya abierto. */
  protected override onAccountPaymentEvent(sessionId: number): void {
    if (!this.isPayOpen() && !this.isRoomChargeOpen()) return;
    this.tablesService
      .listPendingPayments(sessionId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (pending) => {
          const fresh = pending.filter((payment) => !this.seenPending.has(payment.id));
          if (fresh.length === 0 || (!this.isPayOpen() && !this.isRoomChargeOpen())) return;
          fresh.forEach((payment) => this.seenPending.add(payment.id));
          this.toastService.warning(
            'Acaba de llegar un pago por confirmar de esta mesa. Revísalo en la cuenta antes de cobrar.',
          );
        },
        error: () => undefined,
      });
  }

  protected override registerReports(): void {
    this.leaving.emit();
    super.registerReports();
  }

  protected override viewOrder(): void {
    this.leaving.emit();
    super.viewOrder();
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
    // Desde el plano no se ve la cuenta: hay que decir que el dinero sí entró.
    const paid = this.settling();
    this.settling.set(false);
    if (!paid) return super.onCloseFailed(err);
    const reason = typeof err === 'string' && err ? `: ${err}` : '.';
    this.toastService.warning(`Cobro realizado, pero la mesa no se pudo cerrar${reason}`);
  }
}
