import { Component, computed, inject, input, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import type { BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import { VendixPrintApiService } from '../../../../../../shared/services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../../../../../shared/services/vendix-print/vendix-print-live.service';
import {
  PrintOverviewRow,
  PrintRouteScopes,
  RouteFormat,
} from '../../../../../../shared/services/vendix-print/vendix-print.models';
import { PRINT_DOCUMENTS } from './print-documents';

interface OverviewLine {
  key: string;
  label: string;
  scope: string | null;
  where: string;
  why: string;
  badge: string;
  tone: BadgeVariant;
  /** Impresoras donde se puede probar. */
  places: PrintOverviewRow['places'];
}

/** Nombre propio cuando dos documentos que se eligen juntos salen distinto. */
const FORMAT_LABEL: Partial<Record<RouteFormat, string>> = {
  pos_sale_ticket: 'Tickets',
  pos_electronic_invoice: 'Facturas del punto de venta',
  withholding_practiced: 'Certificados de retención practicada',
  withholding_suffered: 'Certificados de retención que te hicieron',
  withholding_employee_certificate: 'Certificados de empleados',
};

const WHY: Record<PrintOverviewRow['source'], string> = {
  rule: 'Elegido para esta área o caja',
  choice: 'Elegido en el equipo',
  all: 'Imprime todo',
  register: 'Las que salen solas, con los tickets',
  backup: 'Respaldo',
  browser: 'Se abre la ventana de impresión de quien imprime',
};

/** Los documentos que nadie imprime, en palabras. */
export function unprinted(rows: PrintOverviewRow[], scopes: PrintRouteScopes): string[] {
  return overviewLines(rows, scopes)
    .filter((line) => line.places.length === 0)
    .map((line) => [line.label, line.scope].filter(Boolean).join(' · '));
}

function overviewLines(rows: PrintOverviewRow[], scopes: PrintRouteScopes): OverviewLine[] {
  const same = (list: PrintOverviewRow[]) =>
    JSON.stringify(list.map(({ format_type: _, ...row }) => row));
  return PRINT_DOCUMENTS.flatMap((group) => group.documents)
    .filter((doc) => doc.scope !== 'kds_id' || scopes.stations.length > 0)
    .flatMap((doc) => {
      const byFormat = doc.formats.map((format) => rows.filter((r) => r.format_type === format));
      const together = byFormat.every((list) => same(list) === same(byFormat[0]));
      return (together ? byFormat.slice(0, 1) : byFormat).flatMap((list) =>
        list.map((row) =>
          overviewLine(row, together ? doc.label : (FORMAT_LABEL[row.format_type] ?? doc.label), list.length > 1),
        ),
      );
    });
}

function overviewLine(row: PrintOverviewRow, label: string, split: boolean): OverviewLine {
  const [main] = row.places;
  const names = row.places.map((p) =>
    p.printer_name === p.agent_name ? p.agent_name : `${p.agent_name} · ${p.printer_name}`,
  );
  const [badge, tone]: [string, BadgeVariant] =
    row.issue === 'nobody'
      ? ['Nadie lo imprime', 'warning']
      : row.issue === 'paper'
        ? ['Otro papel', 'warning']
        : row.issue === 'not_ready'
          ? ['No está listo', 'error']
          : row.issue === 'auto_only'
            ? ['Solo las automáticas', 'warning']
            : row.places.length > 1
              ? [`Sale en ${row.places.length}`, 'warning']
              : ['Listo', 'success'];
  const why = [
    row.issue === 'paper'
      ? 'Su plantilla es de otro papel: sale desde el navegador'
      : WHY[row.source],
    row.source === 'register' &&
      (row.backup
        ? 'Las que se impriman a mano, en el respaldo'
        : (row.issue === 'auto_only' || row.issue === 'not_ready') &&
          'Las que se impriman a mano, desde el navegador'),
    row.issue === 'not_ready' && !row.backup && 'Sin respaldo: espera a que ese equipo vuelva',
    row.source !== 'backup' && row.backup && `Respaldo: ${row.backup.agent_name}`,
    main?.only_some_people && 'Solo de algunas personas',
  ];
  return {
    key: `${row.format_type}-${row.kds_id ?? row.cash_register_id ?? 'all'}`,
    label,
    scope: row.scope_name ?? (split ? 'Sin caja abierta' : null),
    where: names.join(' y ') || 'Navegador',
    why: why.filter(Boolean).join(' · '),
    badge,
    tone,
    places: row.places,
  };
}

/** «Qué sale y dónde»: lo mismo que decide el servidor al imprimir, antes de imprimir. */
@Component({
  selector: 'app-print-overview',
  standalone: true,
  host: { class: 'block' },
  imports: [BadgeComponent, ButtonComponent, CardComponent, IconComponent],
  template: `
    <app-card>
      <p class="text-xs text-text-secondary">
        Primero va lo elegido para un área o caja, luego lo elegido en un equipo, luego el que imprime
        todo y, si no puede, el de respaldo. Lo que nadie imprime sale desde el navegador.
      </p>
      <div
        class="mt-3 hidden border-b border-border pb-2 text-xs font-semibold text-text-secondary md:grid md:grid-cols-[1fr_1.4fr_9rem_7rem] md:gap-3"
        aria-hidden="true"
      >
        <span>Qué sale</span><span>Dónde</span><span>Estado</span><span></span>
      </div>
      <ul class="divide-y divide-border">
        @for (line of lines(); track line.key) {
          <li
            class="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 py-3 md:grid-cols-[1fr_1.4fr_9rem_7rem]"
            [attr.data-testid]="'overview-' + line.key"
          >
            <div class="min-w-0">
              <p class="break-words text-sm font-semibold text-text-primary">{{ line.label }}</p>
              @if (line.scope) {
                <p class="text-xs text-text-secondary">{{ line.scope }}</p>
              }
            </div>
            <div class="order-3 col-span-2 min-w-0 md:order-none md:col-span-1">
              <p class="flex items-center gap-1.5 break-words text-sm text-text-primary">
                <app-icon
                  [name]="line.places.length ? 'printer' : 'globe'"
                  [size]="14"
                  class="shrink-0 text-text-secondary"
                />
                {{ line.where }}
              </p>
              <p class="text-xs text-text-secondary">{{ line.why }}</p>
            </div>
            <app-badge class="justify-self-end md:justify-self-start" [variant]="line.tone">{{ line.badge }}</app-badge>
            @if (canManage() && line.places.length) {
              <app-button
                class="order-4 col-span-2 justify-self-start md:order-none md:col-span-1 md:justify-self-end"
                size="sm"
                variant="outline"
                [ariaLabel]="'Imprimir prueba de ' + line.label"
                [disabled]="testing() !== null"
                [loading]="testing() === line.key"
                (clicked)="test(line)"
                >Probar</app-button
              >
            }
          </li>
        }
      </ul>
    </app-card>
  `,
})
export class PrintOverviewComponent {
  private readonly api = inject(VendixPrintApiService);
  private readonly live = inject(VendixPrintLiveService);
  private readonly toast = inject(ToastService);

  readonly rows = input.required<PrintOverviewRow[]>();
  readonly scopes = input.required<PrintRouteScopes>();
  readonly canManage = input(false);

  protected readonly testing = signal<string | null>(null);
  protected readonly lines = computed(() => overviewLines(this.rows(), this.scopes()));

  /** Una hoja de prueba con el nombre del documento, donde saldría el de verdad. */
  protected async test(line: OverviewLine): Promise<void> {
    if (this.testing() !== null) return;
    this.testing.set(line.key);
    try {
      const label = [line.label, line.scope].filter(Boolean).join(' · ').slice(0, 60);
      const jobs = [];
      for (const { printer_id } of line.places) {
        jobs.push(await firstValueFrom(this.api.printTest(printer_id, label)));
      }
      await this.live.announceSent(jobs);
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
    } finally {
      this.testing.set(null);
    }
  }
}
