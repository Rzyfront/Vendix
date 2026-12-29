import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject, input, output, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  DialogService,
  IconComponent,
  SelectorComponent,
  ToastService,
  ToggleComponent,
} from '../../../../../../shared/components/index';
import { VendixPrintApiService } from '../../../../../../shared/services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../../../../../shared/services/vendix-print/vendix-print-live.service';
import {
  PrintAgent,
  PrintRoute,
  PrintRouteScopes,
  RouteFormat,
  paperKindOf,
} from '../../../../../../shared/services/vendix-print/vendix-print.models';
import {
  PRINT_DOCUMENTS,
  PrintDocumentKind,
  ScopeField,
  generalPrinter,
  printersOfRoute,
} from './print-documents';

/** Un documento, para todos o solo en un área o caja, en este equipo. */
interface ChoiceLine {
  key: string;
  label: string;
  hint: string | null;
  formats: readonly RouteFormat[];
  field?: ScopeField;
  scopeId: number | null;
  /** Las reglas de ese destino, sean de quien sean. */
  routes: PrintRoute[];
  on: boolean;
  printerId: number | null;
  printers: { value: number; label: string }[];
  copies: number;
  /** Qué más hay que saber: quién lo imprime hoy, o por qué no se puede. */
  note: string | null;
  blocked: boolean;
}

interface ChoiceRow {
  key: string;
  line: ChoiceLine;
  scopeLabel: string;
  own: ChoiceLine[];
  open: boolean;
}

const COPIES = [
  { value: 0, label: 'Copias de la plantilla' },
  { value: 1, label: '1 copia' },
  ...[2, 3, 4, 5].map((n) => ({ value: n, label: `${n} copias` })),
];

/** «Solo lo que elija»: cada documento con su impresora y sus copias. Se guarda solo. */
@Component({
  selector: 'app-print-choices',
  standalone: true,
  host: { class: 'block' },
  imports: [IconComponent, NgTemplateOutlet, SelectorComponent, ToggleComponent],
  template: `
    @for (group of groups(); track group.title) {
      <section class="mt-4 first:mt-0" [attr.aria-label]="group.title">
        <h4 class="flex items-center gap-1.5 text-xs font-semibold text-text-secondary">
          <app-icon [name]="group.icon" [size]="14" /> {{ group.title }}
        </h4>
        <ul class="mt-1 divide-y divide-border rounded-xl border border-border">
          @for (row of group.rows; track row.key) {
            <li class="px-3 py-2">
              <ng-container [ngTemplateOutlet]="choice" [ngTemplateOutletContext]="{ $implicit: row.line }" />
              @if (row.own.length) {
                <button
                  type="button"
                  class="inline-flex min-h-9 items-center gap-1 rounded-lg text-xs font-semibold text-primary-on-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  [attr.aria-expanded]="row.open"
                  [attr.data-testid]="'scopes-' + row.line.formats[0]"
                  (click)="toggleOpen(row)"
                >
                  <app-icon [name]="row.open ? 'chevron-up' : 'chevron-down'" [size]="14" />
                  {{ row.scopeLabel }}
                </button>
                @if (row.open) {
                  <ul class="mb-1 space-y-1 border-l-2 border-border pl-3">
                    @for (line of row.own; track line.key) {
                      <li>
                        <ng-container [ngTemplateOutlet]="choice" [ngTemplateOutletContext]="{ $implicit: line }" />
                      </li>
                    }
                  </ul>
                }
              }
            </li>
          }
        </ul>
      </section>
    }

    <ng-template #choice let-line>
      <div
        class="flex flex-col gap-2 py-1 md:flex-row md:items-center"
        [attr.data-testid]="'choice-' + line.key"
      >
        <div class="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-3 md:min-h-9">
          <div class="min-w-0">
            <p class="break-words text-sm font-medium text-text-primary">{{ line.label }}</p>
            @if (line.note ?? line.hint; as text) {
              <p class="text-xs text-text-secondary">{{ text }}</p>
            }
          </div>
          @for (key of [line.key]; track key) {
            <app-toggle
              [checked]="line.on"
              [disabled]="!canManage() || saving() || (line.blocked && !line.on)"
              [ariaLabel]="line.label + ' en ' + agent().name"
              (toggled)="$event ? choose(line) : release(line)"
            />
          }
        </div>
        @if (line.on) {
          <div class="flex flex-wrap gap-2 md:w-80 md:flex-nowrap md:justify-end">
            @if (line.printers.length > 1) {
              <app-selector
                class="min-w-0 flex-1"
                size="sm"
                [options]="line.printers"
                [value]="line.printerId"
                [disabled]="!canManage() || saving()"
                [ariaLabel]="'Impresora de ' + line.label"
                (valueChange)="move(line, +$event!)"
              />
            }
            <app-selector
              class="min-w-0 flex-1"
              size="sm"
              [options]="copies"
              [value]="line.copies"
              [disabled]="!canManage() || saving()"
              [ariaLabel]="'Copias de ' + line.label"
              (valueChange)="setCopies(line, +$event!)"
            />
          </div>
        }
      </div>
    </ng-template>
  `,
})
export class PrintChoicesComponent {
  private readonly api = inject(VendixPrintApiService);
  private readonly live = inject(VendixPrintLiveService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);

  readonly agent = input.required<PrintAgent>();
  readonly agents = input.required<PrintAgent[]>();
  readonly routes = input.required<PrintRoute[]>();
  readonly scopes = input.required<PrintRouteScopes>();
  readonly canManage = input(false);
  readonly changed = output<void>();

  protected readonly copies = COPIES;
  protected readonly saving = signal(false);
  /** Sube al fallar un guardado: los controles vuelven a lo que está guardado. */
  private readonly attempt = signal(0);
  /** Documentos que la persona abrió o cerró por área o caja. */
  private readonly opened = signal<Record<string, boolean>>({});

  private readonly mine = computed(() => new Set(this.agent().printers.map((p) => p.id)));

  protected readonly groups = computed(() =>
    PRINT_DOCUMENTS.map((group) => ({
      title: group.title,
      icon: group.icon,
      rows: group.documents
        // Sin áreas de cocina no hay comandas que asignar.
        .filter((doc) => doc.scope !== 'kds_id' || this.scopes().stations.length > 0)
        .map((doc) => this.row(doc)),
    })),
  );

  private row(doc: PrintDocumentKind): ChoiceRow {
    const field = doc.scope;
    const routes = this.routes().filter((r) => doc.formats.includes(r.format_type));
    const known = field === 'kds_id' ? this.scopes().stations : this.scopes().cash_registers;
    // Con una sola área o caja, la general ya lo dice todo.
    const scopes = field
      ? known.filter((s) => known.length > 1 || routes.some((r) => r[field] === s.id))
      : [];
    // Un área o caja apagada con regla sigue aplicando: se muestra para poder quitarla.
    const inactive = new Map(
      routes
        .filter((r) => field && r[field] !== null && !known.some((s) => s.id === r[field]))
        .map((r) => [r[field!]!, `${r.kds_name ?? r.cash_register_name} (inactiva)`]),
    );
    const own = [
      ...scopes.map((s) =>
        this.line(doc, routes, s.id, s.is_active === false ? `${s.name} (inactiva)` : s.name),
      ),
      ...[...inactive].map(([id, name]) => this.line(doc, routes, id, name)),
    ];
    const key = doc.formats[0];
    return {
      key,
      line: this.line(doc, routes, null, doc.label),
      scopeLabel: field === 'kds_id' ? 'Elegir por área' : 'Elegir por caja',
      own,
      open: this.opened()[key] ?? own.some((line) => line.on),
    };
  }

  private line(
    doc: PrintDocumentKind,
    all: PrintRoute[],
    scopeId: number | null,
    label: string,
  ): ChoiceLine {
    const field = doc.scope;
    const routes = all.filter((r) => (field ? r[field] : null) === scopeId);
    const mine = routes.filter((r) => printersOfRoute(r).some((id) => this.mine().has(id)));
    const on = mine.length > 0;
    const printerId = on ? printersOfRoute(mine[0]).find((id) => this.mine().has(id))! : null;
    const paper = this.scopes().papers?.[doc.formats[0]] ?? 'roll';
    const usable = this.agent().printers.filter(
      (p) => p.is_active && paperKindOf(p.paper_width_mm) === paper,
    );
    const chosen = this.agent().printers.find((p) => p.id === printerId);
    const printers = chosen && !usable.includes(chosen) ? [...usable, chosen] : usable;
    const others = this.otherNames(routes);
    const all_ = this.otherInAll(paper, doc.scope, scopeId, all);

    let note: string | null = null;
    if (chosen && !usable.includes(chosen)) {
      note = chosen.is_active
        ? `Su plantilla es de ${paper === 'sheet' ? 'hoja' : 'rollo'} y esta impresora no: sale desde el navegador.`
        : 'Su impresora está apagada en Vendix.';
    } else if (on && mine.length < doc.formats.length) {
      note = 'Quedó a medias: apágalo y vuelve a encenderlo.';
    } else if (on) {
      note = others ? `También sale en ${others}.` : null;
    } else if (usable.length === 0) {
      note = `Este equipo no tiene impresora de ${paper === 'sheet' ? 'hojas' : 'rollo'}.`;
    } else if (others) {
      note = `Hoy sale en ${others}.`;
    } else if (
      scopeId !== null &&
      all.some((r) => r[field!] === null && printersOfRoute(r).some((id) => this.mine().has(id)))
    ) {
      note = `Ya sale aquí, con todas las ${field === 'kds_id' ? 'áreas' : 'cajas'}.`;
    } else if (all_ && !this.agent().prints_all) {
      note = `Hoy sale en «${all_.name}», que imprime todo.`;
    }
    return {
      key: `${doc.formats[0]}-${scopeId ?? 'all'}-${this.attempt()}`,
      label,
      hint: scopeId === null ? (doc.hint ?? null) : null,
      formats: doc.formats,
      field,
      scopeId,
      routes,
      on,
      printerId,
      printers: printers.map((p) => ({ value: p.id, label: p.name })),
      copies: mine[0]?.copies ?? 0,
      note,
      blocked: usable.length === 0,
    };
  }

  /** «Cocina» y «Bodega»: los otros equipos que ya tienen esa regla. */
  private otherNames(routes: PrintRoute[]): string {
    const ids = new Set(routes.flatMap(printersOfRoute));
    const names = this.agents()
      .filter((a) => a.id !== this.agent().id && a.printers.some((p) => p.is_active && ids.has(p.id)))
      .map((a) => `«${a.name}»`);
    return new Intl.ListFormat('es').format(names);
  }

  /** Otro equipo en «Todo» que hoy saca ese documento, o el de esa área o caja. */
  private otherInAll(
    paper: 'roll' | 'sheet',
    field: ScopeField | undefined,
    scopeId: number | null,
    routes: PrintRoute[],
  ): PrintAgent | undefined {
    // Un área o caja sigue primero a la regla de todas.
    if (field && scopeId !== null && routes.some((r) => r[field] === null)) return undefined;
    const accepts = (a: PrintAgent) => {
      if (!field || scopeId === null) return true;
      const only = field === 'kds_id' ? a.only_kds_ids : a.only_cash_register_ids;
      return only.length === 0 || only.includes(scopeId);
    };
    return this.agents().find(
      (a) => a.id !== this.agent().id && a.prints_all && accepts(a) && generalPrinter(a, paper),
    );
  }

  protected toggleOpen(row: ChoiceRow): void {
    this.opened.update((opened) => ({ ...opened, [row.key]: !row.open }));
  }

  /** Si otro equipo ya lo imprime, no adivina: pregunta cuál manda o si sale en los dos. */
  protected async choose(line: ChoiceLine): Promise<void> {
    const printer_id = line.printers[0]?.value;
    if (!printer_id) return;
    const paper = this.scopes().papers?.[line.formats[0]] ?? 'roll';
    const named = this.otherNames(line.routes);
    const ofDocument = this.routes().filter((r) => line.formats.includes(r.format_type));
    const inAll = named
      ? undefined
      : this.otherInAll(paper, line.field, line.scopeId, ofDocument);
    const other = named || (inAll && `«${inAll.name}»`);
    let copy = false;
    if (other) {
      const answer = await this.dialog.confirmChoice({
        title: 'Otro equipo ya lo imprime',
        message: `${line.label}: hoy sale en ${other}. ¿Dónde debe salir?`,
        confirmText: 'Solo aquí',
        cancelText: 'En los dos',
      });
      if (answer === 'dismiss') return this.revert();
      copy = answer === 'cancel';
    }
    const partner = copy && inAll ? generalPrinter(inAll, paper) : undefined;
    await this.save(async () => {
      for (const format_type of line.formats) {
        const target = { format_type, ...this.scopeOf(line) };
        await firstValueFrom(this.api.saveRoute({ ...target, printer_id, ...(copy && { copy }) }));
        // El que imprime todo deja de recibir lo que tiene regla: su copia va en ella.
        if (partner) {
          await firstValueFrom(
            this.api.saveRoute({ ...target, printer_id: partner.id, copy: true }),
          );
        }
      }
    });
  }

  protected release(line: ChoiceLine): Promise<void> {
    return this.save(async () => {
      for (const route of line.routes) {
        for (const printer_id of printersOfRoute(route).filter((id) => this.mine().has(id))) {
          await firstValueFrom(
            this.api.releaseRoute({
              format_type: route.format_type,
              ...this.scopeOf(line),
              printer_id,
            }),
          );
        }
      }
    });
  }

  protected move(line: ChoiceLine, printerId: number): Promise<void> {
    return this.update(line, printerId, line.copies);
  }

  protected setCopies(line: ChoiceLine, copies: number): Promise<void> {
    return this.update(line, line.printerId!, copies);
  }

  private update(line: ChoiceLine, printer_id: number, copies: number): Promise<void> {
    return this.save(async () => {
      for (const format_type of line.formats) {
        await firstValueFrom(
          this.api.saveRoute({
            format_type,
            ...this.scopeOf(line),
            printer_id,
            ...(line.printerId !== printer_id && { replaces_printer_id: line.printerId! }),
            ...(copies > 0 && { copies }),
          }),
        );
      }
    });
  }

  private scopeOf({ field, scopeId }: ChoiceLine): Partial<Record<ScopeField, number>> {
    return field && scopeId !== null ? { [field]: scopeId } : {};
  }

  private revert(): void {
    this.attempt.update((n) => n + 1);
  }

  private async save(run: () => Promise<void>): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      await run();
      this.toast.success('Guardado');
      // Este equipo empieza a imprimir con lo nuevo de una vez.
      void this.live.refresh();
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
      this.revert();
    } finally {
      this.saving.set(false);
      this.changed.emit();
    }
  }
}
