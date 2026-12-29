import { HttpErrorResponse } from '@angular/common/http';
import { Component, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom, Observable } from 'rxjs';

import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  IconComponent,
  MultiSelectorComponent,
  SelectorComponent,
  ToastService,
  ToggleComponent,
} from '../../../../../../shared/components/index';
import type { BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import { StoreUserMultiSelectComponent } from '../../../../../../shared/components/store-user-multi-select/store-user-multi-select.component';
import { STORE_TIMEZONE } from '../../../../../../shared/services/store-timezone.token';
import { VendixPrintApiService } from '../../../../../../shared/services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../../../../../shared/services/vendix-print/vendix-print-live.service';
import {
  PrintAgent,
  PrintAgentChanges,
  PrintCoverage,
  PrintPrinter,
  PrintRoute,
  PrintRouteScopes,
  SHEET_PAPER_MM,
  paperKindOf,
} from '../../../../../../shared/services/vendix-print/vendix-print.models';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import { SettingChoiceComponent } from '../../../settings/center/components/setting-choice.component';
import { PrintChoicesComponent } from './print-choices.component';
import { generalPrinter, routesOfAgent } from './print-documents';

const ROLL_WIDTHS = [80, 58];

const CONNECTION_LABELS: Record<PrintPrinter['connection'], string> = {
  windows: 'Instalada en Windows',
  network: 'Impresora de red',
  bluetooth: 'Bluetooth',
  usb: 'Cable USB',
  browser: 'La que tenga elegida el navegador. Vendix no detecta si está apagada o sin papel',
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

type Mode = PrintCoverage['mode'];
type LimitField = 'only_cash_register_ids' | 'only_kds_ids' | 'only_user_ids';

const MODES: { value: Mode; label: string }[] = [
  { value: 'all', label: 'Todo' },
  { value: 'some', label: 'Solo lo que elija' },
  { value: 'none', label: 'Nada' },
];

const sameIds = (a: number[], b: number[]) => a.length === b.length && a.every((id) => b.includes(id));

/** Un equipo de la tienda: qué imprime, desde dónde, si es el respaldo y sus impresoras. */
@Component({
  selector: 'app-print-agent-card',
  standalone: true,
  host: { class: 'block' },
  imports: [
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    FormsModule,
    IconComponent,
    MultiSelectorComponent,
    PrintChoicesComponent,
    SelectorComponent,
    SettingChoiceComponent,
    StoreUserMultiSelectComponent,
    ToggleComponent,
  ],
  template: `
    <app-card overflow="visible">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="break-words text-base font-semibold text-text-primary">{{ agent().name }}</h3>
            <app-badge [variant]="agent().is_online ? 'success' : 'warning'">{{
              agent().is_online ? 'Conectado' : 'Desconectado'
            }}</app-badge>
            @if (agent().is_this) {
              <app-badge variant="info">Este equipo</app-badge>
            }
            @if (agent().is_backup) {
              <app-badge variant="neutral">Respaldo</app-badge>
            }
          </div>
          <p class="text-xs text-text-secondary">
            @if (!agent().is_online) {
              {{ lastSeen() }}.
              {{
                isBrowser()
                  ? 'Abre Vendix en ese equipo para que imprima.'
                  : 'Revisa que el equipo esté encendido y con Vendix Print abierto.'
              }}
            } @else if (isBrowser()) {
              Con Vendix abierto en el navegador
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

      <section class="mt-4 border-t border-border pt-4" [attr.aria-label]="'Qué imprime ' + agent().name">
        <div class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
          <div class="min-w-0">
            <h4 class="text-sm font-semibold text-text-primary">Qué imprime aquí</h4>
            <p class="text-xs text-text-secondary">{{ modeHint() }}</p>
          </div>
          <app-setting-choice
            class="md:w-96"
            ariaLabel="Qué imprime aquí"
            [testId]="'mode-' + agent().id"
            [options]="modes"
            [value]="mode()"
            [disabled]="!canManage() || saving()"
            (changed)="setMode($event)"
          />
        </div>

        @if (mode() === 'all') {
          @if (rolls().length > 1 || sheets().length > 1) {
            <div class="mt-3 grid gap-3 md:grid-cols-2">
              @if (rolls().length > 1) {
                <app-selector
                  size="sm"
                  label="Tickets, cuentas y comandas en"
                  [options]="rolls()"
                  [value]="agent().roll_printer_id ?? rolls()[0].value"
                  [disabled]="!canManage()"
                  (valueChange)="change({ roll_printer_id: +$event! })"
                />
              }
              @if (sheets().length > 1) {
                <app-selector
                  size="sm"
                  label="Hojas carta en"
                  [options]="sheets()"
                  [value]="agent().sheet_printer_id ?? sheets()[0].value"
                  [disabled]="!canManage()"
                  (valueChange)="change({ sheet_printer_id: +$event! })"
                />
              }
            </div>
          }
          @if (usable() > 1 || mine().length) {
            <details class="group mt-3">
              <summary class="flex min-h-11 cursor-pointer list-none items-center gap-1 rounded-lg text-sm font-semibold text-primary-on-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                <app-icon name="chevron-right" [size]="16" class="transition-transform group-open:rotate-90" />
                Elegir impresora por documento
              </summary>
              <app-print-choices
                [agent]="agent()"
                [agents]="agents()"
                [routes]="routes()"
                [scopes]="scopes()"
                [canManage]="canManage()"
                (changed)="changed.emit()"
              />
            </details>
          }
        } @else if (mode() === 'some') {
          <app-print-choices
            class="mt-4"
            [agent]="agent()"
            [agents]="agents()"
            [routes]="routes()"
            [scopes]="scopes()"
            [canManage]="canManage()"
            (changed)="chosen()"
          />
        }
      </section>

      <div class="mt-4 flex min-h-11 items-center justify-between gap-3 border-t border-border pt-4">
        <div class="min-w-0">
          <h4 class="text-sm font-semibold text-text-primary">Equipo de respaldo</h4>
          <p class="text-xs text-text-secondary">
            Imprime lo que el principal no pueda: apagado, sin conexión o sin papel. Uno por tienda.
          </p>
        </div>
        @for (key of [toggleKey()]; track key) {
          <app-toggle
            [checked]="agent().is_backup"
            [disabled]="!canManage() || saving()"
            [ariaLabel]="'Usar ' + agent().name + ' como respaldo'"
            [attr.data-testid]="'backup-' + agent().id"
            (toggled)="change({ is_backup: $event })"
          />
        }
      </div>

      @if (mode() !== 'none') {
        <details class="group mt-4 border-t border-border pt-2">
          <summary class="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
            <app-icon name="chevron-right" [size]="16" class="shrink-0 transition-transform group-open:rotate-90" />
            <span class="min-w-0">
              <span class="block text-sm font-semibold text-text-primary">Desde dónde</span>
              <span class="block text-xs text-text-secondary">{{ fromHint() }}</span>
            </span>
          </summary>
          <div class="grid gap-3 pb-1 pt-2 md:grid-cols-3">
            @if (registerOptions().length) {
              <app-multi-selector
                label="Cajas"
                placeholder="Todas las cajas"
                [options]="registerOptions()"
                [disabled]="!canManage()"
                [ngModel]="agent().only_cash_register_ids"
                (ngModelChange)="limit('only_cash_register_ids', $event)"
              />
            }
            @if (stationOptions().length) {
              <app-multi-selector
                label="Áreas de cocina"
                placeholder="Todas las áreas"
                [options]="stationOptions()"
                [disabled]="!canManage()"
                [ngModel]="agent().only_kds_ids"
                (ngModelChange)="limit('only_kds_ids', $event)"
              />
            }
            <div>
              <span class="mb-1 block text-sm font-medium text-text-primary">Personas</span>
              <app-store-user-multi-select
                lookupMode="staff"
                placeholder="Todas. Busca para limitar"
                [disabled]="!canManage()"
                [ngModel]="agent().only_user_ids"
                (ngModelChange)="limit('only_user_ids', $event)"
              />
            </div>
          </div>
        </details>
      }

      <h4 class="mt-4 border-t border-border pt-4 text-sm font-semibold text-text-primary">Impresoras</h4>
      <ul class="divide-y divide-border">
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
                @if (!isBrowser() || !row.isSheet) {
                <app-selector
                  class="w-28"
                  size="sm"
                  [options]="row.widths"
                  [value]="row.printer.paper_width_mm"
                  [attr.aria-label]="'Papel de ' + row.printer.name"
                  (valueChange)="update(row.printer, { paper_width_mm: +$event! })"
                />
                }
                @if (!row.isSheet && !isBrowser()) {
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
  readonly agents = input.required<PrintAgent[]>();
  readonly routes = input.required<PrintRoute[]>();
  readonly scopes = input.required<PrintRouteScopes>();
  readonly canManage = input(false);
  /** Algo se guardó (o falló): hay que volver a leer los equipos. */
  readonly changed = output<void>();

  protected readonly modes = MODES;
  protected readonly resolutions = RESOLUTIONS;
  protected readonly saving = signal(false);
  /** Tocó «Solo lo que elija» y todavía no ha elegido nada. */
  private readonly picking = signal(false);
  protected readonly testing = signal<number | null>(null);
  /** Sube al fallar un guardado: interruptor y papel vuelven a lo que está guardado. */
  private readonly attempt = signal(0);

  protected readonly toggleKey = computed(() => `${this.agent().is_backup}-${this.attempt()}`);
  protected readonly isBrowser = computed(() => this.agent().kind === 'browser');

  protected readonly mine = computed(() => routesOfAgent(this.agent(), this.routes()));
  protected readonly mode = computed<Mode>(() => {
    if (this.agent().prints_all) return 'all';
    return this.mine().length || this.picking() ? 'some' : 'none';
  });
  protected readonly rolls = computed(() => this.options('roll'));
  protected readonly sheets = computed(() => this.options('sheet'));
  protected readonly usable = computed(() => this.rolls().length + this.sheets().length);

  protected readonly modeHint = computed(() => {
    if (this.mode() === 'some') return 'Enciende lo que debe salir en este equipo.';
    if (this.mode() === 'none') {
      return this.agent().is_backup
        ? 'Solo imprime cuando el principal no puede.'
        : 'Solo administra: no sale nada por este equipo.';
    }
    if (!this.usable()) return 'Todavía no tiene impresoras: nada puede salir aquí.';
    const missing = !this.sheets().length
      ? ' Las hojas carta no: no tiene impresora de hojas.'
      : !this.rolls().length
        ? ' Tickets y comandas no: no tiene impresora de rollo.'
        : '';
    return `Lo que se imprima en la tienda, desde cualquier dispositivo.${missing}`;
  });

  protected readonly registerOptions = computed(() => this.scopeOptions('cash_registers'));
  protected readonly stationOptions = computed(() => this.scopeOptions('stations'));
  protected readonly fromHint = computed(() => {
    const { only_cash_register_ids, only_kds_ids, only_user_ids } = this.agent();
    const count = (ids: number[], one: string, many: string) =>
      ids.length ? `${ids.length} ${ids.length === 1 ? one : many}` : '';
    const limits = [
      count(only_cash_register_ids, 'caja', 'cajas'),
      count(only_kds_ids, 'área', 'áreas'),
      count(only_user_ids, 'persona', 'personas'),
    ].filter(Boolean);
    return limits.length
      ? `Solo de ${new Intl.ListFormat('es').format(limits)}`
      : 'De todas las cajas, áreas y personas';
  });

  private options(paper: 'roll' | 'sheet') {
    return this.agent()
      .printers.filter((p) => p.is_active && paperKindOf(p.paper_width_mm) === paper)
      .map((p) => ({ value: p.id, label: p.name }));
  }

  private scopeOptions(kind: 'cash_registers' | 'stations') {
    return this.scopes()[kind].map(({ id, name }) => ({ value: id, label: name }));
  }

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
          !this.isBrowser() && printer.printer_key !== printer.name && printer.printer_key,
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

  /** Apagar lo último no cierra la lista: puede estar cambiándolo por otra cosa. */
  protected chosen(): void {
    this.picking.set(true);
    this.changed.emit();
  }

  /** «Qué imprime aquí». Si otro equipo ya imprime lo mismo, pregunta quién manda. */
  protected async setMode(mode: Mode): Promise<void> {
    if (this.saving()) return;
    const { id, name, prints_all } = this.agent();
    if (mode === 'none' && this.mine().length) {
      const ok = await this.dialog.confirm({
        title: 'No imprimir nada aquí',
        message: `«${name}» deja de imprimir lo que tiene elegido. Pasa al equipo que imprime todo, al respaldo o al navegador.`,
        confirmText: 'No imprimir nada',
        cancelText: 'Volver',
      });
      if (!ok) return;
    }
    this.picking.set(mode === 'some');
    // Todavía no hay nada que guardar: se guarda con lo primero que elija.
    if (mode === 'some' && !prints_all) return;
    await this.saveCoverage(id, { mode });
  }

  private async saveCoverage(id: number, coverage: PrintCoverage): Promise<void> {
    this.saving.set(true);
    try {
      await firstValueFrom(this.api.setCoverage(id, coverage));
    } catch (error) {
      this.saving.set(false);
      const answered = await this.whoRules(error, coverage);
      if (answered) return this.saveCoverage(id, answered);
      if (answered === undefined) this.toast.error(extractApiErrorMessage(error));
      return this.changed.emit();
    }
    this.saving.set(false);
    void this.live.refresh();
    this.changed.emit();
  }

  /** `undefined`: el error era otro. `null`: cerró la pregunta, nada cambia. */
  private async whoRules(
    error: unknown,
    coverage: PrintCoverage,
  ): Promise<PrintCoverage | null | undefined> {
    const body = error instanceof HttpErrorResponse ? error.error : null;
    if (body?.error_code !== 'VENDIX_PRINT_CONFLICT_001') return undefined;
    const others = this.agents().filter((a) => a.id !== this.agent().id);
    const names = (list: PrintAgent[]) =>
      new Intl.ListFormat('es').format(list.map((a) => `«${a.name}»`)) || 'Otro equipo';
    const answers = { ...coverage };
    // Lo que este equipo no puede imprimir no se le quita a nadie.
    const paperOf = (route: PrintRoute) => this.scopes().papers?.[route.format_type] ?? 'roll';
    const lacks = (paper: 'roll' | 'sheet') =>
      !(paper === 'roll' ? this.rolls() : this.sheets()).length;
    const stays = (has: (paper: 'roll' | 'sheet') => boolean) =>
      [
        lacks('sheet') && has('sheet') && ' Las hojas carta siguen allá: este equipo no tiene impresora de hojas.',
        lacks('roll') && has('roll') && ' Tickets y comandas siguen allá: este equipo no tiene impresora de rollo.',
      ]
        .filter(Boolean)
        .join('');
    if (body.details?.other_all) {
      const all = others.filter((a) => a.prints_all);
      const answer = await this.dialog.confirmChoice({
        title: 'Dos equipos imprimen todo',
        message: `${names(all)} ya imprime todo. ¿Quién manda?${stays((paper) => all.some((a) => generalPrinter(a, paper)))}`,
        confirmText: 'Solo este',
        cancelText: 'Los dos',
      });
      if (answer === 'dismiss') return null;
      answers.other_all = answer === 'confirm' ? 'replace' : 'copy';
    }
    if (body.details?.other_rules) {
      const theirs = (a: PrintAgent) => routesOfAgent(a, this.routes()).map(paperOf);
      const busy = others.filter((a) => theirs(a).some((paper) => !lacks(paper)));
      const answer = await this.dialog.confirmChoice({
        title: 'Otros ya tienen algo elegido',
        message: `${names(busy)} ya tiene documentos elegidos. ¿Siguen saliendo allá o pasan a este equipo?${stays((paper) => others.some((a) => theirs(a).includes(paper)))}`,
        confirmText: 'Pasan aquí',
        cancelText: 'Siguen allá',
      });
      if (answer === 'dismiss') return null;
      answers.other_rules = answer === 'confirm' ? 'replace' : 'keep';
    }
    return answers;
  }

  protected change(changes: PrintAgentChanges): Promise<void> {
    return this.save(this.api.updateAgent(this.agent().id, changes));
  }

  protected async limit(field: LimitField, value: (string | number)[]): Promise<void> {
    const ids = value.map(Number);
    if (!sameIds(ids, this.agent()[field])) await this.change({ [field]: ids });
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
    if (name) await this.save(this.api.updateAgent(this.agent().id, { name }));
  }

  protected async revoke(): Promise<void> {
    const ok = await this.dialog.confirm({
      title: 'Desvincular equipo',
      message: `«${this.agent().name}» deja de imprimir. Lo que salía aquí pasa al equipo que imprime todo, al respaldo o al navegador, y lo que estaba en cola queda por resolver.`,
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
