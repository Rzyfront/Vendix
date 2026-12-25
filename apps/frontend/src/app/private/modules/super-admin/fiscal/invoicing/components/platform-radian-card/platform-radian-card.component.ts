import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AlertBannerComponent,
  ButtonComponent,
  ConfirmationModalComponent,
  IconComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { describeApiFailure } from '../../../../../store/invoicing/utils/invoicing-errors.util';
import { dianEventLabel } from '../../../../../store/invoicing/utils/dian-events.util';
import { FiscalBillingAdminService } from '../../../../subscriptions/services/fiscal-billing-admin.service';
import type {
  PlatformDianEvent,
  PlatformRadianStatus,
  PlatformRadianSummary,
} from '../../../../subscriptions/interfaces/platform-invoice-document.interface';
import { PanelDatePipe } from '../../../../../../../shared/pipes/panel-date.pipe';

/** Errors meaning "this document does not carry RADIAN events": hide the card. */
const UNSUPPORTED_CODES = new Set(['FISCAL_DOCUMENT_UNSUPPORTED', 'DIAN_EVENT_001']);

const STATUS_LABELS: Record<PlatformRadianStatus, string> = {
  none: 'Sin acuse',
  acknowledged: 'Acuse',
  goods_received: 'Recibido',
  claimed: 'Reclamada',
  accepted: 'Aceptada',
  tacitly_accepted: 'Aceptada tácitamente',
};

const STATUS_CLASSES: Record<PlatformRadianStatus, string> = {
  none: 'bg-surface-secondary text-text-secondary border-border',
  acknowledged: 'bg-info-light text-info border-info',
  goods_received: 'bg-info-light text-info border-info',
  claimed: 'bg-error-light text-error border-error',
  accepted: 'bg-success-light text-success border-success',
  tacitly_accepted: 'bg-success-light text-success border-success',
};

const EVENT_STATUS: Record<string, { label: string; classes: string }> = {
  accepted: { label: 'Registrado', classes: 'bg-success-light text-success' },
  rejected: { label: 'Rechazado', classes: 'bg-error-light text-error' },
  error: { label: 'Error', classes: 'bg-error-light text-error' },
  pending: { label: 'Pendiente', classes: 'bg-warning-light text-warning' },
};

/**
 * Tarjeta «Aceptación RADIAN» de una factura de plataforma (QUI-1188).
 *
 * Vendix es el EMISOR: los eventos 030-033 los registra el comercio, así que
 * la tarjeta solo los CONSULTA en la DIAN («Actualizar desde la DIAN») y
 * ofrece «Registrar aceptación tácita» (034) cuando el backend dice que
 * procede. Si el documento no admite eventos (nota, documento soporte, no
 * aceptado) la tarjeta no se pinta.
 */
@Component({
  selector: 'app-platform-radian-card',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PanelDatePipe,
    DatePipe,
    AlertBannerComponent,
    ButtonComponent,
    ConfirmationModalComponent,
    IconComponent,
  ],
  template: `
    @if (!unsupported()) {
      <section class="rounded-card border border-border bg-surface p-3.5 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <app-icon name="shield-check" [size]="16" class="text-text-secondary shrink-0"></app-icon>
            <h3 class="text-xs font-semibold uppercase tracking-wider text-text-secondary">
              Aceptación RADIAN
            </h3>
            @if (summary(); as s) {
              <span
                class="inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium"
                [class]="statusClasses(s.status)"
              >
                {{ statusLabel(s.status) }}
              </span>
            }
          </div>

          <div class="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
            <app-button
              variant="outline"
              size="sm"
              customClasses="w-full sm:w-auto"
              [loading]="syncing()"
              [disabled]="loading() || registering()"
              (clicked)="onSync()"
            >
              <app-icon slot="icon" name="refresh-cw" [size]="14"></app-icon>
              Actualizar desde la DIAN
            </app-button>
            @if (summary()?.tacit_acceptance?.allowed) {
              <app-button
                variant="primary"
                size="sm"
                customClasses="w-full sm:w-auto"
                [loading]="registering()"
                [disabled]="syncing()"
                (clicked)="confirmOpen.set(true)"
              >
                <app-icon slot="icon" name="file-check" [size]="14"></app-icon>
                Registrar aceptación tácita
              </app-button>
            }
          </div>
        </div>

        @if (loading()) {
          <div class="flex items-center gap-2 py-2 text-xs text-text-secondary">
            <div class="inline-block h-4 w-4 animate-spin rounded-full border-b-2 border-primary"></div>
            Consultando eventos RADIAN…
          </div>
        } @else if (loadError(); as err) {
          <app-alert-banner variant="warning">
            {{ err }}
            <app-button variant="ghost" size="sm" customClasses="ml-1" (clicked)="reload()">
              Reintentar
            </app-button>
          </app-alert-banner>
        } @else if (summary(); as s) {
          <p class="text-xs text-text-secondary">
            @if (s.last_synced_at) {
              Consultado en la DIAN el {{ s.last_synced_at | panelDate: 'short' }}.
            } @else {
              No hay eventos del comercio guardados; use «Actualizar desde la DIAN» para consultarlos.
            }
            El acuse, el reclamo, el recibo y la aceptación expresa los registra el comercio.
          </p>

          @if (!s.tacit_acceptance.allowed && s.tacit_acceptance.reason && s.status !== 'accepted' && s.status !== 'tacitly_accepted') {
            <p class="flex items-start gap-1.5 text-xs text-text-secondary">
              <app-icon name="circle-alert" [size]="14" class="mt-0.5 shrink-0"></app-icon>
              <span>Aceptación tácita: {{ s.tacit_acceptance.reason }}</span>
            </p>
          }

          @if (s.events.length === 0) {
            <p class="rounded-card border border-dashed border-border p-3 text-center text-xs text-text-secondary">
              Sin eventos registrados. Pulse «Actualizar desde la DIAN» para consultarlos.
            </p>
          } @else {
            <ul class="space-y-2" aria-label="Historial de eventos RADIAN">
              @for (ev of s.events; track ev.id) {
                <li class="flex flex-col gap-1 rounded-card border border-border p-3 text-xs sm:flex-row sm:items-start sm:justify-between">
                  <div class="min-w-0 space-y-0.5">
                    <div class="flex flex-wrap items-center gap-2 font-medium text-text-primary">
                      <span>{{ ev.event_code }} · {{ eventLabel(ev.event_code) }}</span>
                      <span class="rounded-full px-2 py-0.5 text-[10px]" [class]="eventStatus(ev).classes">
                        {{ eventStatus(ev).label }}
                      </span>
                    </div>
                    <p class="text-text-secondary">
                      {{ ev.source === 'vendix' ? 'Registrado por Vendix' : 'Registrado por el comercio' }}
                    </p>
                    @if (ev.status !== 'accepted' && ev.dian_status_message) {
                      <p class="text-error break-words">{{ ev.dian_status_message }}</p>
                    }
                    <p class="font-mono text-text-secondary break-all">
                      CUDE: {{ ev.cude ?? 'Sin CUDE' }}
                    </p>
                  </div>
                  <span class="shrink-0 text-text-secondary">
                    {{ (ev.event_date ?? ev.issued_at ?? ev.created_at) | date: 'mediumDate': 'UTC' }}
                  </span>
                </li>
              }
            </ul>
          }
        }
      </section>

      <app-confirmation-modal
        [(isOpen)]="confirmOpen"
        title="Registrar aceptación tácita"
        message="Se enviará a la DIAN el evento 034 con la manifestación bajo juramento de que el comercio recibió el bien o servicio y no aceptó ni reclamó en los 3 días hábiles siguientes. Antes de enviarlo se vuelve a consultar la DIAN. ¿Continuar?"
        confirmText="Registrar"
        (confirm)="onRegisterTacit()"
        (cancel)="confirmOpen.set(false)"
      />
    }
  `,
})
export class PlatformRadianCardComponent {
  private readonly fiscal = inject(FiscalBillingAdminService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  /** `fiscal_transmissions.id` of an accepted platform sales invoice. */
  readonly transmissionId = input.required<number>();

  readonly summary = signal<PlatformRadianSummary | null>(null);
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly unsupported = signal(false);
  readonly syncing = signal(false);
  readonly registering = signal(false);
  readonly confirmOpen = signal(false);

  constructor() {
    effect(() => {
      const id = this.transmissionId();
      untracked(() => this.load(id));
    });
  }

  statusLabel(status: PlatformRadianStatus): string {
    return STATUS_LABELS[status] ?? status;
  }

  statusClasses(status: PlatformRadianStatus): string {
    return STATUS_CLASSES[status] ?? STATUS_CLASSES.none;
  }

  eventLabel(code: string): string {
    return dianEventLabel(code);
  }

  eventStatus(ev: PlatformDianEvent): { label: string; classes: string } {
    return EVENT_STATUS[ev.status ?? 'pending'] ?? EVENT_STATUS['pending'];
  }

  reload(): void {
    this.load(this.transmissionId());
  }

  onSync(): void {
    const id = this.transmissionId();
    this.syncing.set(true);
    this.fiscal
      .syncPlatformRadian(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.syncing.set(false);
          this.summary.set(result);
          this.loadError.set(null);
          if (result.sync.success) {
            this.toast.success('Eventos RADIAN actualizados desde la DIAN', 'RADIAN');
          } else {
            this.toast.warning(
              `No se pudo actualizar desde la DIAN (${result.sync.message}). Se muestran los eventos guardados.`,
              'RADIAN',
            );
          }
        },
        error: (err: unknown) => {
          this.syncing.set(false);
          this.toast.error(describeApiFailure(err).message, 'RADIAN');
        },
      });
  }

  onRegisterTacit(): void {
    const id = this.transmissionId();
    this.confirmOpen.set(false);
    this.registering.set(true);
    this.fiscal
      .registerPlatformDianEvent(id, { event_code: '034' })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (event) => {
          this.registering.set(false);
          if (event?.status === 'accepted') {
            this.toast.success('Aceptación tácita registrada en la DIAN', 'RADIAN');
          } else if (event?.status === 'error') {
            // No DIAN verdict (timeout, network): the outcome is unknown.
            this.toast.error(
              'No se pudo confirmar el envío a la DIAN. Pulse «Actualizar desde la DIAN» antes de reintentar.',
              'RADIAN',
            );
          } else {
            this.toast.error(
              event?.dian_status_message ?? 'La DIAN no aceptó la aceptación tácita.',
              'RADIAN',
            );
          }
          this.load(id);
        },
        error: (err: unknown) => {
          this.registering.set(false);
          this.toast.error(describeApiFailure(err).message, 'RADIAN');
          this.load(id);
        },
      });
  }

  private load(id: number): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.fiscal
      .getPlatformRadianSummary(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (summary) => {
          this.summary.set(summary);
          this.unsupported.set(false);
          this.loading.set(false);
        },
        error: (err: unknown) => {
          const failure = describeApiFailure(err);
          this.loading.set(false);
          this.summary.set(null);
          if (failure.errorCode && UNSUPPORTED_CODES.has(failure.errorCode)) {
            this.unsupported.set(true);
            return;
          }
          this.loadError.set(`No se pudo consultar el estado RADIAN: ${failure.message}`);
        },
      });
  }
}
