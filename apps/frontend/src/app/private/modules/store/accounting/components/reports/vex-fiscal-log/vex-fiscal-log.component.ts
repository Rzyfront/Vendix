import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  inject,
  signal,
} from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';

import { environment } from '../../../../../../../../environments/environment';
import {
  ButtonComponent,
  CardComponent,
  IconComponent,
  SelectorComponent,
  ResponsiveDataViewComponent,
} from '../../../../../../../shared/components/index';
import type {
  ItemListCardConfig,
  TableColumn,
} from '../../../../../../../shared/components/index';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { ReportExportService } from '../../../../reports/services/report-export.service';

/** One readable row of `GET /store/vex-fiscal-log` (names only, never ids). */
export interface VexFiscalLogItem {
  occurred_at: string | null;
  user_name: string;
  module_label: string;
  action_label: string;
  subject: string;
  responsibility_label: string;
  kind_label: string;
  before: string;
  after: string;
  fiscal_entity: string;
  fiscal_scope_label: string;
}

interface Option {
  value: string | number;
  label: string;
}

interface VexFiscalLogPage {
  items: VexFiscalLogItem[];
  total: number;
  page: number;
  limit: number;
  options: { modules: Option[]; users: Option[] };
}

export const VEX_FISCAL_LOG_COPY = {
  title: 'Registro de Vex',
  description:
    'Cambios fiscales y contables que se aplicaron con Vex en esta tienda: quién, cuándo, qué y cómo quedó.',
  module: 'Módulo',
  user: 'Usuario',
  from: 'Desde',
  to: 'Hasta',
  all_modules: 'Todos los módulos',
  all_users: 'Todas las personas',
  query: 'Consultar',
  download: 'Descargar Excel',
  empty: 'Vex no ha aplicado cambios fiscales o contables con estos filtros.',
  load_failed: 'No se pudo cargar el registro de Vex.',
  download_failed: 'No se pudo descargar el Excel.',
  total: (n: number) => (n === 1 ? '1 acción' : `${n} acciones`),
} as const;

/**
 * FV0 · TV0.7 (R4 · RV0.6; P1 = A) — «Registro de Vex» outside the chat, in
 * the accounting reports. The owner and whoever holds the accounting reports
 * permission (the accountant) see and download it without using Vex.
 */
@Component({
  selector: 'app-vex-fiscal-log',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    ButtonComponent,
    CardComponent,
    IconComponent,
    SelectorComponent,
    ResponsiveDataViewComponent,
  ],
  template: `
    <div class="w-full">
      <app-card [responsive]="true" [padding]="false" customClasses="md:min-h-[400px]">
        <div class="px-2 py-1.5 md:px-4 md:py-4 md:border-b md:border-border flex flex-col gap-3">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <h2 class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary">
                {{ copy.title }}
              </h2>
              <p class="text-xs text-text-secondary m-0">{{ copy.description }}</p>
            </div>
            <app-button
              variant="outline"
              size="sm"
              [loading]="downloading()"
              [disabled]="downloading()"
              (clicked)="download()"
            >
              <app-icon name="download" [size]="14" slot="icon"></app-icon>
              {{ copy.download }}
            </app-button>
          </div>

          <div class="flex flex-col md:flex-row gap-2 md:items-end">
            <div class="flex-1">
              <label class="text-xs text-text-secondary block mb-1">{{ copy.module }}</label>
              <app-selector
                [options]="moduleOptions()"
                [ngModel]="module()"
                [placeholder]="copy.all_modules"
                (valueChange)="module.set($event ? String($event) : null)"
              ></app-selector>
            </div>
            <div class="flex-1">
              <label class="text-xs text-text-secondary block mb-1">{{ copy.user }}</label>
              <app-selector
                [options]="userOptions()"
                [ngModel]="userId()"
                [placeholder]="copy.all_users"
                (valueChange)="userId.set($event ? Number($event) : null)"
              ></app-selector>
            </div>
            <div class="flex-1">
              <label class="text-xs text-text-secondary block mb-1">{{ copy.from }}</label>
              <input
                type="date"
                class="w-full px-3 py-2 text-sm border border-border rounded-lg"
                [value]="dateFrom() ?? ''"
                (input)="dateFrom.set($any($event.target).value || null)"
              />
            </div>
            <div class="flex-1">
              <label class="text-xs text-text-secondary block mb-1">{{ copy.to }}</label>
              <input
                type="date"
                class="w-full px-3 py-2 text-sm border border-border rounded-lg"
                [value]="dateTo() ?? ''"
                (input)="dateTo.set($any($event.target).value || null)"
              />
            </div>
            <app-button variant="primary" size="sm" (clicked)="load()">
              {{ copy.query }}
            </app-button>
          </div>
        </div>

        <div class="p-2 md:p-4">
          @if (error()) {
            <p class="text-sm text-error m-0" role="alert">{{ copy.load_failed }}</p>
          } @else {
            <p class="text-xs text-text-secondary mb-2">{{ copy.total(total()) }}</p>
            <app-responsive-data-view
              [data]="items()"
              [columns]="columns"
              [cardConfig]="cardConfig"
              [loading]="loading()"
              [emptyMessage]="copy.empty"
            ></app-responsive-data-view>
          }
        </div>
      </app-card>
    </div>
  `,
})
export class VexFiscalLogComponent {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);
  private readonly exporter = inject(ReportExportService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly base = `${environment.apiUrl}/store/vex-fiscal-log`;

  protected readonly copy = VEX_FISCAL_LOG_COPY;
  protected readonly String = String;
  protected readonly Number = Number;

  readonly module = signal<string | null>(null);
  readonly userId = signal<number | null>(null);
  readonly dateFrom = signal<string | null>(null);
  readonly dateTo = signal<string | null>(null);

  readonly items = signal<VexFiscalLogItem[]>([]);
  readonly total = signal(0);
  readonly loading = signal(false);
  readonly error = signal(false);
  readonly downloading = signal(false);
  readonly moduleOptions = signal<Option[]>([]);
  readonly userOptions = signal<Option[]>([]);

  readonly columns: TableColumn[] = [
    {
      key: 'occurred_at',
      label: 'Fecha y hora',
      transform: (v: string | null) =>
        v
          ? new Intl.DateTimeFormat('es-CO', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(v))
          : '—',
    },
    { key: 'user_name', label: 'Usuario' },
    { key: 'module_label', label: 'Módulo' },
    { key: 'action_label', label: 'Acción' },
    { key: 'subject', label: 'Sobre qué' },
    { key: 'before', label: 'Antes' },
    { key: 'after', label: 'Después' },
    { key: 'responsibility_label', label: 'Responsabilidad' },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'action_label',
    subtitleKey: 'subject',
    detailKeys: [
      { key: 'user_name', label: 'Usuario', icon: 'user' },
      { key: 'module_label', label: 'Módulo', icon: 'layers' },
      { key: 'before', label: 'Antes', icon: 'history' },
      { key: 'after', label: 'Después', icon: 'check-circle' },
    ],
  };

  constructor() {
    this.load();
  }

  private params(): HttpParams {
    let params = new HttpParams();
    const module = this.module();
    const userId = this.userId();
    const from = this.dateFrom();
    const to = this.dateTo();
    if (module) params = params.set('module', module);
    if (userId) params = params.set('user_id', String(userId));
    if (from) params = params.set('date_from', from);
    if (to) params = params.set('date_to', to);
    return params;
  }

  load(): void {
    this.loading.set(true);
    this.error.set(false);
    this.http
      .get<{ data: VexFiscalLogPage }>(this.base, {
        params: this.params().set('limit', '100'),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const page = res.data;
          this.items.set(page.items ?? []);
          this.total.set(page.total ?? 0);
          this.moduleOptions.set(page.options?.modules ?? []);
          this.userOptions.set(page.options?.users ?? []);
          this.loading.set(false);
        },
        error: () => {
          this.error.set(true);
          this.loading.set(false);
        },
      });
  }

  download(): void {
    this.downloading.set(true);
    this.http
      .get(`${this.base}/export`, {
        params: this.params(),
        responseType: 'blob',
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          this.exporter.downloadBlob(blob, 'registro-vex');
          this.downloading.set(false);
        },
        error: () => {
          this.toast.error(this.copy.download_failed);
          this.downloading.set(false);
        },
      });
  }
}
