import {
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DecimalPipe } from '@angular/common';
import { FormControl, FormGroup } from '@angular/forms';

import { AIEngineService } from '../services/ai-engine.service';
import { AICostReport, AICostRow } from '../interfaces';
import {
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  InputComponent,
  ToastService,
} from '../../../../../shared/components/index';
import { toLocalDateString } from '../../../../../shared/utils/date.util';
import { buildAppHealthQuery } from './ai-app-health-panel.component';

const DEFAULT_DAYS = 30;

export type AICostBreakdown = 'store' | 'model' | 'tool' | 'agent' | 'flow';

/** Desgloses del reporte, en el orden en que se ofrecen. */
export const COST_BREAKDOWNS: ReadonlyArray<{
  key: AICostBreakdown;
  label: string;
  column: string;
  hint: string;
}> = [
  {
    key: 'store',
    label: 'Tienda',
    column: 'Tienda',
    hint: 'Todo lo que gastó cada tienda en IA (Plataforma = llamadas sin tienda).',
  },
  {
    key: 'model',
    label: 'Modelo',
    column: 'Modelo',
    hint: 'Gasto por modelo del proveedor.',
  },
  {
    key: 'tool',
    label: 'Herramienta',
    column: 'Herramienta',
    hint: 'Llamadas de IA que hizo cada herramienta mientras se ejecutaba (por ejemplo, generar una descripción).',
  },
  {
    key: 'agent',
    label: 'Agente o app',
    column: 'Agente o app',
    hint: 'Gasto por agente (Vex, Vexi) y por cada app de IA.',
  },
  {
    key: 'flow',
    label: 'Flujo',
    column: 'Flujo',
    hint: 'Pasos de IA de cada flujo (lectura de documentos, resúmenes y pasos de IA).',
  },
];

const ROWS_OF: Record<AICostBreakdown, keyof AICostReport> = {
  store: 'by_store',
  model: 'by_model',
  tool: 'by_tool',
  agent: 'by_agent',
  flow: 'by_flow',
};

/**
 * Reporte de costos de IA (T5, R21, R27): tokens y costo real (interno, en
 * USD) por rango de fechas, en general y por tienda, modelo, herramienta,
 * agente o app y flujo. Solo super admin, solo lectura.
 */
@Component({
  selector: 'app-ai-cost-report-panel',
  standalone: true,
  imports: [
    DecimalPipe,
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    InputComponent,
  ],
  template: `
    <div
      class="rounded-lg border border-border bg-background p-4 space-y-1 mb-4"
    >
      <h3 class="text-sm font-semibold text-text-primary">Costos de IA</h3>
      <p class="text-sm text-text-secondary">
        Tokens y costo real en dólares de cada llamada de IA. El costo es el
        que cobra el proveedor; si no lo informa, sale del precio por modelo de
        la configuración. Es interno: las tiendas nunca lo ven. Por defecto, los
        últimos 30 días.
      </p>
    </div>

    <app-card>
      <div class="flex flex-col gap-3 md:flex-row md:items-end">
        <div class="md:w-48">
          <app-input
            label="Desde"
            type="date"
            size="sm"
            [control]="range.controls.from"
          />
        </div>
        <div class="md:w-48">
          <app-input
            label="Hasta"
            type="date"
            size="sm"
            [control]="range.controls.to"
          />
        </div>
        <app-button
          variant="primary"
          size="sm"
          [loading]="isLoading()"
          (clicked)="load()"
        >
          Consultar
        </app-button>
      </div>

      @if (report(); as r) {
        <div class="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4">
          <div class="rounded-lg border border-border p-3">
            <p class="text-xs text-text-secondary">Costo total</p>
            <p class="text-lg font-semibold text-text-primary" data-testid="total-cost">
              US$ {{ r.totals.cost_usd | number: '1.2-4' }}
            </p>
          </div>
          <div class="rounded-lg border border-border p-3">
            <p class="text-xs text-text-secondary">Tokens</p>
            <p class="text-lg font-semibold text-text-primary" data-testid="total-tokens">
              {{ r.totals.total_tokens | number }}
            </p>
            <p class="text-xs text-text-secondary">
              Entrada {{ r.totals.prompt_tokens | number }} · salida
              {{ r.totals.completion_tokens | number }} · caché
              {{ r.totals.cache_tokens | number }}
            </p>
          </div>
          <div class="rounded-lg border border-border p-3">
            <p class="text-xs text-text-secondary">Llamadas</p>
            <p class="text-lg font-semibold text-text-primary">
              {{ r.totals.calls | number }}
            </p>
          </div>
          <div class="rounded-lg border border-border p-3">
            <p class="text-xs text-text-secondary">Sin precio</p>
            <p
              class="text-lg font-semibold"
              [class.text-red-600]="r.totals.unpriced_calls > 0"
              [class.text-text-primary]="r.totals.unpriced_calls === 0"
            >
              {{ r.totals.unpriced_calls | number }}
            </p>
            <p class="text-xs text-text-secondary">
              Llamadas sin costo del proveedor ni precio configurado.
            </p>
          </div>
        </div>

        <div class="mt-4 flex flex-wrap gap-2" role="tablist">
          @for (b of breakdowns; track b.key) {
            <app-button
              size="sm"
              [variant]="breakdown() === b.key ? 'primary' : 'outline'"
              (clicked)="breakdown.set(b.key)"
            >
              {{ b.label }}
            </app-button>
          }
        </div>
        <p class="mt-2 text-xs text-text-secondary">{{ current().hint }}</p>

        @if (rows().length === 0) {
          <div class="mt-4">
            <app-empty-state
              icon="activity"
              title="Sin consumo en el rango"
              description="No hay llamadas de IA para este desglose entre esas fechas."
              [showActionButton]="false"
            ></app-empty-state>
          </div>
        } @else {
          <div class="mt-3 overflow-x-auto">
            <table class="w-full text-sm" data-testid="cost-table">
              <thead>
                <tr class="border-b border-border text-left text-text-secondary">
                  <th class="py-2 pr-4 font-medium">{{ current().column }}</th>
                  <th class="py-2 pr-4 text-right font-medium">Llamadas</th>
                  <th class="py-2 pr-4 text-right font-medium">Tokens</th>
                  <th class="py-2 pr-4 text-right font-medium">Costo (US$)</th>
                  <th class="py-2 text-right font-medium">% del costo</th>
                </tr>
              </thead>
              <tbody>
                @for (row of rows(); track $index) {
                  <tr class="border-b border-border last:border-0">
                    <td class="py-2 pr-4 text-text-primary">
                      {{ row.label }}
                      @if (row.detail && row.detail !== row.label) {
                        <span class="block text-xs text-text-secondary">
                          {{ row.detail }}
                        </span>
                      }
                    </td>
                    <td class="py-2 pr-4 text-right">{{ row.calls | number }}</td>
                    <td class="py-2 pr-4 text-right">
                      {{ row.total_tokens | number }}
                    </td>
                    <td class="py-2 pr-4 text-right">
                      {{ row.cost_usd | number: '1.2-4' }}
                      @if (row.unpriced_calls > 0) {
                        <span class="block text-xs text-red-600">
                          {{ row.unpriced_calls | number }} sin precio
                        </span>
                      }
                    </td>
                    <td class="py-2 text-right text-text-secondary">
                      {{ share(row) | number: '1.0-1' }} %
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      } @else if (isLoading()) {
        <p class="mt-4 text-sm text-text-secondary">Cargando…</p>
      }
    </app-card>
  `,
})
export class AICostReportPanelComponent implements OnInit {
  private readonly aiEngineService = inject(AIEngineService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly breakdowns = COST_BREAKDOWNS;
  readonly report = signal<AICostReport | null>(null);
  readonly isLoading = signal(false);
  readonly breakdown = signal<AICostBreakdown>('store');

  readonly current = computed(
    () => COST_BREAKDOWNS.find((b) => b.key === this.breakdown())!,
  );
  readonly rows = computed<AICostRow[]>(() => {
    const report = this.report();
    if (!report) return [];
    return (report[ROWS_OF[this.breakdown()]] as AICostRow[]) ?? [];
  });

  readonly range = new FormGroup({
    from: new FormControl(
      toLocalDateString(
        new Date(Date.now() - DEFAULT_DAYS * 24 * 60 * 60 * 1000),
      ),
      { nonNullable: true },
    ),
    to: new FormControl(toLocalDateString(), { nonNullable: true }),
  });

  ngOnInit(): void {
    this.load();
  }

  /** Porcentaje del costo total del rango (0 cuando el total es 0). */
  share(row: AICostRow): number {
    const total = this.report()?.totals.cost_usd ?? 0;
    return total > 0 ? (row.cost_usd / total) * 100 : 0;
  }

  load(): void {
    const { from, to } = this.range.getRawValue();
    this.isLoading.set(true);
    this.aiEngineService
      .getCostReport(buildAppHealthQuery(from, to))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (report) => this.report.set(report),
        error: () => {
          this.report.set(null);
          this.toastService.error('No se pudo cargar el reporte de costos');
        },
      })
      .add(() => this.isLoading.set(false));
  }
}
