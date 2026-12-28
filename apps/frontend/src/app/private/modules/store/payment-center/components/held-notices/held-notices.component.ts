import { ChangeDetectionStrategy, Component, inject, output, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ButtonComponent, CardComponent, IconComponent } from '../../../../../../shared/components';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import { HELD_REASON_TEXT, HeldNotice } from '../../interfaces/notice-source.interface';
import { PAYMENTS_VALIDATE_PERMISSION } from '../../interfaces/payment-center.interface';
import { PaymentAssistantService } from '../../services/payment-assistant.service';

/**
 * QUI-1467 · Avisos de un correo de varias tiendas que no se sabe de cuál son.
 * Los responde quien maneja todas esas tiendas; a los demás una línea les dice
 * que esperan al dueño. Sin ninguno no se ve nada.
 */
@Component({
  selector: 'app-held-notices',
  standalone: true,
  imports: [ButtonComponent, CardComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (forOwner(); as count) {
      <p class="mb-3 flex min-h-10 items-center gap-2 rounded-xl border border-border bg-warning/10 px-3 py-2 text-xs text-text-primary" data-testid="held-for-owner">
        <app-icon name="alert-triangle" [size]="14" class="shrink-0 text-warning" />
        <span class="min-w-0 flex-1">{{ count === 1 ? '1 aviso espera' : count + ' avisos esperan' }} que el dueño diga de qué tienda es</span>
      </p>
    }
    @if (notices().length) {
      <app-card class="mb-3 block" [responsive]="true">
        <h3 class="text-sm font-semibold text-text-primary">¿De qué tienda es este pago?</h3>
        <p class="mt-1 text-xs text-text-secondary">Ninguna tienda lo usa hasta que elijas.</p>
        <ul class="mt-3 space-y-3">
          @for (notice of notices(); track notice.id) {
            <li class="rounded-xl border border-border p-3" data-testid="held-notice">
              <p class="text-sm font-semibold text-text-primary">{{ notice.bank_name ?? 'Tu banco' }} · {{ money(notice.amount) }}</p>
              <p class="mt-1 break-words text-xs text-text-secondary">
                {{ date(notice.occurred_at ?? notice.received_at) }}
                @if (notice.payer_name) { · {{ notice.payer_name }} }
                @if (notice.destination_account_last4) { · Cuenta ···{{ notice.destination_account_last4 }} }
              </p>
              <p class="mt-1 text-xs text-text-secondary">Llegó por {{ notice.source.name }}. {{ REASON[notice.reason] }}</p>
              @if (!notice.trusted) {
                <p class="mt-1 flex items-start gap-1 text-xs text-warning" data-testid="held-untrusted">
                  <app-icon name="alert-triangle" [size]="12" class="mt-0.5 shrink-0" />
                  <span>No pudimos comprobar que este aviso sea auténtico: confirma en tu banco que el dinero llegó.</span>
                </p>
              }
              <div class="mt-3 flex flex-wrap gap-2">
                @for (store of notice.stores; track store.id) {
                  <app-button variant="outline" size="sm" [disabled]="working()" (clicked)="assign(notice, store.id)">{{ store.name }}</app-button>
                }
                <app-button variant="ghost" size="sm" [disabled]="working()" (clicked)="discard(notice)">No es una venta</app-button>
              </div>
            </li>
          }
        </ul>
      </app-card>
    }
  `,
})
export class HeldNoticesComponent {
  private readonly api = inject(PaymentAssistantService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly currency = inject(CurrencyFormatService);

  /** A notice reached a store: the inbox may show it now. */
  readonly placed = output<void>();

  readonly REASON = HELD_REASON_TEXT;
  readonly notices = signal<HeldNotice[]>([]);
  /** Waiting for someone who manages every store in doubt. */
  readonly forOwner = signal(0);
  readonly working = signal(false);

  constructor() {
    // Choosing the store decides a payment: only who validates them is asked.
    if (inject(AuthFacade).hasPermission(PAYMENTS_VALIDATE_PERMISSION)) void this.load();
  }

  private async load(): Promise<void> {
    // The inbox works without either of them; they are asked for on the next visit.
    const [notices, forOwner] = await Promise.allSettled([
      firstValueFrom(this.api.heldNotices()),
      firstValueFrom(this.api.heldForOwner()),
    ]);
    if (notices.status === 'fulfilled') this.notices.set(notices.value);
    if (forOwner.status === 'fulfilled') this.forOwner.set(forOwner.value);
  }

  money(value: number | null): string {
    return value == null ? 'Valor sin leer' : this.currency.format(value);
  }

  date(value: string): string {
    return formatPanelDateTime(value, this.storeSettings.timezone());
  }

  async assign(notice: HeldNotice, storeId: number): Promise<void> {
    const store = notice.stores.find((option) => option.id === storeId);
    await this.resolve(() => firstValueFrom(this.api.assignHeldNotice(notice.id, storeId)), `Aviso enviado a ${store?.name ?? 'la tienda'}`);
  }

  async discard(notice: HeldNotice): Promise<void> {
    const ok = await this.dialog.confirm({
      title: 'No es una venta',
      message: 'El aviso se descarta y ninguna tienda podrá usarlo para validar un pago.',
      confirmText: 'Descartar aviso',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (ok) await this.resolve(() => firstValueFrom(this.api.discardHeldNotice(notice.id)), 'Aviso descartado');
  }

  private async resolve(change: () => Promise<void>, done: string): Promise<void> {
    if (this.working()) return;
    this.working.set(true);
    try {
      await change();
      this.toast.success(done);
      this.placed.emit();
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No se pudo guardar. Inténtalo de nuevo.');
    } finally {
      this.working.set(false);
    }
    // Someone else may have answered it already.
    await this.load();
  }
}
