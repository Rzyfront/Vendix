import { Component, computed, inject, input, output, signal } from '@angular/core';
import { firstValueFrom, Observable } from 'rxjs';

import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  IconComponent,
  SelectorComponent,
  ToastService,
  ToggleComponent,
} from '../../../../../../shared/components/index';
import type { BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import { STORE_TIMEZONE } from '../../../../../../shared/services/store-timezone.token';
import { VendixPrintApiService } from '../../../../../../shared/services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../../../../../shared/services/vendix-print/vendix-print-live.service';
import {
  PrintAgent,
  PrintPrinter,
  SHEET_PAPER_MM,
  paperKindOf,
} from '../../../../../../shared/services/vendix-print/vendix-print.models';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';

const ROLL_WIDTHS = [80, 58];

const CONNECTION_LABELS: Record<PrintPrinter['connection'], string> = {
  windows: 'Instalada en Windows',
  network: 'Impresora de red',
  bluetooth: 'Bluetooth',
  usb: 'Cable USB',
};

/** Rollos y, si está instalada en Windows, hojas. */
function paperOptions({ connection, paper_width_mm }: PrintPrinter) {
  const widths = [...ROLL_WIDTHS, ...(connection === 'windows' ? [SHEET_PAPER_MM] : [])];
  if (paperKindOf(paper_width_mm) === 'sheet') {
    // Otro ancho de hoja también se muestra como «Hojas», una sola vez.
    widths.splice(ROLL_WIDTHS.length, 1, paper_width_mm);
  } else if (!widths.includes(paper_width_mm)) {
    widths.push(paper_width_mm);
  }
  return widths.map((value) => ({
    value,
    label: paperKindOf(value) === 'sheet' ? 'Hojas' : `${value} mm`,
  }));
}
/** 0 = automática. Con la equivocada el tiquete sale cortado o con renglones partidos. */
const RESOLUTIONS = [
  { value: 0, label: 'Resolución automática' },
  { value: 203, label: '203 dpi (la más común)' },
  { value: 180, label: '180 dpi (Epson TM-T88)' },
];

/** Un equipo vinculado: si está conectado, sus impresoras, el papel y la prueba. */
@Component({
  selector: 'app-print-agent-card',
  standalone: true,
  host: { class: 'block' },
  imports: [
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    SelectorComponent,
    ToggleComponent,
  ],
  template: `
    <app-card>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="break-words text-base font-semibold text-text-primary">{{ agent().name }}</h3>
            <app-badge [variant]="agent().is_online ? 'success' : 'warning'">{{
              agent().is_online ? 'Conectado' : 'Desconectado'
            }}</app-badge>
          </div>
          <p class="text-xs text-text-secondary">
            @if (!agent().is_online) {
              {{ lastSeen() }}. Revisa que el equipo esté encendido y con Vendix Print abierto.
            } @else if (agent().app_version) {
              Versión {{ agent().app_version }}
            }
          </p>
        </div>
        @if (canManage()) {
          <div class="flex gap-2">
            <app-button size="sm" variant="outline" (clicked)="renameAgent()">Cambiar nombre</app-button>
            <app-button size="sm" variant="outline-danger" (clicked)="revoke()">Desvincular</app-button>
          </div>
        }
      </div>

      <ul class="mt-3 divide-y divide-border border-t border-border">
        @for (row of printers(); track row.key) {
          <li
            class="flex flex-col gap-3 py-3 md:flex-row md:items-center"
            [attr.data-testid]="'printer-' + row.printer.id"
          >
            <div class="flex min-w-0 flex-1 items-start gap-2">
              <app-icon name="printer" [size]="18" class="mt-0.5 shrink-0 text-text-secondary" />
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="break-words text-sm font-semibold text-text-primary">{{
                    row.printer.name
                  }}</span>
                  <app-badge [variant]="row.tone">{{ row.label }}</app-badge>
                </div>
                <p class="break-words text-xs text-text-secondary">{{ row.detail }}</p>
              </div>
            </div>
            @if (canManage()) {
              <div class="flex flex-wrap items-center gap-2">
                <app-toggle
                  [checked]="row.printer.is_active"
                  [ariaLabel]="'Usar ' + row.printer.name"
                  (changed)="update(row.printer, { is_active: $event })"
                />
                <app-selector
                  class="w-28"
                  size="sm"
                  [options]="row.widths"
                  [value]="row.printer.paper_width_mm"
                  [attr.aria-label]="'Papel de ' + row.printer.name"
                  (valueChange)="update(row.printer, { paper_width_mm: +$event! })"
                />
                @if (!row.isSheet) {
                  <app-selector
                    class="w-52"
                    size="sm"
                    [options]="resolutions"
                    [value]="row.printer.dpi ?? 0"
                    [attr.aria-label]="'Resolución de ' + row.printer.name"
                    (valueChange)="update(row.printer, { dpi: +$event! || null })"
                  />
                }
                <app-button
                  size="sm"
                  variant="ghost"
                  [ariaLabel]="'Cambiar nombre de ' + row.printer.name"
                  (clicked)="renamePrinter(row.printer)"
                >
                  <app-icon slot="icon" name="pencil" [size]="16" />
                </app-button>
                <app-button
                  size="sm"
                  variant="outline"
                  [disabled]="!row.printer.is_active || testing() !== null"
                  [loading]="testing() === row.printer.id"
                  (clicked)="test(row.printer)"
                  >Imprimir prueba</app-button
                >
              </div>
            }
          </li>
        } @empty {
          <li class="py-4 text-sm text-text-secondary">
            Este equipo todavía no ha informado impresoras. Aparecen solas cuando la app las encuentra.
          </li>
        }
      </ul>
    </app-card>
  `,
})
export class PrintAgentCardComponent {
  private readonly api = inject(VendixPrintApiService);
  private readonly live = inject(VendixPrintLiveService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly timezone = inject(STORE_TIMEZONE);

  readonly agent = input.required<PrintAgent>();
  readonly canManage = input(false);
  /** Algo se guardó (o falló): hay que volver a leer los equipos. */
  readonly changed = output<void>();

  protected readonly resolutions = RESOLUTIONS;
  protected readonly testing = signal<number | null>(null);
  /** Sube al fallar un guardado: interruptor y papel vuelven a lo que está guardado. */
  private readonly attempt = signal(0);

  protected readonly lastSeen = computed(() => {
    const at = this.agent().last_seen_at;
    const tz = this.timezone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    return at ? `Última conexión: ${formatPanelDateTime(at, tz)}` : 'Aún no se ha conectado';
  });

  protected readonly printers = computed(() =>
    this.agent().printers.map((printer) => {
      const [label, tone] = this.state(printer);
      const isSheet = paperKindOf(printer.paper_width_mm) === 'sheet';
      return {
        key: `${printer.id}-${this.attempt()}`,
        printer,
        label,
        tone,
        detail: [
          CONNECTION_LABELS[printer.connection],
          printer.printer_key !== printer.name && printer.printer_key,
          isSheet && 'Usa el tamaño, los márgenes y la orientación de cada documento',
          printer.status_message,
        ]
          .filter(Boolean)
          .join(' · '),
        isSheet,
        widths: paperOptions(printer),
      };
    }),
  );

  private state(printer: PrintPrinter): [string, BadgeVariant] {
    if (!printer.is_active) return ['Apagada en Vendix', 'neutral'];
    if (!this.agent().is_online) return ['Sin conexión', 'warning'];
    return printer.is_available ? ['Lista', 'success'] : ['No disponible', 'error'];
  }

  protected async test(printer: PrintPrinter): Promise<void> {
    if (this.testing() !== null) return;
    this.testing.set(printer.id);
    try {
      const job = await firstValueFrom(this.api.printTest(printer.id));
      await this.live.announceSent(job, `Prueba enviada a «${printer.name}».`);
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
    } finally {
      this.testing.set(null);
    }
  }

  protected update(
    printer: PrintPrinter,
    changes: Partial<Pick<PrintPrinter, 'name' | 'paper_width_mm' | 'dpi' | 'is_active'>>,
  ): Promise<void> {
    return this.save(this.api.updatePrinter(printer.id, changes));
  }

  protected async renamePrinter(printer: PrintPrinter): Promise<void> {
    const name = await this.askName('Nombre de la impresora', 'Ej: Cocina', printer.name, 120);
    if (name) await this.update(printer, { name });
  }

  protected async renameAgent(): Promise<void> {
    const name = await this.askName('Nombre del equipo', 'Ej: PC de la caja', this.agent().name, 100);
    if (name) await this.save(this.api.renameAgent(this.agent().id, name));
  }

  protected async revoke(): Promise<void> {
    const ok = await this.dialog.confirm({
      title: 'Desvincular equipo',
      message: `«${this.agent().name}» deja de imprimir. Lo que tenía asignado vuelve a salir con el cuadro del navegador y lo que estaba en cola queda por resolver.`,
      confirmText: 'Desvincular',
      cancelText: 'Volver',
      confirmVariant: 'danger',
    });
    if (ok) await this.save(this.api.revokeAgent(this.agent().id));
  }

  private async askName(title: string, placeholder: string, current: string, maxLength: number) {
    const answer = await this.dialog.prompt({
      title,
      message: '',
      placeholder,
      defaultValue: current,
      maxLength,
      confirmText: 'Guardar',
      cancelText: 'Volver',
    });
    const name = answer?.trim();
    return name && name !== current ? name : null;
  }

  private async save(request: Observable<unknown>): Promise<void> {
    try {
      await firstValueFrom(request);
      void this.live.refresh();
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
      this.attempt.update((n) => n + 1);
    }
    this.changed.emit();
  }
}
