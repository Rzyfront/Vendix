import { Component, input, output, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NgClass } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { of, throwError } from 'rxjs';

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

describe('AccountingFlowsComponent — permisos-roles F2: 403 no es «todos los flujos activos»', () => {
  let fixture: ComponentFixture<AccountingFlowsComponent>;
  let settingsResponse: () => ReturnType<HttpClient['get']>;

  const httpStub = {
    get: (url: string) =>
      url.endsWith('/store/settings') ? settingsResponse() : of({ data: [] }),
  };
  const text = () => (fixture.nativeElement.textContent as string).replace(/\s+/g, ' ');
  const byTestId = (id: string) =>
    fixture.nativeElement.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

  const render = async () => {
    fixture = TestBed.createComponent(AccountingFlowsComponent);
    await fixture.componentInstance.loadData();
    fixture.detectChanges();
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AccountingFlowsComponent],
      providers: [{ provide: HttpClient, useValue: httpStub }],
    }).overrideComponent(AccountingFlowsComponent, {
      set: { imports: [NgClass, CardStub, ButtonStub, IconStub] },
    }).compileComponents();
  });

  it('403: aviso honesto de permiso faltante, sin flujos ni «Activo»', async () => {
    settingsResponse = () => throwError(() => ({ status: 403 }));
    await render();

    expect(byTestId('flows-forbidden')).not.toBeNull();
    expect(text()).toContain(
      'No tienes permiso para ver los flujos contables; pídeselo a un administrador. Si ya te lo asignó, cierra sesión y vuelve a entrar.',
    );
    expect(fixture.componentInstance.flows()).toEqual([]);
    expect(fixture.componentInstance.total_active_flows()).toBe(0);
    expect(text()).not.toContain('Flujos Activos');
    expect(text()).not.toContain('Activo');
  });

  it('éxito: lista los flujos con su estado real', async () => {
    settingsResponse = () =>
      of({ data: { settings: { module_flows: { accounting: { payroll: false } } } } });
    await render();

    expect(byTestId('flows-forbidden')).toBeNull();
    expect(byTestId('flows-failed')).toBeNull();
    expect(text()).toContain('Facturación');
    expect(text()).toContain('Desactivado');
    const flows = fixture.componentInstance.flows();
    expect(flows.find((f) => f.key === 'payroll')?.enabled).toBeFalse();
    expect(fixture.componentInstance.total_active_flows()).toBe(flows.length - 1);
  });

  it('otro error: mensaje de error, no el aviso de permiso ni flujos inventados', async () => {
    settingsResponse = () => throwError(() => ({ status: 500 }));
    await render();

    expect(byTestId('flows-failed')).not.toBeNull();
    expect(text()).toContain('No se pudieron cargar los flujos contables. Intenta de nuevo.');
    expect(byTestId('flows-forbidden')).toBeNull();
    expect(fixture.componentInstance.flows()).toEqual([]);
  });
});
