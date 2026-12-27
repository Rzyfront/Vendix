import { Component, computed, inject, input, output, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  CardComponent,
  IconComponent,
  SelectorComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import { VendixPrintApiService } from '../../../../../../shared/services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../../../../../shared/services/vendix-print/vendix-print-live.service';
import {
  DirectPrintFormat,
  PrintAgent,
  PrintRoute,
  PrintRouteScopes,
  PrintScope,
} from '../../../../../../shared/services/vendix-print/vendix-print.models';

/** «Sin impresora»: ese documento sale como hoy. */
const NONE = 0;
/** El ticket y la factura de una caja quedaron en impresoras distintas. */
const MIXED = -1;

const ROLL_ONLY_HINT = 'En papel de rollo salen directo; en hoja carta, desde el navegador.';

type ScopeField = 'kds_id' | 'cash_register_id';

interface RuleRow {
  key: string;
  label: string;
  scopeId: number | null;
  routes: PrintRoute[];
  printerId: number;
  copies: number;
  options: { value: number; label: string; disabled?: boolean }[];
}

interface RuleGroup {
  title: string;
  icon: string;
  hint: string;
  field: ScopeField;
  /** Los documentos que se asignan juntos. */
  formats: DirectPrintFormat[];
  rows: RuleRow[];
}

const COPIES = [
  { value: 0, label: 'Copias: las de la plantilla' },
  { value: 1, label: '1 copia' },
  ...[2, 3, 4, 5].map((n) => ({ value: n, label: `${n} copias` })),
];

/**
 * «Qué imprime cada una»: comandas por área, tickets y cierres por caja, y despacho. Cada
 * cambio se guarda solo. Lo que no tiene impresora sigue saliendo con el cuadro
 * del navegador.
 */
@Component({
  selector: 'app-print-rules',
  standalone: true,
  imports: [CardComponent, IconComponent, SelectorComponent],
  template: `
    <div class="space-y-4">
      @for (group of groups(); track group.title) {
        <app-card>
          <div class="flex items-start gap-2">
            <app-icon [name]="group.icon" [size]="18" class="mt-0.5 shrink-0 text-primary" />
            <div>
              <h3 class="text-base font-semibold text-text-primary">{{ group.title }}</h3>
              <p class="text-xs text-text-secondary">{{ group.hint }}</p>
            </div>
          </div>
          <ul class="mt-3 divide-y divide-border border-t border-border">
            @for (row of group.rows; track row.key) {
              <li
                class="grid gap-2 py-3 lg:grid-cols-[1fr_22rem_17rem] lg:items-center"
                [attr.data-testid]="'rule-' + row.key"
              >
                <span class="break-words text-sm font-semibold text-text-primary">{{ row.label }}</span>
                <app-selector
                  [options]="row.options"
                  [value]="row.printerId"
                  [disabled]="!canManage() || saving()"
                  [attr.aria-label]="'Impresora de ' + row.label + ', ' + group.title"
                  (valueChange)="save(group, row, +$event!, row.copies)"
                />
                @if (row.printerId > 0) {
                  <app-selector
                    [options]="copies"
                    [value]="row.copies"
                    [disabled]="!canManage() || saving()"
                    [attr.aria-label]="'Copias de ' + row.label + ', ' + group.title"
                    (valueChange)="save(group, row, row.printerId, +$event!)"
                  />
                }
              </li>
            }
          </ul>
        </app-card>
      }
    </div>
  `,
})
export class PrintRulesComponent {
  private readonly api = inject(VendixPrintApiService);
  private readonly live = inject(VendixPrintLiveService);
  private readonly toast = inject(ToastService);

  readonly agents = input.required<PrintAgent[]>();
  readonly routes = input.required<PrintRoute[]>();
  readonly scopes = input.required<PrintRouteScopes>();
  readonly canManage = input(false);
  readonly changed = output<void>();

  protected readonly copies = COPIES;
  protected readonly saving = signal(false);
  /** Sube al fallar un guardado: los selectores vuelven a lo que está guardado. */
  private readonly attempt = signal(0);

  protected readonly groups = computed<RuleGroup[]>(() => {
    const { stations, cash_registers } = this.scopes();
    const groups: RuleGroup[] = [];
    if (stations.length) {
      groups.push(
        this.group(
          {
            title: 'Comandas',
            icon: 'chef-hat',
            hint: 'Cada área recibe solo sus platos. Con una sola impresora asignada, todas salen por esa.',
            field: 'kds_id',
            formats: ['kitchen_ticket'],
          },
          'Todas las áreas',
          stations,
        ),
      );
    }
    groups.push(
      this.group(
        {
          title: 'Tickets y facturas del punto de venta',
          icon: 'receipt',
          hint: 'Salen en la impresora de la caja que cobra. También pre-cuentas, cuentas divididas, reembolsos, plan separé y reservas.',
          field: 'cash_register_id',
          formats: ['pos_sale_ticket', 'pos_electronic_invoice'],
        },
        'Todas las cajas',
        cash_registers,
      ),
      this.group(
        {
          title: 'Cierre de caja',
          icon: 'calculator',
          hint: ROLL_ONLY_HINT,
          field: 'cash_register_id',
          formats: ['cash_session_close'],
        },
        'Todas las cajas',
        cash_registers,
      ),
      this.group(
        {
          title: 'Despacho',
          icon: 'truck',
          hint: `${ROLL_ONLY_HINT} La remisión viene en hoja carta: elige papel de rollo en su plantilla. La guía de ruta sale desde el navegador.`,
          field: 'cash_register_id',
          formats: ['dispatch_ticket', 'dispatch_note'],
        },
        'Remisiones y tiquetes de despacho',
        [],
      ),
    );
    return groups;
  });

  private group(base: Omit<RuleGroup, 'rows'>, allLabel: string, scopes: PrintScope[]): RuleGroup {
    const routes = this.routes().filter((r) => base.formats.includes(r.format_type));
    // Con una sola área o caja, la regla general ya lo dice todo.
    const own = scopes.filter((s) => scopes.length > 1 || routes.some((r) => r[base.field] === s.id));
    // Un área o caja apagada con regla sigue aplicando: se muestra para poder quitarla.
    const known = new Set(scopes.map((s) => s.id));
    const inactive = new Map(
      routes
        .filter((r) => r[base.field] !== null && !known.has(r[base.field]!))
        .map((r) => [r[base.field]!, `${r.kds_name ?? r.cash_register_name} (inactiva)`]),
    );
    // Con todas las comandas en una sola impresora, el área sin asignar también sale ahí.
    const sharedPrinter =
      base.field === 'kds_id' && new Set(routes.map((r) => r.printer_id)).size === 1;
    const general = this.row(
      base,
      routes,
      null,
      allLabel,
      sharedPrinter && routes.every((r) => r[base.field] !== null),
    );
    const inherits = (scopeId: number) =>
      general.printerId !== NONE ||
      (sharedPrinter && routes.some((r) => r[base.field] !== scopeId));
    return {
      ...base,
      rows: [
        general,
        ...own.map((s) => this.row(base, routes, s.id, s.name, inherits(s.id))),
        ...[...inactive].map(([id, name]) => this.row(base, routes, id, name, inherits(id))),
      ],
    };
  }

  private row(
    { field, formats }: Omit<RuleGroup, 'rows'>,
    all: PrintRoute[],
    scopeId: number | null,
    label: string,
    inherits: boolean,
  ): RuleRow {
    const routes = all.filter((r) => r[field] === scopeId);
    const agreed = (value: (route: PrintRoute) => number) => {
      const values = new Set(routes.map(value));
      if (values.size === 0) return NONE;
      return values.size === 1 && routes.length === formats.length ? [...values][0] : MIXED;
    };
    const printerId = agreed((r) => r.printer_id);
    const copies = agreed((r) => r.copies ?? 0);
    const options: RuleRow['options'] = [
      {
        value: NONE,
        label: inherits
          ? field === 'kds_id'
            ? scopeId === null
              ? 'La de las áreas ya asignadas'
              : 'La misma de las demás áreas'
            : 'La misma de todas las cajas'
          : 'Sin impresora (cuadro del navegador)',
      },
      ...this.agents().flatMap((agent) =>
        agent.printers
          .filter((p) => p.is_active || p.id === printerId)
          .map((p) => ({
            value: p.id,
            label: `${p.name} (${agent.name}${p.is_active ? '' : ', apagada'})`,
          })),
      ),
    ];
    if (printerId === MIXED) {
      options.push({ value: MIXED, label: 'Quedó a medias: elige una impresora', disabled: true });
    }
    return {
      key: `${formats[0]}-${scopeId ?? 'all'}-${this.attempt()}`,
      label,
      scopeId,
      routes,
      printerId,
      copies: Math.max(copies, 0),
      options,
    };
  }

  protected async save(
    group: RuleGroup,
    row: RuleRow,
    printerId: number,
    copies: number,
  ): Promise<void> {
    if (this.saving() || printerId === MIXED) return;
    this.saving.set(true);
    try {
      if (printerId === NONE) {
        for (const route of row.routes) await firstValueFrom(this.api.removeRoute(route.id));
      } else {
        for (const format_type of group.formats) {
          await firstValueFrom(
            this.api.saveRoute({
              format_type,
              printer_id: printerId,
              ...(row.scopeId !== null && { [group.field]: row.scopeId }),
              ...(copies > 0 && { copies }),
            }),
          );
        }
      }
      this.toast.success('Guardado');
      // Este equipo empieza a imprimir con la regla nueva de una vez.
      void this.live.refresh();
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
      this.attempt.update((n) => n + 1);
    } finally {
      this.saving.set(false);
      this.changed.emit();
    }
  }
}
