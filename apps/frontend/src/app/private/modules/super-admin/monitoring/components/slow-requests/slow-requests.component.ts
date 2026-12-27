import { Component, computed, input } from '@angular/core';

import { DbPoolStatus, SlowRequest } from '../../interfaces';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import {
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  TableColumn,
} from '../../../../../../shared/components';
import { panelHour } from '../../../../../../shared/utils/panel-reading.util';

/**
 * En qué se le fue más tiempo. Las medidas se pueden solapar (la base puede
 * trabajar mientras el servidor está ocupado), así que se nombra la mayor y
 * solo si explica al menos la mitad de la espera.
 */
export function slowRequestCause(r: SlowRequest): string {
  const [cause, ms] = (
    [
      ['Espera por conexión', r.waitMs],
      ['Servidor ocupado', r.loopMs],
      ['Base de datos', r.dbMs],
    ] as [string, number][]
  ).reduce((top, next) => (next[1] > top[1] ? next : top));
  return ms * 2 >= r.totalMs ? cause : 'Otra';
}

const ms = (value: number): string => `${value} ms`;

@Component({
  selector: 'app-slow-requests',
  standalone: true,
  imports: [CardComponent, ResponsiveDataViewComponent],
  template: `
    <app-card [padding]="false" overflow="hidden">
      <div
        class="px-4 py-3 flex flex-wrap items-center justify-between gap-2"
        style="border-bottom: 1px solid var(--color-border);"
      >
        <h4
          class="text-sm font-semibold"
          style="color: var(--color-text-primary);"
        >
          Últimas respuestas lentas
        </h4>
        @if (connections()) {
          <span class="text-xs" style="color: var(--color-text-muted);">
            {{ connections() }}
          </span>
        }
      </div>
      <app-responsive-data-view
        [data]="rows()"
        [columns]="columns"
        [cardConfig]="cardConfig"
        [loading]="loading()"
        emptyIcon="timer"
        emptyMessage="Sin respuestas lentas desde el último arranque"
      />
    </app-card>
  `,
})
export class SlowRequestsComponent {
  readonly requests = input<SlowRequest[]>([]);
  readonly pools = input<DbPoolStatus[]>([]);
  readonly loading = input(false);

  readonly rows = computed(() =>
    this.requests()
      .slice(0, 20)
      .map((r) => ({
        ...r,
        endpoint: `${r.method} ${r.path}${r.aborted ? ' (abandonada)' : ''}`,
        time: new Date(r.timestamp).toLocaleTimeString('es-CO', panelHour()),
        cause: slowRequestCause(r),
        slowest: r.slowestQuery ? `${r.slowestQueryMs} ms · ${r.slowestQuery}` : '—',
      })),
  );

  readonly connections = computed(() => {
    const pools = this.pools();
    if (!pools.length) return '';
    const sum = (key: 'total' | 'idle' | 'waiting') =>
      pools.reduce((total, pool) => total + pool[key], 0);
    return `Conexiones a la base: ${sum('total')} abiertas, ${sum('total') - sum('idle')} en uso, ${sum('waiting')} en espera`;
  });

  readonly columns: TableColumn[] = [
    { key: 'time', label: 'Hora', priority: 1 },
    { key: 'endpoint', label: 'Acción', priority: 1, grow: true },
    { key: 'totalMs', label: 'Total', align: 'right', priority: 1, transform: ms },
    { key: 'cause', label: 'Causa principal', priority: 1 },
    { key: 'waitMs', label: 'Espera por conexión', align: 'right', priority: 2, transform: ms },
    { key: 'dbMs', label: 'Base de datos', align: 'right', priority: 2, transform: ms },
    { key: 'loopMs', label: 'Servidor ocupado', align: 'right', priority: 2, transform: ms },
    { key: 'gcMs', label: 'Memoria', align: 'right', priority: 3, transform: ms },
    { key: 'queries', label: 'Consultas', align: 'right', priority: 3 },
    { key: 'newConnections', label: 'Conexiones nuevas', align: 'right', priority: 3 },
    { key: 'slowest', label: 'Consulta más lenta', priority: 2, grow: true },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'endpoint',
    subtitleKey: 'time',
    badgeKey: 'cause',
    detailKeys: [
      { key: 'waitMs', label: 'Espera por conexión', transform: ms },
      { key: 'dbMs', label: 'Base de datos', transform: ms },
      { key: 'loopMs', label: 'Servidor ocupado', transform: ms },
      { key: 'queries', label: 'Consultas' },
      { key: 'slowest', label: 'Consulta más lenta' },
    ],
    footerKey: 'totalMs',
    footerLabel: 'Total',
    footerTransform: ms,
  };
}
