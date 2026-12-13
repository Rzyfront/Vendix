import { Component, input, output } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';

import { InventoryReconciliationComponent } from './inventory-reconciliation.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';

@Component({ selector: 'app-card', standalone: true, template: '<ng-content />' })
class CardStub {
  readonly responsive = input(false);
  readonly padding = input(true);
  readonly customClasses = input('');
}

@Component({ selector: 'app-button', standalone: true, template: '<ng-content />' })
class ButtonStub {
  readonly variant = input('primary');
  readonly size = input('md');
  readonly disabled = input(false);
  readonly loading = input(false);
  readonly clicked = output<Event>();
}

@Component({ selector: 'app-icon', standalone: true, template: '' })
class IconStub {
  readonly name = input('');
  readonly size = input(16);
}

@Component({ selector: 'app-responsive-data-view', standalone: true, template: '' })
class DataViewStub {
  readonly data = input<unknown[]>([]);
  readonly columns = input<unknown[]>([]);
  readonly cardConfig = input<unknown>(null);
  readonly loading = input(false);
  readonly emptyMessage = input('');
}

/**
 * R5 — Como contador de una tienda, quiero que la conciliación de inventario
 * me diga cuándo una llave de inventario no tiene cuenta válida, para no leer
 * un saldo contable de 0 como una diferencia real.
 *
 * Pasos: Contabilidad → Reportes → Conciliación de inventario → Conciliar,
 * con el inventario mapeado a una cuenta que no existe en el plan.
 * Se ve: el aviso en rojo que apunta a Mapeos y «Sin dato» en la diferencia.
 */
describe('InventoryReconciliationComponent · aviso de cuentas sin resolver (R5)', () => {
  const base = {
    accounting_entity_id: 1,
    fiscal_period: { id: 3, name: '2026-11', start_date: '2026-11-01', end_date: '2026-11-30' },
    period_end: '2026-11-30',
    inventory_side: { total_value: 5000, snapshot_count: 2, snapshots: [] },
    entries_detail: [],
  };

  const render = (report: Record<string, unknown>) => {
    TestBed.configureTestingModule({
      imports: [InventoryReconciliationComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useValue: { format: (v: number) => String(v) } },
      ],
    });
    TestBed.overrideComponent(InventoryReconciliationComponent, {
      set: { imports: [DecimalPipe, FormsModule, CardStub, ButtonStub, IconStub, DataViewStub] },
    });
    const fixture = TestBed.createComponent(InventoryReconciliationComponent);
    fixture.componentInstance.report.set(report as never);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  it('sin ninguna cuenta resuelta muestra el aviso en rojo y no inventa una diferencia', () => {
    const el = render({
      ...base,
      accounting_side: { total_balance: 0, accounts: [], accounts_unresolved: ['inventory.adjusted.inventory'] },
      difference: null,
      is_reconciled: false,
      warning: 'Los conceptos de inventario inventory.adjusted.inventory no tienen una cuenta válida. Revisa Contabilidad → Configuración → Mapeos.',
    });
    const alert = el.querySelector('[data-testid="reconciliation-mapping-warning"]');
    expect(alert?.textContent).toContain('Mapeos');
    expect(alert?.classList).toContain('text-error');
    expect(el.textContent).toContain('Sin dato');
    expect(el.textContent).toContain('Sin saldo contable para conciliar');
    expect(el.textContent).not.toContain('Descuadre');
  });

  it('con todas las cuentas resueltas no hay aviso y la diferencia se muestra', () => {
    const el = render({
      ...base,
      accounting_side: { total_balance: 5000, accounts: [], accounts_unresolved: [] },
      difference: 0,
      is_reconciled: true,
      warning: null,
    });
    expect(el.querySelector('[data-testid="reconciliation-mapping-warning"]')).toBeNull();
    expect(el.textContent).toContain('Conciliado');
    expect(el.textContent).not.toContain('Sin dato');
  });
});
