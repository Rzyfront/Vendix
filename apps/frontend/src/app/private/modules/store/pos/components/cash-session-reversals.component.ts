import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NgTemplateOutlet } from '@angular/common';
import { RouterLink } from '@angular/router';
import { ButtonComponent, IconComponent } from '../../../../../shared/components';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { formatPanelDateTime } from '../../../../../shared/utils/date.util';
import { extractApiError } from '../../../../../shared/utils/http-error.util';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import {
  CashCloseReversals,
  PosCashRegisterService,
  ReversalOutcome,
  SessionReversalGroup,
  SessionReversalItem,
  SessionReversalKind,
  inBothGroupsNote,
  unassignedNote,
  uncertainNote,
} from '../services/pos-cash-register.service';

const PAGE_SIZE = 20;

interface ListState {
  rows: SessionReversalGroup[];
  total: number;
  page: number;
  loading: boolean;
  failed: boolean;
}

const EMPTY: ListState = { rows: [], total: 0, page: 0, loading: false, failed: false };

const OUTCOMES: { value: ReversalOutcome; label: string }[] = [
  { value: 'returned', label: 'Volvió a inventario' },
  { value: 'lost', label: 'Se dio de baja o se perdió' },
  { value: 'other', label: 'Otra explicación' },
];

/**
 * QUI-1378 — «Canceladas y devueltas» de una sesión de caja. Los totales vienen
 * con el cierre; el listado se pide al desplegar, por páginas.
 */
@Component({
  selector: 'app-cash-session-reversals',
  standalone: true,
  imports: [ButtonComponent, CurrencyPipe, IconComponent, NgTemplateOutlet, RouterLink],
  template: `
    @let t = totals();
    <section class="crv" aria-labelledby="crv-title">
      <div class="crv-head">
        <h3 id="crv-title" class="crv-title">Canceladas y devueltas</h3>
        @if (canSeeReport()) {
          <a
            class="crv-link"
            data-testid="reversals-report-link"
            routerLink="/admin/analytics/financial/reversals"
            [queryParams]="{ cash_session_id: sessionId() }"
            (click)="leave.emit()"
          >Ver reporte</a>
        }
      </div>

      @if (t.unexplained.count > 0 || onlyUnexplained()) {
        <button
          type="button"
          class="crv-alert"
          data-testid="reversals-unexplained"
          [attr.aria-pressed]="onlyUnexplained()"
          (click)="toggleUnexplained()"
        >
          <app-icon name="alert-triangle" [size]="16"></app-icon>
          <span class="crv-grow">
            {{ t.unexplained.count }}
            {{ t.unexplained.count === 1 ? 'entregado' : 'entregados' }} sin explicación
          </span>
          <span class="crv-underline">{{ onlyUnexplained() ? 'Ver todas' : 'Ver solo estos' }}</span>
        </button>
      }

      @for (s of sections(); track s.kind) {
        <div class="crv-group">
          <button
            type="button"
            class="crv-toggle"
            [attr.data-testid]="'reversals-toggle-' + s.kind"
            [attr.aria-expanded]="s.count > 0 ? isOpen(s.kind) : null"
            [attr.aria-controls]="s.count > 0 ? 'crv-list-' + s.kind : null"
            [disabled]="s.count === 0"
            (click)="toggle(s.kind)"
          >
            <span class="crv-grow">{{ s.label }} ({{ s.count }})</span>
            <strong class="crv-num">{{ s.total | currency }}</strong>
            <app-icon
              name="chevron-down"
              [size]="18"
              class="crv-chevron"
              [class.crv-chevron-open]="isOpen(s.kind)"
            ></app-icon>
          </button>
          @if (isOpen(s.kind) && s.count > 0) {
            <div [id]="'crv-list-' + s.kind" class="crv-list">
              @let list = lists()[s.kind];
              @for (g of list.rows; track g.key) {
                <article class="crv-order">
                  <a
                    class="crv-order-link"
                    [routerLink]="['/admin/orders', g.order_id]"
                    [queryParams]="{ return_to: returnUrl() }"
                    [attr.aria-label]="'Ver la orden ' + g.order_number"
                    (click)="leave.emit()"
                  >
                    <span class="crv-grow crv-order-number">{{ g.order_number }}</span>
                    <strong class="crv-num">{{ g.amount | currency }}</strong>
                    <app-icon name="chevron-right" [size]="16"></app-icon>
                  </a>
                  <p class="crv-meta">{{ headLine(g) }}</p>
                  <p class="crv-meta">{{ moneyLine(g) }}</p>
                  <ul class="crv-items">
                    @for (item of g.items; track item.key) {
                      <li>
                        <ng-container
                          *ngTemplateOutlet="itemRow; context: { $implicit: item }"
                        ></ng-container>
                      </li>
                    }
                  </ul>
                </article>
              }
              @if (list.loading) {
                <p class="crv-state" aria-live="polite">Cargando...</p>
              } @else if (list.failed) {
                <p class="crv-state" role="alert">
                  No pudimos cargar el listado.
                  <button type="button" class="crv-link" (click)="load(s.kind, list.page + 1)">
                    Reintentar
                  </button>
                </p>
              } @else if (list.rows.length === 0) {
                <p class="crv-state">Nada por mostrar.</p>
              } @else if (list.rows.length < list.total) {
                <app-button
                  variant="outline"
                  size="sm"
                  [attr.data-testid]="'reversals-more-' + s.kind"
                  (clicked)="load(s.kind, list.page + 1)"
                >Ver más ({{ list.total - list.rows.length }})</app-button>
              }
            </div>
          }
        </div>
      }

      @if (!onlyUnexplained()) {
        @for (kind of t.uncertain ?? []; track kind) {
          <p class="crv-meta" [attr.data-testid]="'reversals-uncertain-' + kind">{{ uncertainNote(kind, t.refunds_elsewhere) }}</p>
        }
      }

      @if (t.in_both > 0 && !onlyUnexplained()) {
        <p class="crv-meta" data-testid="reversals-in-both">{{ inBothNote(t.in_both) }}</p>
      }

      @if (t.unassigned > 0) {
        <p class="crv-meta" data-testid="reversals-unassigned">{{ unassignedNote(t.unassigned) }}</p>
      }

      @if (moneyLines().length) {
        <dl class="crv-money">
          @for (m of moneyLines(); track m.label) {
            <div><dt>{{ m.label }}</dt><dd class="crv-num">{{ m.amount | currency }}</dd></div>
          }
        </dl>
      }
    </section>

    <ng-template #itemRow let-item>
      <div class="crv-item">
        <span class="crv-grow">{{ item.quantity > 0 ? quantity(item) + ' × ' : '' }}{{ item.name }}</span>
        <span class="crv-num">{{ item.amount | currency }}</span>
      </div>
      <p class="crv-meta">
        {{ itemLine(item) }}
        @if (item.unexplained) {
          <span class="crv-pending">Sin explicación</span>
          @if (canExplain() && editing() !== item.key) {
            · <button type="button" class="crv-link" (click)="startExplaining(item.key)">Aclarar</button>
          }
        }
      </p>
      @if (item.explanation; as e) {
        <p class="crv-meta">Aclaró {{ e.by }}, {{ time(e.at) }}: {{ e.label }}{{ e.note ? '. ' + e.note : '' }}</p>
      }
      @if (editing() === item.key) {
        <fieldset class="crv-form" [disabled]="saving()">
          <legend>¿Qué pasó con este producto?</legend>
          @for (o of outcomes; track o.value) {
            <label class="crv-option">
              <input
                type="radio"
                name="crv-outcome"
                [value]="o.value"
                [checked]="outcome() === o.value"
                (change)="outcome.set(o.value)"
              />
              {{ o.label }}
            </label>
          }
          <input
            type="text"
            class="crv-note"
            maxlength="300"
            [attr.aria-label]="noteRequired() ? 'Explicación' : 'Detalle opcional'"
            [placeholder]="noteRequired() ? 'Escribe qué pasó' : 'Detalle (opcional)'"
            [value]="note()"
            (input)="note.set($any($event.target).value)"
          />
          <p class="crv-meta">Solo deja la explicación. No mueve el inventario.</p>
          <div class="crv-actions">
            <app-button variant="outline" size="sm" [disabled]="saving()" (clicked)="editing.set(null)">
              Cancelar
            </app-button>
            <app-button
              size="sm"
              [disabled]="!canSave()"
              [loading]="saving()"
              (clicked)="saveExplanation()"
            >Guardar</app-button>
          </div>
        </fieldset>
      }
    </ng-template>
  `,
  styles: [
    `
      :host { display: block; }
      .crv {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 12px;
        border: 1px solid var(--color-border);
        border-radius: 10px;
        background: var(--color-surface);
        font-size: 13px;
        color: var(--color-text-primary);
      }
      .crv button { font: inherit; }
      .crv-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
      .crv-title {
        margin: 0;
        font-size: 12px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--color-neutral-600);
      }
      .crv-grow { flex: 1; min-width: 0; overflow-wrap: anywhere; text-align: left; }
      .crv-num { white-space: nowrap; font-variant-numeric: tabular-nums; }
      .crv-link {
        border: 0;
        padding: 0;
        background: none;
        color: var(--vx-primary-text, var(--color-primary));
        text-decoration: underline;
        text-underline-offset: 2px;
        cursor: pointer;
      }
      @media (max-width: 639px) {
        .crv-link { display: inline-flex; align-items: center; min-height: 44px; }
      }
      .crv-underline { text-decoration: underline; text-underline-offset: 2px; white-space: nowrap; }
      .crv-alert,
      .crv-toggle {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        min-height: 44px;
        border: 0;
        cursor: pointer;
        color: inherit;
        background: none;
      }
      .crv-alert {
        padding: 0 10px;
        border-radius: 8px;
        background: var(--color-warning-50);
        color: var(--color-warning-800);
      }
      .crv-toggle { padding: 0; }
      .crv-toggle:disabled { cursor: default; }
      .crv-toggle:disabled .crv-chevron { visibility: hidden; }
      .crv-chevron { transition: transform 0.15s ease; }
      .crv-chevron-open { transform: rotate(180deg); }
      .crv-group + .crv-group { border-top: 1px solid var(--color-border); }
      .crv-list { display: flex; flex-direction: column; gap: 8px; padding-bottom: 8px; }
      .crv-order { padding: 8px 10px; border-radius: 8px; background: var(--color-surface-secondary); }
      .crv-order-link {
        display: flex;
        align-items: center;
        gap: 8px;
        min-height: 32px;
        color: inherit;
        text-decoration: none;
      }
      .crv-order-number {
        font-weight: 600;
        color: var(--vx-primary-text, var(--color-primary));
        text-decoration: underline;
        text-underline-offset: 2px;
      }
      .crv-meta { margin: 0; font-size: 12px; color: var(--color-neutral-600); overflow-wrap: anywhere; }
      .crv-items { list-style: none; margin: 6px 0 0; padding: 0; }
      .crv-items li { padding: 6px 0; border-top: 1px solid var(--color-border); }
      .crv-item { display: flex; gap: 12px; }
      .crv-pending { font-weight: 600; color: var(--color-warning-800); }
      .crv-state { margin: 0; padding: 8px 0; color: var(--color-neutral-600); }
      .crv-form { margin: 6px 0 0; padding: 0; border: 0; display: flex; flex-direction: column; gap: 4px; }
      .crv-form legend { font-weight: 600; }
      .crv-option { display: flex; align-items: center; gap: 8px; min-height: 36px; }
      .crv-note {
        width: 100%;
        min-height: 40px;
        padding: 6px 10px;
        border: 1px solid var(--color-border);
        border-radius: 8px;
        background: var(--color-surface);
        color: inherit;
        font-size: 16px;
      }
      .crv-actions { display: flex; justify-content: flex-end; gap: 8px; }
      .crv-money { margin: 0; padding-top: 8px; border-top: 1px solid var(--color-border); }
      .crv-money div { display: flex; justify-content: space-between; gap: 12px; padding: 2px 0; }
      .crv-money dd { margin: 0; }
      .crv button:focus-visible,
      .crv a:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; }
      @media (prefers-reduced-motion: reduce) { .crv-chevron { transition: none; } }
    `,
  ],
})
export class CashSessionReversalsComponent {
  private readonly api = inject(PosCashRegisterService);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly sessionId = input.required<number>();
  readonly totals = input.required<CashCloseReversals>();
  /** A dónde vuelve la orden: esta sesión, con lo que esté desplegado. */
  readonly returnUrl = input.required<string>();
  readonly open = model<SessionReversalKind[]>([]);
  /** Se aclaró un producto: el cierre tiene una pendiente menos. */
  readonly explained = output<void>();
  /** Se sale hacia una orden o el reporte: la ventana debe cerrarse. */
  readonly leave = output<void>();

  readonly outcomes = OUTCOMES;
  readonly inBothNote = inBothGroupsNote;
  readonly unassignedNote = unassignedNote;
  readonly uncertainNote = uncertainNote;
  readonly lists = signal<Record<SessionReversalKind, ListState>>({
    cancellation: EMPTY,
    refund: EMPTY,
  });
  readonly onlyUnexplained = signal(false);

  readonly editing = signal<string | null>(null);
  readonly outcome = signal<ReversalOutcome | null>(null);
  readonly note = signal('');
  readonly saving = signal(false);
  readonly noteRequired = computed(() => this.outcome() === 'other');
  readonly canSave = computed(
    () =>
      !this.saving() &&
      this.outcome() !== null &&
      (this.note().trim().length >= 3 || (!this.noteRequired() && !this.note().trim())),
  );

  readonly canExplain = computed(() => this.can('store:orders:order_flow:cancel_delivered'));
  readonly canSeeReport = computed(() => this.can('store:analytics:read'));

  readonly sections = computed(() => {
    const t = this.totals();
    const all = [
      { kind: 'cancellation' as const, label: 'Canceladas', ...t.cancellations },
      { kind: 'refund' as const, label: 'Devueltas', ...t.refunds },
    ].filter((s) => s.count > 0 || !t.uncertain?.includes(s.kind));
    // Lo devuelto ya dice qué se hizo con el producto: nunca queda pendiente.
    return this.onlyUnexplained() ? all.slice(0, 1) : all;
  });

  readonly moneyLines = computed(() => {
    const m = this.totals().money;
    return [
      { label: 'Salió de la caja en efectivo', amount: m.cash_out },
      { label: 'Devuelto por otros medios', amount: m.other_out },
      { label: 'Efectivo por salir de caja', amount: m.cash_due },
      { label: 'Pendiente por devolver', amount: m.to_return },
      { label: 'Efectivo devuelto sin salida de caja registrada', amount: m.unrecorded_cash },
      { label: 'Cancelado sin cobrar (nunca entró)', amount: m.never_entered },
    ].filter((line) => line.amount > 0);
  });

  /** Una respuesta de otra sesión o de otro filtro se descarta. */
  private request = 0;

  constructor() {
    // Otra sesión: nada de la anterior. Lo que llegue desplegado se carga.
    effect(() => {
      this.sessionId();
      untracked(() => {
        this.onlyUnexplained.set(false);
        this.editing.set(null);
        this.reload();
      });
    });
  }

  isOpen(kind: SessionReversalKind): boolean {
    return this.open().includes(kind);
  }

  toggle(kind: SessionReversalKind): void {
    if (this.isOpen(kind)) {
      this.open.update((open) => open.filter((k) => k !== kind));
      return;
    }
    this.open.update((open) => [...open, kind]);
    if (this.lists()[kind].page === 0) this.load(kind, 1);
  }

  toggleUnexplained(): void {
    this.onlyUnexplained.update((on) => !on);
    if (!this.isOpen('cancellation')) this.open.update((open) => [...open, 'cancellation']);
    this.reload();
  }

  private reload(): void {
    this.request++;
    this.lists.set({ cancellation: EMPTY, refund: EMPTY });
    for (const kind of this.open()) this.load(kind, 1);
  }

  load(kind: SessionReversalKind, page: number): void {
    const request = this.request;
    const patch = (state: Partial<ListState>) =>
      this.lists.update((lists) => ({ ...lists, [kind]: { ...lists[kind], ...state } }));
    patch({ loading: true, failed: false });
    this.api
      .getSessionReversals(this.sessionId(), {
        kind,
        page,
        limit: PAGE_SIZE,
        unexplained: this.onlyUnexplained() && kind === 'cancellation',
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          if (request !== this.request) return;
          // Con la caja abierta puede entrar una orden entre dos páginas.
          const seen = new Set(result.data.map((g) => g.key));
          const before = page === 1 ? [] : this.lists()[kind].rows.filter((g) => !seen.has(g.key));
          patch({ rows: [...before, ...result.data], total: result.total, page, loading: false });
        },
        error: () => {
          if (request === this.request) patch({ loading: false, failed: true });
        },
      });
  }

  startExplaining(key: string): void {
    this.outcome.set(null);
    this.note.set('');
    this.editing.set(key);
  }

  saveExplanation(): void {
    const key = this.editing();
    const outcome = this.outcome();
    if (!key || !outcome || !this.canSave()) return;
    const note = this.note().trim();
    this.saving.set(true);
    this.api
      .explainReversal(this.sessionId(), key, { outcome, ...(note ? { note } : {}) })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.editing.set(null);
          this.toast.success('Explicación guardada');
          this.reload();
          this.explained.emit();
        },
        error: (error: unknown) => {
          this.saving.set(false);
          const { code, message } = extractApiError(error);
          this.toast.error(message ?? 'No se pudo guardar la explicación');
          // Otra persona lo aclaró primero: ya no está pendiente.
          if (code !== 'CASH_SESSION_REVERSAL_EXPLAINED_001') return;
          this.editing.set(null);
          this.reload();
          this.explained.emit();
        },
      });
  }

  // ---------------------------------------------------------------- textos

  time(value: string): string {
    return formatPanelDateTime(value, this.settings.timezone());
  }

  quantity(item: SessionReversalItem): string {
    return item.quantity.toLocaleString('es-CO', { maximumFractionDigits: 3 });
  }

  headLine(g: SessionReversalGroup): string {
    return this.join([
      this.time(g.at),
      g.table_name,
      g.customer_name,
      g.reasons.join(', ') || 'Sin motivo',
    ]);
  }

  moneyLine(g: SessionReversalGroup): string {
    return this.join([
      `${g.kind === 'refund' ? 'Devolvió' : 'Canceló'}: ${g.people.join(', ') || 'Sin registro'}`,
      g.collector_name ? `Cobró: ${g.collector_name}` : null,
      g.refund_methods.length ? `Medio: ${g.refund_methods.join(', ')}` : null,
    ]);
  }

  itemLine(item: SessionReversalItem): string {
    return this.join([
      // Envío, propina y descuentos no se entregan.
      item.state_label ?? (item.quantity > 0 ? 'Sin registro de entrega' : null),
      item.station,
      item.delivered_at ? `Entregado ${this.time(item.delivered_at)}` : null,
      // Lo que se registró al cancelar; la aclaración va aparte y no lo reemplaza.
      item.outcome_label,
    ]);
  }

  private join(parts: (string | null)[]): string {
    return parts.filter(Boolean).join(' · ');
  }

  private can(permission: string): boolean {
    const roles = this.auth.userRoles();
    return (
      this.auth.userPermissions().includes(permission) ||
      roles.includes('super_admin') ||
      roles.includes('SUPER_ADMIN')
    );
  }
}
