import { DatePipe } from '@angular/common';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { DeferBlockBehavior, DeferBlockState, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { OrgReceivablesComponent } from './receivables.component';
import { OrgCarteraService } from '../../services/org-cartera.service';
import { AccountReceivable } from '../../../../store/accounting/interfaces/cartera.interface';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DialogService, ToastService } from '../../../../../../shared/components/index';

/** La Cartera de la organización muestra las mismas cuentas que la de la tienda. */
describe('Cartera de la organización: cuenta cancelada', () => {
  const row = (status: string) =>
    ({ id: 1, document_number: 'POS-2026-0682', source_type: 'credit_sale', balance: 0, status }) as AccountReceivable;
  let current: AccountReceivable;

  function setup() {
    const params = convertToParamMap({ store_id: '1' });
    TestBed.configureTestingModule({
      imports: [OrgReceivablesComponent],
      deferBlockBehavior: DeferBlockBehavior.Manual,
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: OrgCarteraService,
          useValue: {
            getReceivables: () => of({ data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 0 } }),
            getArDashboard: () => of({ data: null }),
            getReceivable: () => of({ data: current }),
          },
        },
        { provide: ActivatedRoute, useValue: { queryParamMap: of(params), snapshot: { queryParamMap: params } } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => String(v) } },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: {} },
      ],
    }).overrideComponent(OrgReceivablesComponent, {
      set: { imports: [DatePipe], schemas: [NO_ERRORS_SCHEMA] },
    });
    return TestBed.createComponent(OrgReceivablesComponent);
  }

  async function openDetail(status: string): Promise<string> {
    current = row(status);
    const fixture = setup();
    await fixture.componentInstance.openDetailModal(current);
    await fixture.whenStable();
    const [detail] = await fixture.getDeferBlocks();
    await detail.render(DeferBlockState.Complete);
    return (fixture.nativeElement as HTMLElement).textContent ?? '';
  }

  const offered = (list: OrgReceivablesComponent, status: string) =>
    list.table_actions.filter((a) => (a.show ? a.show(row(status)) : true)).map((a) => a.label);

  it('la lista dice «Cancelada» y no ofrece cobrar ni castigar', () => {
    const list = setup().componentInstance;
    expect(list.columns.find((c) => c.key === 'status')!.transform!('cancelled')).toBe('Cancelada');
    expect(list.card_config.badgeTransform!('cancelled')).toBe('Cancelada');
    expect(offered(list, 'cancelled')).toEqual(['Ver Detalle']);
  });

  it('en las demás cuentas la lista ofrece lo mismo que antes', () => {
    const list = setup().componentInstance;
    for (const status of ['open', 'partial', 'overdue']) {
      expect(offered(list, status)).toEqual(['Ver Detalle', 'Registrar Pago', 'Castigar']);
    }
    for (const status of ['paid', 'written_off']) {
      expect(offered(list, status)).toEqual(['Ver Detalle']);
    }
  });

  it('el detalle de una cancelada está en español y sin acciones', async () => {
    const text = await openDetail('cancelled');
    expect(text).toContain('Cancelada');
    expect(text).not.toMatch(/cancelled/i);
    expect(text).not.toContain('Castigar');
    expect(text).not.toContain('Registrar Cobro');
  });

  it('el detalle de una vencida sigue ofreciendo cobrar y castigar', async () => {
    const text = await openDetail('overdue');
    expect(text).toContain('Vencida');
    expect(text).toContain('Castigar');
    expect(text).toContain('Registrar Cobro');
  });
});
