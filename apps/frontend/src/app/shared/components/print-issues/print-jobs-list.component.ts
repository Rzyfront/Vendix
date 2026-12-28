import { Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { firstValueFrom, Observable } from 'rxjs';

import { extractApiErrorMessage } from '../../../core/utils/api-error-handler';
import { STORE_TIMEZONE } from '../../services/store-timezone.token';
import { DocumentPrintService } from '../../services/print/document-print.service';
import { isUnanswered, patient } from '../../services/vendix-print/direct-print.service';
import { VendixPrintApiService } from '../../services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../services/vendix-print/vendix-print-live.service';
import { PrintJob, paperKindOf } from '../../services/vendix-print/vendix-print.models';
import { formatPanelDateTime } from '../../utils/date.util';
import { BadgeComponent, BadgeVariant } from '../badge/badge.component';
import { ButtonComponent } from '../button/button.component';
import { DialogService } from '../dialog/dialog.service';
import { SelectorComponent } from '../selector/selector.component';
import { ToastService } from '../toast/toast.service';

interface JobRow {
  job: PrintJob;
  when: string;
  label: string;
  tone: BadgeVariant;
  detail: string | null;
  /** Espera una decisión de la persona. */
  open: boolean;
  /** Pudo haber salido: primero hay que mirar la impresora. */
  unconfirmed: boolean;
  canRetry: boolean;
  others: { value: number; label: string }[];
}

const STATUS: Record<PrintJob['status'], [string, BadgeVariant]> = {
  pending: ['En cola', 'neutral'],
  sent: ['Imprimiendo', 'info'],
  printed: ['Impresa', 'success'],
  failed: ['No salió', 'error'],
  needs_review: ['Por verificar', 'warning'],
  cancelled: ['Descartada', 'neutral'],
};

/** Impresiones con lo que se puede hacer con cada una. Nunca reimprime sola. */
@Component({
  selector: 'app-print-jobs-list',
  standalone: true,
  imports: [BadgeComponent, ButtonComponent, SelectorComponent],
  template: `
    <ul class="divide-y divide-border">
      @for (row of rows(); track row.job.id) {
        <li class="space-y-2 py-3" [attr.data-testid]="'print-job-' + row.job.id">
          <div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
            <div class="min-w-0">
              <p class="break-words text-sm font-semibold text-text-primary">{{ row.job.title }}</p>
              <p class="text-xs text-text-secondary">
                {{ row.job.printer.name }} · {{ row.when }}
                @if (row.job.copies > 1) {
                  · {{ row.job.copies }} copias
                }
              </p>
            </div>
            <app-badge [variant]="row.tone">{{ row.label }}</app-badge>
          </div>
          @if (row.detail) {
            <p class="text-sm text-text-secondary">{{ row.detail }}</p>
          }
          @if (row.open) {
            <div class="flex flex-wrap gap-2">
              @if (row.unconfirmed) {
                <app-button
                  size="sm"
                  variant="outline"
                  [disabled]="busy() !== null"
                  (clicked)="confirmPrinted(row.job)"
                  >Sí salió</app-button
                >
              }
              @if (row.canRetry) {
                <app-button
                  size="sm"
                  [variant]="row.unconfirmed ? 'outline' : 'primary'"
                  [disabled]="busy() !== null"
                  [loading]="busy() === row.job.id"
                  (clicked)="retry(row.job)"
                  >{{ row.unconfirmed ? 'No salió, reintentar' : 'Reintentar' }}</app-button
                >
              }
              @if (row.others.length) {
                <app-button
                  size="sm"
                  variant="outline"
                  [disabled]="busy() !== null"
                  (clicked)="choosing.set(choosing() === row.job.id ? null : row.job.id)"
                  >Usar otra impresora</app-button
                >
              }
              <app-button
                size="sm"
                variant="outline"
                [disabled]="busy() !== null"
                (clicked)="printInBrowser(row.job)"
                >{{
                  row.unconfirmed ? 'No salió, imprimir desde el navegador' : 'Imprimir desde el navegador'
                }}</app-button
              >
              <app-button
                size="sm"
                variant="ghost"
                [disabled]="busy() !== null"
                (clicked)="discard(row.job)"
                >Descartar</app-button
              >
            </div>
            @if (choosing() === row.job.id) {
              <app-selector
                label="¿En cuál impresora?"
                placeholder="Elige una impresora"
                [options]="row.others"
                [disabled]="busy() !== null"
                (valueChange)="retry(row.job, $event)"
              />
            }
          }
        </li>
      }
    </ul>
  `,
})
export class PrintJobsListComponent {
  private readonly api = inject(VendixPrintApiService);
  private readonly live = inject(VendixPrintLiveService);
  private readonly documentPrint = inject(DocumentPrintService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly timezone = inject(STORE_TIMEZONE);

  readonly jobs = input.required<PrintJob[]>();
  /** Algo cambió: quien muestra la lista la vuelve a pedir. */
  readonly changed = output<void>();

  /** «Volver a intentar» puede tocarse con la lista ya cerrada. */
  private closed = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => (this.closed = true));
  }

  protected readonly busy = signal<number | null>(null);
  protected readonly choosing = signal<number | null>(null);

  protected readonly rows = computed<JobRow[]>(() => {
    const printers = this.live.summary()?.printers ?? [];
    const tz = this.timezone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    return this.jobs().map((job) => {
      const waiting =
        job.status === 'pending' &&
        printers.find((p) => p.id === job.printer.id)?.is_online === false;
      // Una hoja no sale por un rollo ni al contrario; la de prueba, en cualquiera.
      const paper = job.paper ?? paperKindOf(job.printer.paper_width_mm);
      const fits = (paper_width_mm: number) =>
        job.format_type === null || paperKindOf(paper_width_mm) === paper;
      const failed = job.status === 'failed' || job.status === 'needs_review';
      const [label, tone] = waiting
        ? (['Equipo desconectado', 'warning'] as const)
        : STATUS[job.status];
      return {
        job,
        label,
        tone,
        when: formatPanelDateTime(job.created_at, tz),
        detail: waiting
          ? 'Saldrá sola si el equipo vuelve a conectarse antes de 30 minutos.'
          : failed
            ? job.error_message || 'La impresora no confirmó la impresión.'
            : null,
        open: failed || waiting,
        unconfirmed: job.status === 'needs_review' && job.error_code === 'unconfirmed',
        canRetry: failed && printers.some((p) => p.id === job.printer.id && fits(p.paper_width_mm)),
        others: printers
          .filter((p) => p.id !== job.printer.id && fits(p.paper_width_mm))
          .map((p) => ({
            value: p.id,
            label: `${p.name} (${p.agent_name}${p.is_online ? '' : ', desconectado'})`,
          })),
      };
    });
  });

  protected retry(job: PrintJob, printerId?: string | number | null): Promise<void> {
    return this.run(job, this.api.retry(job.id, Number(printerId) || undefined), (sent) =>
      this.live.announceSent(sent),
    );
  }

  /** Sale de la cola antes de abrir el cuadro: nunca por los dos lados. */
  protected printInBrowser(job: PrintJob, requestId: string = crypto.randomUUID()): Promise<void> {
    return this.run(
      job,
      this.api.takeForBrowser(job.id, requestId).pipe(patient()),
      async ({ html, copies }) => {
        void this.live.refresh();
        await this.documentPrint.printGatewayHtml(html, copies, {
          sandbox: true,
          detectDialog: false,
        });
      },
      // Pudo salir de la cola sin que la hoja llegara: repetir la pide otra vez.
      () => void this.printInBrowser(job, requestId),
    );
  }

  protected confirmPrinted(job: PrintJob): Promise<void> {
    return this.run(job, this.api.confirmPrinted(job.id));
  }

  protected async discard(job: PrintJob): Promise<void> {
    const ok = await this.dialog.confirm({
      title: 'Descartar impresión',
      message: `«${job.title}» no se va a imprimir.`,
      confirmText: 'Descartar',
      cancelText: 'Volver',
      confirmVariant: 'danger',
    });
    if (ok) await this.run(job, this.api.cancel(job.id));
  }

  private async run<T>(
    job: PrintJob,
    request: Observable<T>,
    done: (result: T) => Promise<unknown> = () => this.live.refresh(),
    again?: () => void,
  ): Promise<void> {
    if (this.busy() !== null) return;
    this.busy.set(job.id);
    try {
      const result = await firstValueFrom(request);
      this.choosing.set(null);
      await done(result);
    } catch (error) {
      if (again && isUnanswered(error)) {
        let used = false;
        this.toast.error(
          `No se pudo abrir «${job.title}» en el navegador. Revisa el internet y vuelve a intentar.`,
          {
            action: {
              label: 'Volver a intentar',
              // El aviso no se cierra solo: un segundo toque no debe imprimir otra vez.
              onClick: () => {
                if (used) return;
                used = true;
                again();
              },
            },
          },
        );
      } else {
        this.toast.error(extractApiErrorMessage(error));
      }
    } finally {
      this.busy.set(null);
      if (!this.closed) this.changed.emit();
    }
  }
}
