import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';

import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { SuppliersService } from '../services/suppliers.service';
import { SupplierDetailsComponent } from './supplier-details.component';

describe('SupplierDetailsComponent — cuentas por pagar', () => {
  it('una cuenta con abono, vencida o castigada no se muestra como pagada', () => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ActivatedRoute, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: SuppliersService, useValue: {} },
        { provide: CurrencyFormatService, useValue: {} },
      ],
    });
    const component = TestBed.runInInjectionContext(
      () => new SupplierDetailsComponent(),
    );
    const label = component.payableCardConfig.badgeTransform!;

    expect(
      ['open', 'partial', 'overdue', 'paid', 'written_off'].map((s) => label(s)),
    ).toEqual(['Abierta', 'Parcial', 'Vencida', 'Pagada', 'Castigada']);
  });
});
