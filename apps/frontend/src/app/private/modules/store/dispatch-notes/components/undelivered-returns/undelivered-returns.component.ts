import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { Observable, Subscription } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  ToastService,
} from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { NoteRefundQuestionComponent } from '../../../invoicing/components/note-refund-question/note-refund-question.component';
import type { NoteRefundAnswer, NoteRefundOption } from '../../../invoicing/interfaces/invoice.interface';
import { InvoicingService } from '../../../invoicing/services/invoicing.service';
import type { ReplacementDestination } from '../../interfaces/dispatch-note.interface';
import type {
  UndeliveredReturn,
  UndeliveredReturnChoice,
} from '../../interfaces/undelivered-return.interface';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { UndeliveredReturnsService } from '../../services/undelivered-returns.service';
import { ReplacementDestinationModalComponent } from '../replacement-destination-modal/replacement-destination-modal.component';

const NOTE_STATUS: Record<string, string> = {
  draft: 'Sin enviar a la DIAN',
  validated: 'Sin enviar a la DIAN',
  sent: 'Esperando a la DIAN',
  rejected: 'Rechazada por la DIAN',
};

const NO_INVOICE_PERMISSION = 'La nota crédito la crea alguien con permiso de facturación.';

/**
 * QUI-1383 — lo que volvió de una entrega parcial ya facturada. La persona elige
 * por orden: nota crédito, orden de devolución (se repone después) o decidir
 * después. Vive en la ruta cerrada y en la orden; sin nada pendiente no ocupa
 * espacio. La nota nace en borrador: enviarla a la DIAN es otro paso.
 */
@Component({
  selector: 'app-undelivered-returns',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.hidden]': '!rows().length && !failed()' },
  imports: [
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    CurrencyPipe,
    NoteRefundQuestionComponent,
    ReplacementDestinationModalComponent,
    RouterLink,
  ],
  template: `
    @if (rows().length) {
      <app-card shadow="sm" [responsivePadding]="true" data-testid="undelivered-returns">
        <h2 class="text-sm font-bold text-text-primary">Entregas parciales facturadas</h2>
        <ul class="divide-y divide-border">
          @for (row of rows(); track row.id) {
            <li class="space-y-3 py-3 last:pb-0" [attr.data-testid]="'undelivered-return-' + row.id">
              <div class="flex flex-wrap items-start justify-between gap-2">
                <div class="min-w-0">
                  @if (routeId()) {
                    <a
                      class="text-sm font-semibold text-primary hover:underline"
                      [routerLink]="['/admin/orders', row.order.id]"
                    >
                      Orden {{ row.order.order_number }}
                    </a>
                  }
                  <p class="break-words text-sm text-text-primary">{{ row.products }}</p>
                  @if (row.invoice; as invoice) {
                    <p class="text-xs text-text-secondary">Factura {{ invoice.invoice_number }}</p>
                  }
                </div>
                <app-badge [variant]="row.badge.variant" size="sm">{{ row.badge.label }}</app-badge>
              </div>

              @if (row.is_open) {
                <div
                  class="divide-y divide-border rounded-xl border border-border"
                  role="radiogroup"
                  [attr.aria-label]="'Qué hacer con ' + row.products"
                >
                  <label class="flex min-h-11 items-start gap-3 px-3 py-2" [class.opacity-60]="!row.can_credit">
                    <input
                      type="radio"
                      class="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-primary)]"
                      [name]="'undelivered-' + row.id"
                      [checked]="row.choice === 'credit_note'"
                      [disabled]="!row.can_credit || busy()"
                      data-testid="choice-credit-note"
                      (change)="choose(row, 'credit_note')"
                    />
                    <span class="min-w-0 flex-1 text-xs text-text-secondary">
                      <span class="flex flex-wrap justify-between gap-x-3 text-sm font-medium text-text-primary">
                        <span>Nota crédito (recomendada)</span>
                        @if (row.total_amount !== null) {
                          <span>{{ row.total_amount | currency }}</span>
                        }
                      </span>
                      @if (row.tax_amount) {
                        <span class="block">Incluye {{ row.tax_amount | currency }} de impuestos</span>
                      }
                      @if (row.debt_reduction > 0) {
                        <span class="block">La deuda baja {{ row.debt_reduction | currency }}</span>
                      }
                      @if (row.refund_due > 0) {
                        <span class="block">Por devolver al cliente: {{ row.refund_due | currency }}</span>
                      }
                      @if (row.credit_blocked_reason) {
                        <span class="block">{{ row.credit_blocked_reason }}</span>
                      }
                    </span>
                  </label>
                  @if (row.can_replace) {
                    <label class="flex min-h-11 items-start gap-3 px-3 py-2">
                      <input
                        type="radio"
                        class="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-primary)]"
                        [name]="'undelivered-' + row.id"
                        [checked]="row.choice === 'replacement'"
                        [disabled]="busy()"
                        data-testid="choice-replacement"
                        (change)="choose(row, 'replacement')"
                      />
                      <span class="min-w-0 flex-1 text-xs text-text-secondary">
                        <span class="block text-sm font-medium text-text-primary">Orden de devolución</span>
                        Se repone después sin cobrar. La factura no cambia.
                        @if (row.replace_products) {
                          <span class="block" data-testid="replace-items">Solo {{ row.replace_products }}: lo demás ya se reembolsó o tiene nota.</span>
                        }
                      </span>
                    </label>
                  }
                  <label class="flex min-h-11 items-center gap-3 px-3 py-2">
                    <input
                      type="radio"
                      class="h-5 w-5 shrink-0 accent-[var(--color-primary)]"
                      [name]="'undelivered-' + row.id"
                      [checked]="row.choice === 'later'"
                      [disabled]="busy() || !row.can_defer"
                      data-testid="choice-later"
                      (change)="choose(row, 'later')"
                    />
                    <span class="text-sm font-medium text-text-primary">Decidir después</span>
                  </label>
                </div>

                @if (row.choice === 'credit_note' && row.refund_options.length) {
                  <vendix-note-refund-question
                    [options]="row.refund_options"
                    [disabled]="busy()"
                    [answers]="row.refund_answers"
                    (answersChange)="setAnswers(row.id, $event)"
                  />
                }
                <div class="flex justify-end">
                  <app-button
                    size="sm"
                    [disabled]="!row.can_save"
                    [loading]="busyId() === row.id"
                    data-testid="undelivered-save"
                    (clicked)="save(row)"
                  >
                    {{ row.choice === 'credit_note' ? 'Crear nota crédito' : 'Guardar' }}
                  </app-button>
                </div>
              } @else {
                @switch (row.status) {
                  @case ('note_open') {
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <p class="text-sm text-text-secondary">
                        Nota crédito {{ row.credit_note?.invoice_number }}
                        @if (row.total_amount !== null) {
                          · {{ row.total_amount | currency }}
                        }
                      </p>
                      @if (row.can_issue) {
                        <app-button
                          size="sm"
                          [disabled]="busy()"
                          [loading]="busyId() === row.id"
                          data-testid="undelivered-issue"
                          (clicked)="issue(row)"
                        >
                          Enviar a la DIAN
                        </app-button>
                      } @else if (row.credit_note?.status === 'rejected') {
                        <a class="text-sm font-semibold text-primary hover:underline" routerLink="/admin/invoicing">
                          Revisar en Facturación
                        </a>
                      }
                    </div>
                  }
                  @case ('refund_due') {
                    <p class="text-sm text-text-primary" data-testid="undelivered-refund-due">
                      Devuélvele {{ row.refund_due | currency }} al cliente. Al registrar el reembolso en la orden, marca {{ row.products }}: el valor ya sale calculado.
                    </p>
                  }
                  @case ('replacement_open') {
                    @if (row.replacement?.replacement; as note) {
                      <a
                        class="text-sm font-semibold text-primary hover:underline"
                        [routerLink]="['/admin/orders/dispatch-notes', note.id]"
                      >
                        Reposición {{ note.dispatch_number }}
                      </a>
                    } @else if (row.replacement?.replacement_order; as order) {
                      <a
                        class="text-sm font-semibold text-primary hover:underline"
                        [routerLink]="['/admin/orders', order.id]"
                      >
                        Reposición en la orden {{ order.order_number }}
                      </a>
                    }
                  }
                  @default {
                    <div class="flex flex-wrap justify-end gap-2">
                      @if (row.status === 'replacement_pending') {
                        <app-button
                          variant="outline"
                          size="sm"
                          [disabled]="busy() || (!row.can_credit && !canDispatch())"
                          data-testid="undelivered-convert"
                          (clicked)="open(row, 'credit_note')"
                        >
                          Cambiar decisión
                        </app-button>
                        <app-button
                          size="sm"
                          [disabled]="busy() || !row.can_replace || !canDispatch()"
                          [loading]="busyId() === row.id"
                          data-testid="undelivered-replace"
                          (clicked)="replacing.set(row)"
                        >
                          Enviar reposición
                        </app-button>
                      } @else if (canInvoice() || canDispatch()) {
                        <app-button
                          size="sm"
                          [disabled]="busy()"
                          data-testid="undelivered-resolve"
                          (clicked)="open(row, null)"
                        >
                          Resolver
                        </app-button>
                      }
                    </div>
                  }
                }
              }
            </li>
          }
        </ul>
      </app-card>
    }

    @if (failed()) {
      <div class="flex flex-wrap items-center justify-between gap-2" data-testid="undelivered-failed">
        <p class="text-sm text-text-secondary">No se pudo revisar si hay entregas parciales por resolver.</p>
        <app-button variant="outline" size="sm" [disabled]="busy()" (clicked)="reload()">Reintentar</app-button>
      </div>
    }

    @if (replacing()?.replacement; as view) {
      <app-replacement-destination-modal
        [isOpen]="true"
        [replacement]="view"
        [loading]="busy()"
        (isOpenChange)="!$event && replacing.set(null)"
        (confirmed)="replace($event)"
      />
    }
  `,
})
export class UndeliveredReturnsComponent {
  private readonly api = inject(UndeliveredReturnsService);
  private readonly invoicing = inject(InvoicingService);
  private readonly dispatchNotes = inject(DispatchNotesService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly destroyRef = inject(DestroyRef);

  /** Una de las dos: la orden o la ruta que se está viendo. */
  readonly orderId = input<number | null>(null);
  readonly routeId = input<number | null>(null);
  /** Cambia cuando la pantalla se actualiza: vuelve a leer lo pendiente. */
  readonly refreshKey = input<unknown>(null);
  readonly changed = output<void>();

  private readonly items = signal<UndeliveredReturn[]>([]);
  /** No cargó: se avisa, porque vacío se lee como «no hay nada pendiente». */
  readonly failed = signal(false);
  private readonly choices = signal<ReadonlyMap<number, UndeliveredReturnChoice>>(new Map());
  /** Lo que la persona abrió o cerró a mano. */
  private readonly opened = signal<ReadonlyMap<number, boolean>>(new Map());
  private readonly refundOptions = signal<ReadonlyMap<number, NoteRefundOption[]>>(new Map());
  private readonly refundAnswers = signal<ReadonlyMap<number, NoteRefundAnswer[] | null>>(new Map());
  private loading: Subscription | null = null;

  readonly busyId = signal<number | null>(null);
  readonly busy = computed(() => this.busyId() !== null);
  readonly replacing = signal<UndeliveredReturn | null>(null);

  readonly canInvoice = computed(() => this.can('invoicing:write'));
  readonly canDispatch = computed(() => this.can('store:dispatch_notes:create'));

  readonly rows = computed(() =>
    this.items().map((row) => {
      const can_credit = row.can_credit && this.canInvoice();
      const can_replace = row.can_replace && this.canDispatch();
      const resolvable = row.status === 'pending' || row.status === 'replacement_pending';
      // Al cerrar la ruta la pregunta ya sale abierta; en la orden, al tocarla.
      // Si no hay nada que elegir todavía, al tocarla se lee por qué.
      const is_open =
        resolvable &&
        (this.opened().get(row.id) ??
          (row.status === 'pending' && !!this.routeId() && (can_credit || can_replace)));
      // Dejar de reponer es una decisión de despacho; lo que está por decidir sigue igual.
      const can_defer = row.status === 'pending' || this.canDispatch();
      const choice = this.choices().get(row.id) ?? (can_credit ? 'credit_note' : 'later');
      const loaded = row.invoice ? this.refundOptions().get(row.invoice.id) : undefined;
      const refund_answers = this.refundAnswers().get(row.id) ?? null;
      return {
        ...row,
        can_credit,
        can_replace,
        can_defer,
        can_issue:
          this.canInvoice() && ['draft', 'validated'].includes(row.credit_note?.status ?? ''),
        credit_blocked_reason:
          row.can_credit && !this.canInvoice() ? NO_INVOICE_PERMISSION : row.credit_blocked_reason,
        is_open,
        choice,
        products: listOf(row.items),
        replace_products: listOf(row.replace_items ?? []),
        badge: badgeOf(row),
        refund_options: loaded ?? [],
        refund_answers,
        can_save:
          !this.busy() &&
          (choice === 'later' ? can_defer : true) &&
          (choice !== 'credit_note' ||
            (can_credit && !!loaded && (loaded.length === 0 || refund_answers !== null))),
      };
    }),
  );

  constructor() {
    effect(() => {
      this.refreshKey();
      const order_id = this.orderId();
      const route_id = this.routeId();
      untracked(() => this.load(order_id, route_id));
    });
    // La nota pregunta por los reembolsos que la venta ya tenga.
    effect(() => {
      const needed = this.rows()
        .filter((row) => row.is_open && row.choice === 'credit_note' && row.invoice)
        .map((row) => row.invoice!.id);
      untracked(() => new Set(needed).forEach((id) => this.loadRefundOptions(id)));
    });
  }

  choose(row: UndeliveredReturn, choice: UndeliveredReturnChoice): void {
    this.choices.update((map) => new Map(map).set(row.id, choice));
  }

  open(row: UndeliveredReturn & { can_credit: boolean }, choice: UndeliveredReturnChoice | null): void {
    if (choice) this.choose(row, row.can_credit ? choice : 'later');
    this.opened.update((map) => new Map(map).set(row.id, true));
  }

  setAnswers(id: number, answers: NoteRefundAnswer[] | null): void {
    this.refundAnswers.update((map) => new Map(map).set(id, answers));
  }

  save(row: UndeliveredReturn & { choice: UndeliveredReturnChoice; can_save: boolean }): void {
    if (!row.can_save || this.busy()) return;
    if (row.choice === 'credit_note') {
      this.run(
        row.id,
        this.invoicing.createCreditNote({
          related_invoice_id: row.invoice!.id,
          return_dispatch_note_id: row.id,
          refund_answers: this.refundAnswers().get(row.id) ?? [],
        }),
        'Nota crédito creada',
      );
      return;
    }
    // «Decidir después» sobre algo que ya estaba por decidir no guarda nada.
    if (row.choice === 'later' && row.status === 'pending') {
      this.close(row.id);
      return;
    }
    this.run(row.id, this.api.decide(row.id, row.choice), 'Decisión guardada');
  }

  async issue(row: UndeliveredReturn): Promise<void> {
    const note = row.credit_note;
    if (!note || this.busy()) return;
    const confirmed = await this.dialog.confirm({
      title: 'Enviar a la DIAN',
      message: `La nota crédito ${note.invoice_number} no se puede deshacer después de enviarla.`,
      confirmText: 'Enviar',
      cancelText: 'Cancelar',
    });
    if (!confirmed || this.busy()) return;
    // Validada pero sin salir: falta solo el envío; validarla otra vez falla.
    const action: Observable<unknown> =
      note.status === 'validated'
        ? this.invoicing.sendInvoice(note.id)
        : this.invoicing.issueNote(note.id);
    this.run(row.id, action, 'Nota crédito enviada a la DIAN');
  }

  replace(destination: ReplacementDestination): void {
    const row = this.replacing();
    if (!row || this.busy()) return;
    this.run(row.id, this.dispatchNotes.createReplacement(row.id, destination), 'Reposición creada');
  }

  /** Una acción a la vez; pase lo que pase se vuelve a leer cómo quedó. */
  private run(id: number, action: Observable<unknown>, message: string): void {
    if (this.busy()) return;
    this.busyId.set(id);
    const finish = () => {
      this.busyId.set(null);
      this.replacing.set(null);
      this.reload();
      this.changed.emit();
    };
    action.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.toast.success(message);
        this.close(id);
        finish();
      },
      error: (error: unknown) => {
        this.toast.error(parseApiError(error).userMessage);
        finish();
      },
    });
  }

  private close(id: number): void {
    this.opened.update((map) => new Map(map).set(id, false));
    this.choices.update((map) => {
      const next = new Map(map);
      next.delete(id);
      return next;
    });
  }

  reload(): void {
    this.load(this.orderId(), this.routeId());
  }

  private load(order_id: number | null, route_id: number | null): void {
    this.loading?.unsubscribe();
    const allowed =
      this.can('store:dispatch_routes:read') ||
      this.can('store:dispatch_notes:read') ||
      this.can('invoicing:read');
    if (!allowed || (!order_id && !route_id)) {
      this.items.set([]);
      this.failed.set(false);
      return;
    }
    this.loading = this.api
      .list(order_id ? { order_id } : { route_id: route_id! })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          this.refundOptions.set(new Map());
          this.items.set(rows);
          this.failed.set(false);
        },
        error: () => this.failed.set(true),
      });
  }

  private loadRefundOptions(invoice_id: number): void {
    if (this.refundOptions().has(invoice_id) || this.requested.has(invoice_id)) return;
    this.requested.add(invoice_id);
    const done = (options: NoteRefundOption[]) => {
      this.requested.delete(invoice_id);
      this.refundOptions.update((map) => new Map(map).set(invoice_id, options));
    };
    this.invoicing
      .getRefundOptions(invoice_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => done(response.data ?? []),
        // El servidor vuelve a preguntar si hay reembolsos sin responder.
        error: () => done([]),
      });
  }

  private readonly requested = new Set<number>();

  private can(permission: string): boolean {
    return this.auth.hasPermission(permission);
  }
}

const listOf = (items: UndeliveredReturn['items']): string =>
  items.map((item) => `${item.quantity} × ${item.product_name}`).join(', ');

function badgeOf(row: UndeliveredReturn): {
  label: string;
  variant: 'warning' | 'info' | 'error';
} {
  switch (row.status) {
    case 'pending':
      return { label: 'Por decidir', variant: 'warning' };
    case 'replacement_pending':
      return { label: 'Por reponer', variant: 'info' };
    case 'replacement_open':
      return { label: 'Reposición en curso', variant: 'info' };
    case 'refund_due':
      return { label: 'Por devolver', variant: 'warning' };
    case 'note_open':
      return {
        label: NOTE_STATUS[row.credit_note?.status ?? ''] ?? 'Nota crédito en curso',
        variant: row.credit_note?.status === 'rejected' ? 'error' : 'info',
      };
  }
}
