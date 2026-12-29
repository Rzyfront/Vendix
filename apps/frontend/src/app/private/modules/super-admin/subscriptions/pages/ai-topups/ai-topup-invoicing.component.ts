import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, Subscription } from 'rxjs';

import { ButtonComponent, ToastService, ToggleComponent } from '../../../../../../shared/components';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  AiTopupInvoiceListView,
  AiTopupInvoiceRow,
  AiTopupInvoiceState,
  AiTopupInvoicingAdminService,
  AiTopupInvoicingSwitch,
  AiTopupVatTreatment,
} from '../../services/ai-topup-invoicing-admin.service';

const PAGE_SIZE = 20;

const VIEWS: { key: AiTopupInvoiceListView; label: string; empty: string }[] = [
  { key: 'undecided', label: 'Por decidir', empty: 'No hay recargas pagadas sin factura.' },
  { key: 'attention', label: 'Con problemas', empty: 'Ninguna factura necesita revisión.' },
  { key: 'all', label: 'Todas', empty: 'Todavía no hay facturas de recargas.' },
];

const STATE_LABELS: Record<AiTopupInvoiceState, string> = {
  pending: 'Factura pendiente: se reintenta sola',
  issued: 'Facturada',
  attention: 'La DIAN rechazó la factura',
  credit_pending: 'Pago devuelto: la nota crédito está pendiente',
  credited: 'Pago devuelto, con nota crédito',
  credit_attention: 'La nota crédito necesita revisión',
  cancelled: 'Pago devuelto antes de facturar',
  skipped: 'Se decidió no facturar',
};

const UNFINISHED_LABEL = 'Facturada, pero falta registrar el pago o enviar el correo';

const RETRYABLE: readonly (AiTopupInvoiceState | null)[] = [
  'pending',
  'attention',
  'credit_pending',
  'credit_attention',
];

/**
 * QUI-1502 — turns on the invoices of the AI top-ups, and lists the paid ones
 * whose invoice needs a person.
 */
@Component({
  selector: 'app-ai-topup-invoicing',
  standalone: true,
  imports: [ButtonComponent, ToggleComponent, CurrencyPipe, PanelDatePipe],
  template: `
    <section class="flex flex-col gap-4 rounded-card border border-border bg-surface p-4">
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <h2 class="text-base font-bold text-text-primary">Factura electrónica de las recargas</h2>
          <p class="text-sm text-text-secondary">
            Encendida, cada recarga se factura sola al aprobarse el pago.
          </p>
        </div>
        @if (settings(); as s) {
          <app-toggle
            [checked]="s.enabled"
            [disabled]="saving() || (!s.enabled && (!s.live || !vat()))"
            ariaLabel="Facturar las recargas de IA automáticamente"
            (toggled)="toggle($event)"
          ></app-toggle>
        }
      </div>

      @if (settingsError(); as message) {
        <div class="flex flex-wrap items-center gap-3">
          <p class="text-sm text-text-secondary" role="alert">{{ message }}</p>
          <app-button variant="outline" size="sm" (clicked)="loadSettings()">Reintentar</app-button>
        </div>
      }
      @if (settings(); as s) {
        <fieldset class="flex min-w-0 flex-col gap-2" [disabled]="s.enabled || saving()">
          <legend class="mb-1 text-sm font-semibold text-text-primary">
            IVA dentro del precio publicado
          </legend>
          <label class="flex items-center gap-2 text-sm text-text-primary">
            <input
              type="radio"
              name="ai-topup-vat"
              class="h-4 w-4 accent-primary"
              value="excluded"
              [checked]="vat() === 'excluded'"
              (change)="vat.set('excluded')"
            />
            Sin IVA (excluido, como los planes)
          </label>
          <label
            class="flex items-center gap-2 text-sm text-text-primary"
            [class.opacity-60]="!s.vat_responsible"
          >
            <input
              type="radio"
              name="ai-topup-vat"
              class="h-4 w-4 accent-primary"
              value="included_19"
              [disabled]="!s.vat_responsible"
              [checked]="vat() === 'included_19'"
              (change)="vat.set('included_19')"
            />
            IVA del 19 % incluido
          </label>
          @if (!s.vat_responsible) {
            <p class="text-xs text-text-secondary">
              Vendix no figura como responsable de IVA en su identidad fiscal.
            </p>
          }
          @if (s.enabled) {
            <p class="text-xs text-text-secondary">Para cambiar el IVA, apaga primero la facturación.</p>
          }
        </fieldset>
        @if (!s.live) {
          <p class="rounded-lg border border-border bg-amber-50 p-3 text-sm text-text-primary">
            La facturación electrónica de Vendix no está en producción: por ahora no sale ninguna
            factura.
          </p>
        } @else if (!s.enabled && !vat()) {
          <p class="text-xs text-text-secondary">Escoge el IVA para poder encenderla.</p>
        }
      }

      <div class="flex flex-wrap gap-2 border-t border-border pt-4" role="group" aria-label="Recargas">
        @for (v of views; track v.key) {
          <app-button
            size="sm"
            [variant]="view() === v.key ? 'primary' : 'outline'"
            (clicked)="show(v.key)"
          >
            {{ v.label }}
          </app-button>
        }
      </div>

      @if (view() === 'undecided' && rows().length > 0) {
        <p class="text-sm text-text-secondary">
          Se pagaron con la facturación apagada. No se facturan solas: decide una por una.
        </p>
      }
      <ul class="flex flex-col divide-y divide-border">
        @for (row of rows(); track row.topup_id) {
          <li class="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div class="flex min-w-0 flex-col gap-0.5">
              <span class="text-sm font-semibold text-text-primary">
                {{ row.store_name }} · {{ row.amount | currency: 0 }}
              </span>
              <span class="text-xs text-text-secondary">
                {{ row.purchased_at | panelDate: 'd MMM y, h:mm a' }} · {{ stateLabel(row) }}
              </span>
              @if (documents(row); as numbers) {
                <span class="text-xs text-text-secondary">{{ numbers }}</span>
              }
              @if (row.last_error; as error) {
                <span class="break-words text-xs text-[var(--color-destructive)]">{{ error }}</span>
              }
            </div>
            <div class="flex shrink-0 gap-2">
              @if (row.state === null) {
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="workingId() !== null"
                  (clicked)="skip(row)"
                >
                  No facturar
                </app-button>
              }
              @if (row.state === null || row.state === 'skipped') {
                <app-button
                  variant="primary"
                  size="sm"
                  [loading]="workingId() === row.topup_id"
                  [disabled]="!canSend() || workingId() !== null"
                  (clicked)="invoice(row)"
                >
                  Facturar
                </app-button>
              } @else if (canRetry(row)) {
                <app-button
                  variant="outline"
                  size="sm"
                  [loading]="workingId() === row.topup_id"
                  [disabled]="!canRetryNow(row) || workingId() !== null"
                  (clicked)="retry(row)"
                >
                  Reintentar
                </app-button>
              }
            </div>
          </li>
        }
      </ul>
      @if (loading()) {
        <p class="text-center text-sm text-text-secondary" role="status">Cargando recargas…</p>
      } @else if (listError(); as message) {
        <div class="flex flex-wrap items-center gap-3">
          <p class="text-sm text-text-secondary" role="alert">{{ message }}</p>
          <app-button variant="outline" size="sm" (clicked)="loadMore()">Reintentar</app-button>
        </div>
      } @else if (rows().length === 0) {
        <p class="text-sm text-text-secondary">{{ emptyLabel() }}</p>
      } @else if (hasMore()) {
        <div class="flex justify-center">
          <app-button variant="ghost" size="sm" (clicked)="loadMore()">Ver más</app-button>
        </div>
      }
    </section>
  `,
})
export class AiTopupInvoicingComponent {
  private readonly api = inject(AiTopupInvoicingAdminService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly views = VIEWS;
  readonly settings = signal<AiTopupInvoicingSwitch | null>(null);
  readonly settingsError = signal<string | null>(null);
  /** Never chosen for the person: turning it on needs it. */
  readonly vat = signal<AiTopupVatTreatment | null>(null);
  readonly saving = signal(false);

  readonly view = signal<AiTopupInvoiceListView>('undecided');
  readonly rows = signal<AiTopupInvoiceRow[]>([]);
  readonly loading = signal(false);
  readonly listError = signal<string | null>(null);
  readonly workingId = signal<number | null>(null);
  private readonly total = signal(0);
  private page = 1;
  private request: Subscription | null = null;

  readonly canSend = computed(() => !!this.settings()?.enabled && !!this.settings()?.live);
  readonly hasMore = computed(() => this.rows().length < this.total());
  readonly emptyLabel = computed(() => VIEWS.find((v) => v.key === this.view())!.empty);

  constructor() {
    this.loadSettings();
    this.show('undecided');
  }

  loadSettings(): void {
    this.settingsError.set(null);
    this.api
      .getSwitch()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (settings) => this.apply(settings),
        error: (err) => this.settingsError.set(extractApiErrorMessage(err)),
      });
  }

  async toggle(enabled: boolean): Promise<void> {
    const before = this.settings();
    if (!before || this.saving()) return;
    // The switch follows what the server says, not the click.
    this.settings.set({ ...before, enabled });
    this.saving.set(true);
    if (enabled) {
      const accepted = await this.dialog.confirm({
        title: 'Encender la facturación de recargas',
        message:
          'Desde ahora, cada recarga que se pague envía una factura real a la DIAN. Las ya pagadas quedan en «Por decidir».',
        confirmText: 'Encender',
        cancelText: 'Cancelar',
      });
      if (!accepted) {
        this.settings.set(before);
        this.saving.set(false);
        return;
      }
    }
    this.api
      .updateSwitch(enabled, this.vat())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (settings) => {
          this.saving.set(false);
          this.apply(settings);
          // The switch decides which ones are waiting.
          if (this.view() === 'attention') this.show('attention');
          this.toast.success(
            settings.enabled ? 'Facturación de recargas encendida.' : 'Facturación de recargas apagada.',
          );
        },
        error: (err) => {
          this.saving.set(false);
          this.settings.set(before);
          this.toast.error(extractApiErrorMessage(err));
        },
      });
  }

  show(view: AiTopupInvoiceListView): void {
    this.view.set(view);
    this.rows.set([]);
    this.total.set(0);
    this.page = 1;
    this.loadMore();
  }

  loadMore(): void {
    this.request?.unsubscribe();
    this.loading.set(true);
    this.listError.set(null);
    this.request = this.api
      .list(this.view(), this.page, PAGE_SIZE)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data, meta }) => {
          const known = new Set(this.rows().map((r) => r.topup_id));
          this.rows.update((rows) => [...rows, ...data.filter((r) => !known.has(r.topup_id))]);
          this.total.set(meta.total);
          this.page += 1;
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.listError.set(extractApiErrorMessage(err));
        },
      });
  }

  async invoice(row: AiTopupInvoiceRow): Promise<void> {
    const accepted = await this.dialog.confirm({
      title: 'Facturar esta recarga',
      message: `Se envía a la DIAN una factura real a nombre de ${row.store_name}. No se puede deshacer sin una nota crédito.`,
      confirmText: 'Facturar',
      cancelText: 'Cancelar',
    });
    if (accepted) {
      this.run(row, this.api.decide(row.topup_id, 'invoice'), 'Factura en camino.');
    }
  }

  skip(row: AiTopupInvoiceRow): void {
    this.run(
      row,
      this.api.decide(row.topup_id, 'skip'),
      'Queda sin factura. Puedes cambiarlo en «Todas».',
    );
  }

  retry(row: AiTopupInvoiceRow): void {
    this.run(row, this.api.retry(row.topup_id), 'Se está intentando de nuevo.');
  }

  canRetry(row: AiTopupInvoiceRow): boolean {
    return RETRYABLE.includes(row.state) || this.isUnfinished(row);
  }

  /** The switch only holds back new invoices, not what was already issued. */
  canRetryNow(row: AiTopupInvoiceRow): boolean {
    const isNewInvoice = row.state === 'pending' || row.state === 'attention';
    return isNewInvoice ? this.canSend() : !!this.settings()?.live;
  }

  private isUnfinished(row: AiTopupInvoiceRow): boolean {
    return row.state === 'issued' && !!row.last_error;
  }

  stateLabel(row: AiTopupInvoiceRow): string {
    if (this.isUnfinished(row)) return UNFINISHED_LABEL;
    const settings = this.settings();
    if (row.state === 'pending' && settings && !settings.live) {
      return 'En espera: la facturación de Vendix no está en producción';
    }
    if (row.state === 'pending' && settings && !settings.enabled) {
      return 'En espera: la facturación está apagada';
    }
    return row.state ? STATE_LABELS[row.state] : 'Pagada, sin factura';
  }

  documents(row: AiTopupInvoiceRow): string {
    return [
      row.invoice_number && `Factura ${row.invoice_number}`,
      row.credit_note_number && `Nota crédito ${row.credit_note_number}`,
    ]
      .filter(Boolean)
      .join(' · ');
  }

  private apply(settings: AiTopupInvoicingSwitch): void {
    this.settings.set(settings);
    this.vat.set(settings.vat);
  }

  private run(row: AiTopupInvoiceRow, request: Observable<unknown>, done: string): void {
    if (this.workingId() !== null) return;
    this.workingId.set(row.topup_id);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.workingId.set(null);
        this.toast.success(done);
        this.show(this.view());
      },
      error: (err) => {
        this.workingId.set(null);
        this.toast.error(extractApiErrorMessage(err));
        this.show(this.view());
      },
    });
  }
}
