import { DatePipe } from '@angular/common';
import { NO_ERRORS_SCHEMA, Type, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { PayablesComponent } from './payables.component';
import { PayableDetailModalComponent } from './payable-detail-modal.component';
import { CarteraService } from '../../services/cartera.service';
import { OrgPayablesComponent } from '../../../../organization/accounting/pages/payables/payables.component';
import { OrgReceivablesComponent } from '../../../../organization/accounting/pages/receivables/receivables.component';
import { OrgCarteraService } from '../../../../organization/accounting/services/org-cartera.service';
import { AccountPayable } from '../../interfaces/cartera.interface';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DialogService, ToastService } from '../../../../../../shared/components/index';

/**
 * Como dueño que deshizo la importación de su cartera, quiero ver en Cuentas
 * por pagar los documentos como «Cancelada» y sin acciones de pago, para no
 * pagarlos (u3-12).
 *
 * Pasos: Contabilidad → Cuentas por pagar → filtrar por «Cancelada» → abrir el
 * detalle. Lo mismo en Organización → Contabilidad.
 */
describe('Cartera: cuentas canceladas por una reversión (u3-12)', () => {
  const payable = (status: string) =>
    ({
      id: 1, document_number: 'FC-1', source_type: 'import_opening_payable', original_amount: 400000, paid_amount: 0, balance: 0,
      due_date: '2027-01-24', issue_date: '2026-12-24', days_overdue: 0, priority: 'normal', status,
    }) as unknown as AccountPayable;
  const empty = { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 0 } };
  let current = payable('open');

  function setup<T>(component: Type<T>): ComponentFixture<T> {
    const service = {
      getPayables: () => of(empty), getReceivables: () => of(empty), getApDashboard: () => of({ data: null }), getArDashboard: () => of({ data: null }),
      getPayable: () => of({ data: current }),
    };
    const queryParamMap = convertToParamMap({ store_id: '3' });
    TestBed.configureTestingModule({
      imports: [component],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CarteraService, useValue: service },
        { provide: OrgCarteraService, useValue: service },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => String(v) } },
        { provide: AuthFacade, useValue: { hasPermission: () => false } },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: ActivatedRoute, useValue: { queryParamMap: of(queryParamMap), snapshot: { queryParamMap } } },
      ],
    }).overrideComponent(component, { set: { imports: [DatePipe], schemas: [NO_ERRORS_SCHEMA] } });
    return TestBed.createComponent(component);
  }

  /** What the three lists share: filter, badge and actions per row. */
  interface List {
    filter_configs: { key: string; options?: { value: string; label: string }[] }[];
    columns: { key: string; transform?: (value: string) => string }[];
    table_actions: { label: string; show?: (row: never) => boolean }[];
  }
  const LISTS: [string, Type<unknown>][] = [
    ['CxP de la tienda', PayablesComponent],
    ['CxP de la organización', OrgPayablesComponent],
    ['CxC de la organización', OrgReceivablesComponent],
  ];

  for (const [name, component] of LISTS) {
    it(`${name}: se filtra y se lee «Cancelada», sin pagar ni castigar`, () => {
      const list = setup(component).componentInstance as unknown as List;
      const status = list.filter_configs.find((f) => f.key === 'status')?.options ?? [];
      expect(status).toContain(jasmine.objectContaining({ value: 'cancelled', label: 'Cancelada' }));
      expect(list.columns.find((c) => c.key === 'status')?.transform?.('cancelled')).toBe('Cancelada');
      const offered = (state: string) => list.table_actions.filter((a) => a.show?.(payable(state) as never) ?? true).length;
      expect(offered('cancelled')).toBe(offered('written_off'));
      expect(offered('open')).toBeGreaterThan(offered('cancelled'));
    });
  }

  it('el detalle de la tienda dice «Cancelada» y no ofrece acciones; una abierta sí', async () => {
    const open = async (status: string): Promise<string> => {
      TestBed.resetTestingModule();
      current = payable(status);
      const fixture = setup(PayableDetailModalComponent);
      fixture.componentRef.setInput('payable', current);
      fixture.componentRef.setInput('isOpen', true);
      await fixture.whenStable();
      fixture.detectChanges();
      return (fixture.nativeElement as HTMLElement).textContent ?? '';
    };
    const cancelled = await open('cancelled');
    expect(cancelled).toContain('Cancelada');
    expect(cancelled).not.toMatch(/Castigar|Registrar Pago/);
    expect(await open('open')).toMatch(/Castigar|Registrar Pago/);
  });
});
