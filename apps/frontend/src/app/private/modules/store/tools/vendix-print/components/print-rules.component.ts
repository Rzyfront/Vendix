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
  CERTIFICATE_FORMATS,
  DirectPrintFormat,
  PrintAgent,
  PrintPrinter,
  PrintRoute,
  PrintRouteScopes,
  PrintScope,
  paperKindOf,
} from '../../../../../../shared/services/vendix-print/vendix-print.models';

/** «Sin impresora»: ese documento sale como hoy. */
const NONE = 0;
/** El ticket y la factura de una caja quedaron en impresoras distintas. */
const MIXED = -1;

const TEMPLATE_HINT =
  'Aquí aparecen solo las impresoras del papel de cada plantilla: de rollo o de hojas.';

type ScopeField = 'kds_id' | 'cash_register_id';

interface RuleRow {
  key: string;
  label: string;
  /** Los documentos que se asignan juntos. */
  formats: readonly DirectPrintFormat[];
  scopeId: number | null;
  routes: PrintRoute[];
  printerId: number;
  copies: number;
  options: { value: number; label: string; disabled?: boolean }[];
  /** Por qué, aun con impresora, sale desde el navegador. */
  warning: string | null;
}

interface RuleGroup {
  title: string;
  icon: string;
  hint: string;
  field: ScopeField;
  rows: RuleRow[];
}

/** Lo que comparten las filas de un grupo de una sola clase de documento. */
type RuleBase = Omit<RuleGroup, 'rows'> & { formats: readonly DirectPrintFormat[] };

const COPIES = [
  { value: 0, label: 'Copias: las de la plantilla' },
  { value: 1, label: '1 copia' },
  ...[2, 3, 4, 5].map((n) => ({ value: n, label: `${n} copias` })),
];

/**
 * «Qué imprime cada una»: comandas por área, tickets y cierres por caja, despacho y
 * documentos en hoja. Cada cambio se guarda solo. Lo que no tiene impresora sigue saliendo con el cuadro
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
                <div class="min-w-0">
                  <span class="break-words text-sm font-semibold text-text-primary">{{ row.label }}</span>
                  @if (row.warning) {
                    <p class="text-xs text-text-secondary">{{ row.warning }}</p>
                  }
                </div>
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
            hint: 'Al darle impresora a un área, esa área recibe solo sus platos. Para que todas salgan por la misma, usa «Todas las áreas».',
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
          hint: TEMPLATE_HINT,
          field: 'cash_register_id',
          formats: ['cash_session_close'],
        },
        'Todas las cajas',
        cash_registers,
      ),
      this.list('Despacho', 'truck', TEMPLATE_HINT, [
        ['Tiquetes de despacho', ['dispatch_ticket']],
        ['Remisiones', ['dispatch_note']],
        ['Guías de ruta', ['dispatch_route']],
      ]),
      this.list(
        'Documentos',
        'file-text',
        'Salen en una impresora de hojas, con el tamaño, los márgenes y la orientación de su plantilla. Los certificados de retención traen su propio tamaño, que no se cambia en Plantillas. Para usar la tuya, elige el papel «Hojas» en «Equipos e impresoras».',
        [
          ['Cotizaciones', ['quotation']],
          ['Órdenes de compra', ['purchase_order']],
          ['Facturas electrónicas en carta', ['fiscal_electronic_invoice']],
          ['Certificados de retención', CERTIFICATE_FORMATS],
        ],
      ),
    );
    return groups;
  });

  /** Documentos de toda la tienda, que no dependen de un área ni de una caja. */
  private list(
    title: string,
    icon: string,
    hint: string,
    documents: [string, readonly DirectPrintFormat[]][],
  ): RuleGroup {
    const field = 'cash_register_id';
    return {
      title,
      icon,
      hint,
      field,
      rows: documents.map(([label, formats]) => {
        const routes = this.routes().filter((r) => formats.includes(r.format_type));
        return this.row({ field, formats }, routes, null, label, false);
      }),
    };
  }

  private group({ formats, ...base }: RuleBase, allLabel: string, scopes: PrintScope[]): RuleGroup {
    const routes = this.routes().filter((r) => formats.includes(r.format_type));
    const rule = { field: base.field, formats };
    const general = this.row(rule, routes, null, allLabel, false);
    // Con una sola área o caja, la regla general ya lo dice todo.
    const own = scopes.filter((s) => scopes.length > 1 || routes.some((r) => r[base.field] === s.id));
    // Un área o caja apagada con regla sigue aplicando: se muestra para poder quitarla.
    const known = new Set(scopes.map((s) => s.id));
    const inactive = new Map(
      routes
        .filter((r) => r[base.field] !== null && !known.has(r[base.field]!))
        .map((r) => [r[base.field]!, `${r.kds_name ?? r.cash_register_name} (inactiva)`]),
    );
    const hasGeneral = general.printerId !== NONE;
    return {
      ...base,
      rows: [
        general,
        ...own.map((s) =>
          s.is_active === false
            ? this.row(rule, routes, s.id, `${s.name} (inactiva)`, hasGeneral, true)
            : this.row(rule, routes, s.id, s.name, hasGeneral),
        ),
        ...[...inactive].map(([id, name]) => this.row(rule, routes, id, name, hasGeneral)),
      ],
    };
  }

  private row(
    { field, formats }: Pick<RuleBase, 'field' | 'formats'>,
    all: PrintRoute[],
    scopeId: number | null,
    label: string,
    hasGeneral: boolean,
    usesMainArea = false,
  ): RuleRow {
    const routes = all.filter((r) => r[field] === scopeId);
    const agreed = (value: (route: PrintRoute) => number) => {
      const values = new Set(routes.map(value));
      if (values.size === 0) return NONE;
      return values.size === 1 && routes.length === formats.length ? [...values][0] : MIXED;
    };
    const printerId = agreed((r) => r.printer_id);
    const copies = agreed((r) => r.copies ?? 0);
    const paper = this.scopes().papers?.[formats[0]];
    const fits = (p: PrintPrinter) => !paper || paperKindOf(p.paper_width_mm) === paper;
    const chosen = this.agents()
      .flatMap((agent) => agent.printers)
      .find((p) => p.id === printerId);
    const options: RuleRow['options'] = [
      {
        value: NONE,
        label: hasGeneral
          ? field === 'kds_id'
            ? 'La misma de todas las áreas'
            : 'La misma de todas las cajas'
          : usesMainArea
            ? 'La del área principal, si tiene'
            : 'Sin impresora (cuadro del navegador)',
      },
      ...this.agents().flatMap((agent) =>
        agent.printers
          .filter((p) => (p.is_active && fits(p)) || p.id === printerId)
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
      formats,
      scopeId,
      routes,
      printerId,
      copies: Math.max(copies, 0),
      options,
      warning:
        chosen && !fits(chosen)
          ? `Su plantilla es de ${paper === 'sheet' ? 'hoja' : 'rollo'} y esta impresora no: sale desde el navegador.`
          : null,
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
        for (const format_type of row.formats) {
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
