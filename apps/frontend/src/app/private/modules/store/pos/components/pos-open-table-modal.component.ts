import {
  Component,
  input,
  output,
  effect,
  untracked,
  inject,
  signal,
  DestroyRef,
  ElementRef,
  computed,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { FormBuilder, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { interval, Subscription, timeout, TimeoutError } from 'rxjs';
import {
  ButtonComponent,
  ModalComponent,
  IconComponent,
  InputComponent,
} from '../../../../../shared/components';
import {
  PosRestaurantIntegrationService,
  OpenTableSessionResult,
} from '../services/pos-restaurant-integration.service';
import { PosCustomer } from '../services/pos-customer.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { STORE_TIMEZONE } from '../../../../../shared/services/store-timezone.token';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ERROR_MESSAGES } from '../../../../../core/utils/error-messages';
import type { Table } from '../../restaurant-ops/tables/interfaces';
import { TableTileComponent } from '../../restaurant-ops/tables/components/table-tile/table-tile.component';
import { permissionCheck } from '../../restaurant-ops/tables/utils/table-actions.util';
import { isoToStoreLocalInput } from '../../reservations/components/service-stations/station-clock.util';
import {
  groupPickerTables,
  isPickable,
  type PickerAccount,
  pickerAccountOf,
  pickerStatusOf,
  type PickerTable,
  pickerZones,
  searchPickerTables,
  toPickerTables,
} from './pos-table-picker.util';

/** Cada cuánto se releen las mesas mientras se elige. */
export const TABLE_PICKER_REFRESH_MS = 10_000;
/** Espera máxima al comprobar la mesa antes de usarla. */
export const TABLE_PICKER_CHECK_MS = 8_000;
/** Espera máxima al quitar la cuenta de una mesa. */
export const TABLE_PICKER_CLOSE_MS = 15_000;
/** Mismo límite con el que `app-modal` pasa a ocupar toda la pantalla. */
const PHONE = '(max-width: 767px)';

/** Filtro de zona: `undefined` = todas; `null` = mesas sin zona. */
type ZoneFilter = string | null | undefined;

/**
 * QUI-1434 — «Elegir mesa»: primero las disponibles, después las que están en
 * limpieza y al final las ocupadas y reservadas. Dentro de cada grupo, el orden
 * del plano (el servidor ya las manda así).
 *
 * Al cobrar (`selectOnly`), tocar una libre la elige y cierra. Una ocupada queda
 * marcada: se ve de quién es la cuenta y, tras confirmar, se quita de la mesa.
 */
@Component({
  selector: 'app-pos-open-table-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ButtonComponent,
    ModalComponent,
    InputComponent,
    IconComponent,
    TableTileComponent,
  ],
  templateUrl: './pos-open-table-modal.component.html',
  styleUrl: './pos-open-table-modal.component.scss',
  host: { '(keydown)': 'keepKeys($event)' },
})
export class PosOpenTableModalComponent {
  private destroyRef = inject(DestroyRef);
  private fb = inject(FormBuilder);
  private integration = inject(PosRestaurantIntegrationService);
  private settingsFacade = inject(StoreSettingsFacade);
  private toastService = inject(ToastService);
  private readonly authFacade = inject(AuthFacade);
  private readonly router = inject(Router);
  private readonly storeTimezone = inject(STORE_TIMEZONE);
  private readonly currency = inject(CurrencyFormatService);

  private readonly scroller = viewChild<ElementRef<HTMLElement>>('scroller');

  readonly isOpen = input<boolean>(false);
  readonly isOpenChange = output<boolean>();
  /**
   * Optional customer to bind to the new table session's draft order
   * (Bug 3 / Fase K). When provided, the session is opened with this
   * customer's id; otherwise the backend falls back to the opening
   * user (legacy behavior).
   */
  readonly customer = input<PosCustomer | null>(null);
  /**
   * QUI-535 — modo **selección pura**. Cuando es `true`, elegir NO abre la mesa
   * en el servidor: solo emite la {@link Table} elegida por {@link tableSelected} y
   * cierra. El picker es un selector, no una acción de escritura — mientras el
   * operador elige, el sistema no toma ninguna decisión irreversible sobre la
   * mesa (la sesión se abre y se cierra dentro de la transacción del cobro). La
   * única excepción es «Reemplazar mesa», que se confirma aparte.
   * Con `false` (default) se preserva el comportamiento histórico con `POST`,
   * que es el que usa el módulo de mesas para abrir cuentas explícitamente.
   */
  readonly selectOnly = input<boolean>(false);
  /** La mesa que ya tiene esta venta: sale marcada al abrir. */
  readonly currentTableId = input<number | null>(null);
  readonly sessionOpened = output<OpenTableSessionResult>();
  /** Emitido solo en modo {@link selectOnly}: la mesa completa seleccionada. */
  readonly tableSelected = output<Table>();

  readonly tables = signal<Table[]>([]);
  readonly loading = signal(false);
  readonly submitting = signal(false);
  readonly selectedTableId = signal<number | null>(null);
  readonly selectedZone = signal<ZoneFilter>(undefined);
  readonly term = signal('');
  /** Las mesas no cargaron: no es lo mismo que no tener mesas. */
  readonly loadFailed = signal(false);
  /** Lo que la persona debe saber antes de seguir: la mesa elegida ya no sirve. */
  readonly notice = signal<string | null>(null);

  readonly form: FormGroup = this.fb.group({
    guest_count: [null],
  });

  private readonly now = signal(Date.now());
  private readonly items = computed<PickerTable[]>(() => {
    const now = this.now();
    return toPickerTables(
      this.tables(),
      now,
      isoToStoreLocalInput(new Date(now).toISOString(), this.storeTimezone()),
    );
  });

  readonly availableCount = computed(
    () => this.items().filter((item) => item.status === 'available').length,
  );
  readonly zones = computed(() => pickerZones(this.items()));
  /** La zona elegida puede desaparecer si alguien edita las mesas. */
  readonly zone = computed<ZoneFilter>(() => {
    const zone = this.selectedZone();
    return this.zones().some((option) => option.zone === zone) ? zone : undefined;
  });
  readonly zoneLabel = computed(
    () => this.zones().find((option) => option.zone === this.zone())?.label ?? '',
  );
  readonly hasTerm = computed(() => this.term().trim() !== '');

  readonly groups = computed(() => {
    const zone = this.zone();
    const inZone = zone === undefined ? this.items() : this.items().filter((item) => item.zone === zone);
    return groupPickerTables(searchPickerTables(inZone, this.term()));
  });
  /** Las que se pueden elegir, en el orden en que se ven. */
  readonly choices = computed(() => [...this.groups().available, ...this.groups().cleaning]);
  readonly sections = computed(() => {
    const { available, cleaning } = this.groups();
    return [
      { tone: 'available', title: 'Disponibles', aside: null, items: available },
      { tone: 'cleaning', title: 'En limpieza', aside: 'Se pueden usar', items: cleaning },
    ].filter((section) => section.items.length > 0);
  });
  readonly resultCount = computed(() => this.choices().length + this.groups().unavailable.length);

  readonly isPhone = signal(matchMedia(PHONE).matches);
  private readonly expanded = signal(false);
  /** En celular vienen plegadas; al buscar se ven, para saber por qué no está. */
  readonly showsUnavailable = computed(
    () =>
      !this.isPhone() ||
      this.expanded() ||
      this.hasTerm() ||
      this.groups().unavailable.some((item) => item.id === this.selectedTableId()),
  );

  /** Fila completa de la mesa elegida (la fuente del nombre y la zona). */
  readonly selectedTable = computed<Table | null>(() => this.selectedItem()?.table ?? null);
  readonly selectedItem = computed<PickerTable | null>(
    () => this.items().find((item) => item.id === this.selectedTableId()) ?? null,
  );
  /** La última tarjeta con foco: moverse con las flechas no elige. */
  readonly focusedId = signal<number | null>(null);
  /** Las que se pueden tocar, en el orden en que se ven. */
  private readonly touchable = computed(() => [
    ...this.choices(),
    ...(this.showsUnavailable() ? this.groups().unavailable.filter((item) => this.canTouch(item)) : []),
  ]);
  /** Con Tab se llega a una sola tarjeta; entre ellas se va con las flechas. */
  readonly tabStopId = computed(() => {
    const ids = this.touchable().map((item) => item.id);
    return [this.focusedId(), this.selectedTableId()].find((id) => id !== null && ids.includes(id)) ?? ids[0] ?? null;
  });

  // ── Reemplazar una mesa ocupada ──────────────────────────────────────────
  /** La cuenta de la mesa ocupada que está marcada. */
  readonly account = computed<PickerAccount | null>(() => {
    const item = this.selectedItem();
    if (!this.selectOnly() || !item || this.isUsable(item.table)) return null;
    return pickerAccountOf(item.table, (amount) => this.currency.format(amount));
  });
  /** Ocupada y marcada, tenga o no una cuenta que se pueda quitar. */
  readonly occupiedItem = computed(() => {
    const item = this.selectedItem();
    return this.selectOnly() && item && !this.isUsable(item.table) ? item : null;
  });
  private readonly canCloseAccounts = computed(() =>
    permissionCheck(this.authFacade.userPermissions(), this.authFacade.userRoles())('store:table_sessions:update'),
  );
  readonly canReplace = computed(() => this.account() !== null && this.canCloseAccounts());
  /** Por qué no se puede reemplazar, antes de intentarlo. */
  readonly blockedReason = computed(() => {
    if (!this.occupiedItem() || this.canReplace()) return null;
    return this.account()
      ? 'No tienes permiso para quitar la cuenta de esta mesa. Elige otra.'
      : 'Está marcada como ocupada, sin una cuenta abierta. Cambia su estado en Mesas o elige otra.';
  });
  /** Lo que se está confirmando, tal como se vio. */
  readonly confirming = signal<{ item: PickerTable; account: PickerAccount } | null>(null);
  /** Quitando la cuenta: ya no se puede cancelar a medias. */
  readonly closing = signal(false);
  readonly mayClose = (): boolean => !this.closing();

  readonly canCreateTables = computed(() =>
    permissionCheck(this.authFacade.userPermissions(), this.authFacade.userRoles())('store:tables:create'),
  );

  // ── Copy por modo (selección vs apertura con POST) ───────────────────────
  readonly modalTitle = computed(() =>
    this.selectOnly() ? 'Elegir mesa' : 'Abrir mesa',
  );
  readonly modalSubtitle = computed(() => {
    const total = this.items().length;
    if (total === 0) return '';
    const available = this.availableCount();
    return `${available} ${available === 1 ? 'disponible' : 'disponibles'} de ${total}`;
  });
  readonly confirmLabel = computed(() => {
    return this.submitting() ? 'Abriendo…' : `Abrir ${this.selectedItem()?.title ?? 'mesa'}`;
  });

  /** Lectura de mesas en curso: la carga, el refresco o la comprobación. */
  private read: Subscription | null = null;
  private refresh: Subscription | null = null;

  /**
   * Anonymous-sale gate (same rule as the POS payment interface). A table
   * can only be opened without a client when `pos.allow_anonymous_sales` is
   * enabled; otherwise the backend rejects with 422
   * (`TABLE_SESSION_CUSTOMER_REQUIRED`). The `customer` is supplied by the
   * parent POS component.
   */
  readonly allowAnonymousSales = computed(
    () => this.settingsFacade.pos()?.allow_anonymous_sales ?? false,
  );
  readonly hasCustomer = computed<boolean>(() => {
    const c = this.customer();
    return !!c && Number.isFinite(Number(c.id)) && Number(c.id) > 0;
  });
  /** True when the client requirement is satisfied (anon allowed OR client set). */
  readonly customerRequirementMet = computed(
    () => this.allowAnonymousSales() || this.hasCustomer(),
  );

  /** Solo para «Abrir mesa», donde el backend exige cliente (`TABLE_SESSION_CUSTOMER_REQUIRED`). */
  readonly canConfirm = computed(() => this.selectedTableId() != null && this.customerRequirementMet());

  constructor() {
    effect(() => {
      const open = this.isOpen();
      untracked(() => {
        // Al cerrar se abandona la comprobación: cancelar nunca deja mesa elegida.
        this.stopReading();
        if (!open) return;
        this.reset();
        this.loadTables();
        this.refresh = interval(TABLE_PICKER_REFRESH_MS).subscribe(() => this.refreshTables());
      });
    });

    const phone = matchMedia(PHONE);
    const onResize = (): void => this.isPhone.set(phone.matches);
    phone.addEventListener('change', onResize);
    // Si el foco se pierde (`body`), el cobro que está debajo no debe actuar.
    const onKey = (event: KeyboardEvent): void => {
      if (this.isOpen() && event.target === document.body) this.keepKeys(event);
    };
    document.addEventListener('keydown', onKey, true);
    this.destroyRef.onDestroy(() => {
      this.stopReading();
      phone.removeEventListener('change', onResize);
      document.removeEventListener('keydown', onKey, true);
    });
  }

  /**
   * Esta ventana vive dentro del cobro, que escucha Enter y las flechas en
   * `document` para avanzar y cobrar: aquí esas teclas solo son para elegir.
   * Escape y Tab sí siguen: los atiende `app-modal`.
   */
  keepKeys(event: KeyboardEvent): void {
    if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation();
  }

  private stopReading(): void {
    this.read?.unsubscribe();
    this.read = null;
    this.refresh?.unsubscribe();
    this.refresh = null;
    if (this.selectOnly()) this.submitting.set(false);
  }

  private reset(): void {
    this.tables.set([]);
    this.selectedTableId.set(this.selectOnly() ? this.currentTableId() : null);
    this.focusedId.set(null);
    this.confirming.set(null);
    this.selectedZone.set(undefined);
    this.term.set('');
    this.expanded.set(false);
    this.notice.set(null);
    this.now.set(Date.now());
    this.form.reset({ guest_count: null });
  }

  loadTables(): void {
    this.loading.set(true);
    this.loadFailed.set(false);
    this.read?.unsubscribe();
    this.read = this.integration.listTables().subscribe({
      next: (tables) => {
        this.loading.set(false);
        this.applyTables(tables);
      },
      error: (err) => {
        this.loading.set(false);
        this.loadFailed.set(true);
        this.toastService.error(this.messageOf(err));
      },
    });
  }

  /** El servicio de mesas ya entrega el motivo como texto. */
  private messageOf(err: unknown): string {
    return typeof err === 'string' ? err : extractApiErrorMessage(err);
  }

  /** Relee sin que se note; si falla, queda lo que ya estaba en pantalla. */
  private refreshTables(): void {
    this.now.set(Date.now());
    const busy = this.submitting() || (this.read !== null && !this.read.closed);
    if (busy || this.loadFailed() || document.hidden) return;
    this.read = this.integration.listTables().subscribe({
      next: (tables) => this.applyTables(tables),
      error: () => undefined,
    });
  }

  /** Mesas recién leídas. Si la marcada cambió de estado, la suelta y avisa. */
  private applyTables(tables: Table[] | null): void {
    const before = this.selectedItem();
    const seen = this.confirming()?.account.key;
    this.now.set(Date.now());
    this.tables.set(tables ?? []);
    if (!before) return;
    const wasUsable = this.isUsable(before.table);
    const table = this.tables().find((row) => row.id === before.id);
    if (table && wasUsable && this.isUsable(table)) return;
    if (table && !wasUsable && pickerStatusOf(table) === 'occupied') {
      if (seen !== undefined && this.account()?.key !== seen) this.warnAccountChanged(before.title);
      return;
    }
    this.confirming.set(null);
    this.unmark(before.id);
    if (table && !wasUsable && this.isUsable(table)) {
      this.notice.set(`${before.title} ya quedó libre. Tócala para elegirla.`);
      return;
    }
    const what = !table
      ? 'ya no existe'
      : pickerStatusOf(table) === 'reserved'
        ? 'acaba de quedar reservada'
        : 'se acaba de ocupar';
    this.notice.set(`${before.title} ${what}. Elige otra.`);
  }

  private warnAccountChanged(title: string): void {
    this.confirming.set(null);
    this.notice.set(`La cuenta de ${title} acaba de cambiar. Revísala antes de reemplazarla.`);
  }

  /** Vuelve a quedar marcada la mesa que ya tenía la venta, si era otra. */
  private unmark(id: number): void {
    const current = this.selectOnly() ? this.currentTableId() : null;
    this.selectedTableId.set(current === id ? null : current);
  }

  /** La cuenta abierta en la mesa es la misma que está atendiendo este cobro. */
  private isOwn(table: Table): boolean {
    const own = this.integration.currentTableSession()?.id;
    return own != null && table.active_session?.id === own;
  }

  private isUsable(table: Table): boolean {
    return isPickable(table) || (this.selectOnly() && this.isOwn(table));
  }

  /** Las reservadas nunca; las ocupadas, solo al elegir mesa para una venta. */
  canTouch(item: PickerTable): boolean {
    return item.selectable || (this.selectOnly() && item.status === 'occupied');
  }

  onPickTable(item: PickerTable): void {
    if (this.submitting() || this.confirming() || !this.canTouch(item)) return;
    this.notice.set(null);
    this.focusedId.set(item.id);
    this.selectedTableId.set(item.id);
    if (this.selectOnly() && this.isUsable(item.table)) this.useTable(item);
  }

  onZone(zone: ZoneFilter): void {
    this.selectedZone.set(zone);
    this.scrollToTop();
  }

  onSearch(term: string): void {
    this.term.set(term);
    this.scrollToTop();
  }

  /** Enter en el buscador es tocar la mesa, si solo una coincide. */
  onSearchEnter(event: Event): void {
    event.preventDefault();
    const [only, ...others] = this.touchable();
    if (this.hasTerm() && only && others.length === 0) this.onPickTable(only);
  }

  /** La rueda del ratón desliza las zonas; en los extremos sigue de largo. */
  onZonesWheel(event: WheelEvent): void {
    const row = event.currentTarget as HTMLElement;
    if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    const step = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? event.deltaY : event.deltaY * 32;
    const before = row.scrollLeft;
    row.scrollLeft += step;
    if (row.scrollLeft !== before) event.preventDefault();
  }

  /** Flechas, Inicio y Fin entre zonas: mueven el foco, Enter o espacio filtran. */
  onZonesKeydown(event: KeyboardEvent): void {
    const zones = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('.zone'));
    const index = zones.indexOf(event.target as HTMLElement);
    const target = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: zones.length - 1 }[event.key];
    if (index < 0 || target === undefined) return;
    event.preventDefault();
    zones[target]?.focus();
  }

  /** Una zona cortada por el borde se muestra entera al llegar a ella. */
  revealZone(event: Event): void {
    (event.currentTarget as HTMLElement).scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  toggleUnavailable(): void {
    this.expanded.update((expanded) => !expanded);
  }

  /** Flechas entre tarjetas: izquierda y derecha, y a la fila de arriba o abajo. */
  onGridKeydown(event: KeyboardEvent): void {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const cards = Array.from(
      (event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="radio"]'),
    );
    const index = cards.indexOf(event.target as HTMLElement);
    if (index < 0) return;
    const next = this.neighbor(cards, index, event.key);
    next?.focus();
  }

  private neighbor(cards: HTMLElement[], index: number, key: string): HTMLElement | undefined {
    if (key === 'ArrowLeft') return cards[index - 1];
    if (key === 'ArrowRight') return cards[index + 1];
    const from = cards[index].getBoundingClientRect();
    const down = key === 'ArrowDown';
    const beyond = down ? cards.slice(index + 1) : cards.slice(0, index).reverse();
    const row = beyond.find((card) => Math.abs(card.getBoundingClientRect().top - from.top) > 1);
    if (!row) return undefined;
    const top = row.getBoundingClientRect().top;
    const gap = (card: HTMLElement): number => Math.abs(card.getBoundingClientRect().left - from.left);
    return beyond
      .filter((card) => Math.abs(card.getBoundingClientRect().top - top) <= 1)
      .reduce((best, card) => (gap(card) < gap(best) ? card : best));
  }

  private scrollToTop(): void {
    this.scroller()?.nativeElement.scrollTo({ top: 0, behavior: 'instant' });
  }

  goToCreateTables(): void {
    this.isOpenChange.emit(false);
    void this.router.navigate(['/admin/restaurant-ops/tables/manage']);
  }

  onModalChange(open: boolean): void {
    if (!open) this.onCancel();
  }

  onCancel(): void {
    if (!this.closing()) this.isOpenChange.emit(false);
  }

  onConfirm(): void {
    const tableId = this.selectedTableId();
    if (this.selectOnly() || tableId == null || !this.canConfirm() || this.submitting()) return;

    this.read?.unsubscribe();
    this.submitting.set(true);
    const rawGuest = this.form.value.guest_count;
    const guestCount = rawGuest == null || rawGuest === '' ? undefined : Number(rawGuest);
    // Bug 3 (Fase K): forward the optional customer so the table
    // session's draft order is linked to the picked client (or stays
    // anonymous when none was chosen).
    const customer = this.customer();
    const customerId =
      customer && Number.isFinite(Number(customer.id)) && Number(customer.id) > 0
        ? Number(customer.id)
        : undefined;
    this.integration
      .openTableSession({
        table_id: tableId,
        guest_count: guestCount,
        ...(customerId ? { customer_id: customerId } : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.submitting.set(false);
          this.toastService.success('Mesa abierta correctamente');
          // The POST succeeds even when the table was still marked cleaning.
          // Keep the warning non-blocking: no confirmation or second request.
          if ((result as OpenTableSessionResult & { previous_table_status?: string }).previous_table_status === 'cleaning') {
            this.toastService.warning(
              ERROR_MESSAGES['TABLE_REOPENED_FROM_CLEANING_001'],
              undefined,
              5000,
            );
          }
          this.selectedTableId.set(null);
          this.sessionOpened.emit(result);
          this.isOpenChange.emit(false);
        },
        error: (err) => {
          this.submitting.set(false);
          const rawMsg = this.messageOf(err);
          this.toastService.warning(
            rawMsg.toLowerCase().includes('abierta') ||
              rawMsg.toLowerCase().includes('open') ||
              rawMsg.toLowerCase().includes('ocupad')
              ? 'Esta mesa ya fue abierta por otro mesero.'
              : rawMsg,
          );
          this.selectedTableId.set(null);
          this.refreshTables();
        },
      });
  }

  /**
   * QUI-535 — modo selección: cero escrituras, emite la mesa completa. Antes se
   * vuelve a leer: al cobrar en una mesa que alguien acaba de abrir, el servidor
   * carga la venta a esa cuenta. Si no se puede comprobar, no se usa.
   */
  private useTable({ id, title }: PickerTable): void {
    this.submitting.set(true);
    this.read?.unsubscribe();
    this.read = this.integration
      .listTables()
      .pipe(timeout(TABLE_PICKER_CHECK_MS))
      .subscribe({
        next: (tables) => {
          this.submitting.set(false);
          this.applyTables(tables);
          const table = this.selectedTable();
          if (table?.id === id && this.isUsable(table)) this.choose(table);
        },
        error: () => {
          this.submitting.set(false);
          this.unmark(id);
          this.notice.set(`No pudimos comprobar que ${title} siga libre. Inténtalo otra vez.`);
        },
      });
  }

  private choose(table: Table): void {
    // Un segundo toque antes de que la ventana desaparezca no vuelve a elegir.
    this.submitting.set(true);
    this.tableSelected.emit(table);
    this.isOpenChange.emit(false);
  }

  askReplace(): void {
    const item = this.occupiedItem();
    const account = this.account();
    if (!item || !account || !this.canReplace() || this.submitting()) return;
    this.notice.set(null);
    this.confirming.set({ item, account });
  }

  onConfirmChange(open: boolean): void {
    if (!open) this.confirming.set(null);
  }

  /** Quita la cuenta solo si sigue siendo la que se confirmó. */
  replaceTable(): void {
    const asked = this.confirming();
    if (!asked || this.submitting()) return;
    this.submitting.set(true);
    this.read?.unsubscribe();
    this.read = this.integration
      .listTables()
      .pipe(timeout(TABLE_PICKER_CHECK_MS))
      .subscribe({
        next: (tables) => {
          this.applyTables(tables);
          // Si algo cambió, `applyTables` ya cerró la pregunta y dijo qué pasó.
          if (this.confirming() !== asked) {
            this.submitting.set(false);
            return;
          }
          this.confirming.set(null);
          this.closeAccount(asked.item.title, asked.account);
        },
        error: () => {
          this.submitting.set(false);
          this.confirming.set(null);
          this.notice.set(`No pudimos comprobar la cuenta de ${asked.item.title}. No se cambió nada: inténtalo otra vez.`);
        },
      });
  }

  /** El cierre de siempre: la orden no se cancela ni se cobra, solo queda sin mesa. */
  private closeAccount(title: string, account: PickerAccount): void {
    const table = this.selectedTable();
    this.closing.set(true);
    this.integration
      .closeTableSession(account.sessionId)
      .pipe(timeout(TABLE_PICKER_CLOSE_MS), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.closing.set(false);
          this.submitting.set(false);
          if (!table || !this.isOpen()) return;
          this.choose({ ...table, status: 'cleaning', effective_status: 'cleaning', active_session: null });
        },
        error: (err: unknown) => {
          this.closing.set(false);
          this.submitting.set(false);
          this.notice.set(`No se reemplazó ${title}. ${this.closeErrorOf(err, account)}`);
          this.refreshTables();
        },
      });
  }

  private closeErrorOf(err: unknown, account: PickerAccount): string {
    if (err instanceof TimeoutError) return 'El servidor no respondió: inténtalo otra vez.';
    const reason = this.messageOf(err);
    // El motivo del servidor trae el saldo: no se le muestra a quien no ve montos.
    return account.due === null ? reason.replace(/falta cobrar [^a-záéíóúñ]*\d/i, 'tiene saldo por cobrar') : reason;
  }
}
