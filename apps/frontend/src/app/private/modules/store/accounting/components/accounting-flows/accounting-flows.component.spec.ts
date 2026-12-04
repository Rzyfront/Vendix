import { Component, input, output, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NgClass } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { of } from 'rxjs';

import { AccountingFlowsComponent } from './accounting-flows.component';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';

@Component({ selector: 'app-card', standalone: true, template: '<ng-content />' })
class CardStub {
  readonly responsive = input(false);
  readonly padding = input(true);
}

@Component({ selector: 'app-button', standalone: true, template: '<button (click)="clicked.emit()"><ng-content /></button>' })
class ButtonStub {
  readonly variant = input('primary');
  readonly size = input('md');
  readonly clicked = output<void>();
}

@Component({ selector: 'app-icon', standalone: true, template: '' })
class IconStub {
  readonly name = input('');
  readonly size = input(16);
}

describe('AccountingFlowsComponent — QUI-1092 automatic accounting switch (F4-R6)', () => {
  let fixture: ComponentFixture<AccountingFlowsComponent>;
  const autoAccounting = signal<boolean | null>(null);
  const gateStub = {
    planSwitch: (key: string) => (key === 'auto_accounting_enabled' ? autoAccounting() : null),
    planSwitchOffers: () => ({
      auto_accounting_enabled: [
        { code: 'empresarial-pro', name: 'Empresarial Pro', price: 120000, currency: 'COP', cycle: 'monthly' },
      ],
    }),
    currentPlan: () => null,
  };

  const banner = () =>
    fixture.nativeElement.querySelector('[data-testid="auto-accounting-plan-banner"]') as HTMLElement | null;

  const create = (value: boolean | null) => {
    autoAccounting.set(value);
    fixture = TestBed.createComponent(AccountingFlowsComponent);
    fixture.detectChanges();
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AccountingFlowsComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({ data: [] }) } },
        { provide: AccessGateService, useValue: gateStub },
      ],
    }).overrideComponent(AccountingFlowsComponent, {
      set: { imports: [NgClass, CardStub, ButtonStub, IconStub] },
    }).compileComponents();
  });

  it('F4-R6: Flujos ya no pinta su propio aviso (vive en el shell, en todas las pestañas)', () => {
    for (const value of [false, true, null]) {
      create(value);
      expect(banner()).withContext(String(value)).toBeNull();
      expect(fixture.nativeElement.textContent).withContext(String(value)).not.toContain('Ver planes y mejorar');
      // The flows section itself is still there (R1: never hidden).
      expect(fixture.nativeElement.textContent).withContext(String(value)).toContain('Flujos Contables');
    }
  });
});
