import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { Reward, RewardsAdminService, RewardsPage } from '../../services/rewards-admin.service';
import { RewardsComponent, toRewardRow } from './rewards.component';

describe('RewardsComponent (QUI-1531)', () => {
  const reward: Reward = {
    id: 3,
    store: { id: 5, name: 'Tienda Prueba', organization_name: 'Grupo Prueba' },
    kind: 'plan_days',
    summary: '15 días de Básico',
    reason: 'Recomendó Vendix',
    valid_until: null,
    granted_by: 'Ana Prueba',
    created_at: '2026-12-28T17:00:00Z',
    admin_email_status: 'sent',
    store_email_status: 'sent',
    whatsapp_status: 'template_pending',
    seen_at: null,
  };
  const page = (data: Reward[], total = data.length): RewardsPage => ({
    data,
    meta: { total, page: 1, limit: 10, totalPages: Math.ceil(total / 10) },
  });
  let api: jasmine.SpyObj<RewardsAdminService>;

  function create() {
    const fixture = TestBed.createComponent(RewardsComponent);
    fixture.detectChanges();
    return fixture;
  }

  beforeEach(() => {
    api = jasmine.createSpyObj<RewardsAdminService>('api', ['list', 'stores', 'options', 'grant']);
    api.list.and.returnValue(of(page([reward])));
    TestBed.configureTestingModule({
      imports: [RewardsComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: RewardsAdminService, useValue: api },
        { provide: ToastService, useValue: jasmine.createSpyObj('toast', ['success', 'error']) },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (v: number) => `$${v}`,
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
            currentCurrency: () => null,
          },
        },
      ],
    });
  });

  it('lists store, reward, reason, who gave it and how the notices went', () => {
    const text = create().nativeElement.textContent as string;
    for (const part of ['Tienda Prueba', '15 días de Básico', 'Recomendó Vendix', 'Ana Prueba']) {
      expect(text).toContain(part);
    }
    expect(toRewardRow(reward).notices).toBe(
      'Panel: sin ver · Correo: enviado · WhatsApp: falta la aprobación de Meta',
    );
    expect(toRewardRow({ ...reward, seen_at: '2026-12-29T17:00:00Z' }).notices).toContain(
      'Panel: visto',
    );
  });

  it('says when the copy to Vendix did not go out', () => {
    expect(toRewardRow({ ...reward, admin_email_status: 'failed' }).notices).toContain(
      'Copia a Vendix: falló',
    );
  });

  it('searches from the first page', () => {
    api.list.and.returnValue(of(page([reward], 25)));
    const component = create().componentInstance;
    component.goTo(2);
    expect(api.list.calls.mostRecent().args[0]).toEqual({
      page: 2,
      limit: component.limit,
      search: '',
    });
    component.onSearch(' sol ');
    expect(api.list.calls.mostRecent().args[0]).toEqual({
      page: 1,
      limit: component.limit,
      search: 'sol',
    });
  });

  it('opens the window to give one and reads the list again when it was given', () => {
    const fixture = create();
    fixture.componentInstance.isGiving.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-give-reward-modal')).not.toBeNull();

    api.list.calls.reset();
    fixture.componentInstance.onGranted();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-give-reward-modal')).toBeNull();
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it('can be read again after an error', () => {
    api.list.and.returnValue(throwError(() => new Error('x')));
    const component = create().componentInstance;
    expect(component.error()).toBeTruthy();

    api.list.and.returnValue(of(page([reward])));
    component.load();
    expect(component.error()).toBeNull();
    expect(component.rows().length).toBe(1);
  });
});
