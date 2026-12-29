import { Component, computed, inject, signal } from '@angular/core';

import { extractApiErrorMessage } from '../../../core/utils/api-error-handler';
import {
  KitchenPrintIssue,
  KitchenPrintLiveService,
} from '../../services/kitchen-print/kitchen-print-live.service';
import { STORE_TIMEZONE } from '../../services/store-timezone.token';
import { formatPanelDateTime } from '../../utils/date.util';
import { BadgeComponent } from '../badge/badge.component';
import { ButtonComponent } from '../button/button.component';
import { DialogService } from '../dialog/dialog.service';
import { ToastService } from '../toast/toast.service';

const KIND: Record<KitchenPrintIssue['kind'], string> = {
  comanda: 'Comanda',
  correction: 'Corrección de comanda',
  cancelled: 'Cancelado de comanda',
};

/** QUI-1484 — comandas que debían salir solas y siguen sin imprimir. */
@Component({
  selector: 'app-kitchen-print-issues',
  standalone: true,
  imports: [BadgeComponent, ButtonComponent],
  template: `
    <ul class="divide-y divide-border">
      @for (row of rows(); track row.issue.id) {
        <li class="space-y-2 py-3" [attr.data-testid]="'kitchen-print-' + row.issue.id">
          <div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
            <div class="min-w-0">
              <p class="break-words text-sm font-semibold text-text-primary">{{ row.title }}</p>
              <p class="text-xs text-text-secondary">{{ row.when }}</p>
            </div>
            <app-badge [variant]="row.unconfirmed ? 'warning' : 'error'">{{
              row.unconfirmed ? 'Por verificar' : 'Sin imprimir'
            }}</app-badge>
          </div>
          <p class="text-sm text-text-secondary">{{ row.detail }}</p>
          <div class="flex flex-wrap gap-2">
            @if (row.unconfirmed) {
              <app-button
                size="sm"
                variant="outline"
                [disabled]="busy() !== null"
                (clicked)="run(row.issue, 'confirm')"
                >Sí salió</app-button
              >
            }
            <app-button
              size="sm"
              [variant]="row.unconfirmed ? 'outline' : 'primary'"
              [disabled]="busy() !== null"
              [loading]="busy() === row.issue.id"
              (clicked)="run(row.issue, 'retry')"
              >{{ row.unconfirmed ? 'No salió, reintentar' : 'Reintentar' }}</app-button
            >
            <app-button
              size="sm"
              variant="outline"
              [disabled]="busy() !== null"
              (clicked)="run(row.issue, 'here')"
              >Imprimir en este equipo</app-button
            >
            <app-button
              size="sm"
              variant="ghost"
              [disabled]="busy() !== null"
              (clicked)="discard(row.issue, row.title)"
              >Descartar</app-button
            >
          </div>
        </li>
      }
    </ul>
  `,
})
export class KitchenPrintIssuesComponent {
  private readonly kitchen = inject(KitchenPrintLiveService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly timezone = inject(STORE_TIMEZONE);

  protected readonly busy = signal<number | null>(null);

  protected readonly rows = computed(() => {
    const tz = this.timezone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const device = this.kitchen.status()?.device;
    return this.kitchen.issues().map((issue) => ({
      issue,
      title: `${KIND[issue.kind]} · Pedido #${issue.order_number ?? issue.order_id}`,
      when: formatPanelDateTime(issue.created_at, tz),
      unconfirmed: issue.error_code === 'unconfirmed',
      detail:
        issue.error_message ||
        (!device
          ? 'No hay una impresora ni un equipo marcado para las comandas.'
          : device.is_online
            ? `Espera a «${device.name}».`
            : `«${device.name}» no tiene Vendix abierto.`),
    }));
  });

  protected async run(issue: KitchenPrintIssue, action: 'retry' | 'here' | 'confirm' | 'discard'): Promise<void> {
    if (this.busy() !== null) return;
    this.busy.set(issue.id);
    try {
      if (action === 'retry') await this.kitchen.retry(issue.id);
      else if (action === 'confirm') await this.kitchen.confirmPrinted(issue.id);
      else if (action === 'discard') await this.kitchen.discard(issue.id);
      else if (!(await this.kitchen.printHere(issue.id))) {
        this.toast.error('No se pudo imprimir la comanda en este equipo.');
      }
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
      void this.kitchen.refresh();
    } finally {
      this.busy.set(null);
    }
  }

  protected async discard(issue: KitchenPrintIssue, title: string): Promise<void> {
    const ok = await this.dialog.confirm({
      title: 'Descartar comanda',
      message: `«${title}» no se va a imprimir.`,
      confirmText: 'Descartar',
      cancelText: 'Volver',
      confirmVariant: 'danger',
    });
    if (ok) await this.run(issue, 'discard');
  }
}
