import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ToastService } from '../../../../../../shared/components';
import { Reward, RewardOptions, RewardsAdminService } from '../../services/rewards-admin.service';
import { GiveRewardModalComponent } from './give-reward-modal.component';

describe('GiveRewardModalComponent (QUI-1531)', () => {
  const options: RewardOptions = {
    plan_name: 'Básico',
    current_period_end: '2027-01-15T05:00:00Z',
    ai_topups: [{ code: 'small', name: 'Pequeña', tokens: 40_000_000, validity_days: 30 }],
    days: [15, 30],
    days_blocked_reason: null,
    plans_blocked_reason: null,
    plans: [{ id: 7, name: 'Pro' }],
    reward_plan: null,
  };
  const granted = {
    id: 1,
    store: { id: 5, name: 'Tienda Prueba', organization_name: null },
    summary: '15 días de Básico',
  } as Reward;

  let api: jasmine.SpyObj<RewardsAdminService>;
  let toast: jasmine.SpyObj<ToastService>;
  let fixture: ComponentFixture<GiveRewardModalComponent>;

  /** The protected members the template uses. */
  const modal = () =>
    fixture.componentInstance as unknown as {
      storeOptions(): { value: number; label: string; detail?: string }[];
      kindOptions(): { value: string; disabled?: boolean }[];
      reward(): unknown;
      days: { set(v: number): void };
      planId: { set(v: number): void };
      offerCode: { set(v: string): void };
      reason: { setValue(v: string): void };
      search$: { next(v: string): void };
      chooseStore(v: number | null): void;
      chooseKind(v: string | null): void;
      submit(): void;
      submitError(): string | null;
    };
  const text = () => fixture.nativeElement.textContent as string;

  function create(store: { id: number; name: string } | null = { id: 5, name: 'Tienda Prueba' }) {
    fixture = TestBed.createComponent(GiveRewardModalComponent);
    fixture.componentRef.setInput('store', store);
    fixture.detectChanges();
  }

  beforeEach(() => {
    api = jasmine.createSpyObj<RewardsAdminService>('api', ['stores', 'options', 'grant']);
    api.options.and.returnValue(of(options));
    api.grant.and.returnValue(of(granted));
    toast = jasmine.createSpyObj<ToastService>('toast', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [GiveRewardModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: RewardsAdminService, useValue: api },
        { provide: ToastService, useValue: toast },
      ],
    });
  });

  it('cannot be given without a reason', () => {
    create();
    modal().chooseKind('plan_days');
    modal().days.set(15);
    expect(modal().reward()).toBeNull();

    modal().reason.setValue('   ');
    expect(modal().reward()).toBeNull();
    modal().submit();
    expect(api.grant).not.toHaveBeenCalled();

    modal().reason.setValue('Recomendó Vendix');
    expect(modal().reward()).not.toBeNull();
  });

  it('gives days of the same plan and says it was given', () => {
    create();
    const given = jasmine.createSpy('granted');
    fixture.componentInstance.granted.subscribe(given);
    modal().chooseKind('plan_days');
    modal().days.set(15);
    modal().reason.setValue(' Recomendó Vendix ');
    modal().submit();

    expect(api.grant).toHaveBeenCalledOnceWith({
      store_id: 5,
      kind: 'plan_days',
      days: 15,
      reason: 'Recomendó Vendix',
      idempotency_key: jasmine.any(String) as unknown as string,
    });
    expect(given).toHaveBeenCalledOnceWith(granted);
    expect(toast.success).toHaveBeenCalled();
  });

  it('asks for the package of an AI reward, and for plan and days of a better plan', () => {
    create();
    modal().reason.setValue('Cliente fiel');

    modal().chooseKind('ai_topup');
    expect(modal().reward()).toBeNull();
    modal().offerCode.set('small');
    expect(modal().reward()).toEqual(
      jasmine.objectContaining({ kind: 'ai_topup', offer_code: 'small' }),
    );

    modal().chooseKind('plan_upgrade');
    modal().planId.set(7);
    expect(modal().reward()).toBeNull();
    modal().days.set(30);
    expect(modal().reward()).toEqual(
      jasmine.objectContaining({ kind: 'plan_upgrade', plan_id: 7, days: 30 }),
    );
  });

  it('warns that another gift plan ends the current one and its days are lost', () => {
    api.options.and.returnValue(
      of({
        ...options,
        plans: [
          { id: 7, name: 'Pro' },
          { id: 8, name: 'Turbo' },
        ],
        reward_plan: { id: 7, name: 'Pro', until: '2027-01-15T04:00:00Z' },
      }),
    );
    create();
    modal().chooseKind('plan_upgrade');
    modal().planId.set(7);
    fixture.detectChanges();
    expect(text()).not.toContain('se pierden');

    modal().planId.set(8);
    fixture.detectChanges();
    expect(text()).toContain('plan de regalo Pro, que iba hasta el 14 de enero de 2027');
    expect(text()).toContain('Los días que le quedaban se pierden.');
  });

  it('keeps the same key when a failed attempt is retried', () => {
    api.grant.and.returnValue(throwError(() => new Error('x')));
    create();
    modal().chooseKind('plan_days');
    modal().days.set(30);
    modal().reason.setValue('Cliente fiel');
    modal().submit();
    expect(modal().submitError()).toBeTruthy();
    modal().submit();

    const [first, second] = api.grant.calls.allArgs().map(([reward]) => reward.idempotency_key);
    expect(second).toBe(first);
  });

  it('says why days cannot be given and turns that option off', () => {
    api.options.and.returnValue(
      of({ ...options, days_blocked_reason: 'Tiene una factura por pagar.', plans: [] }),
    );
    create();
    expect(text()).toContain('Tiene una factura por pagar.');
    const off = modal()
      .kindOptions()
      .filter((option) => option.disabled)
      .map((option) => option.value);
    expect(off).toEqual(['plan_days', 'plan_upgrade']);
  });

  it('with an open invoice no days of any plan can be given', () => {
    const reason = 'Tiene una factura por pagar.';
    api.options.and.returnValue(
      of({ ...options, days_blocked_reason: reason, plans_blocked_reason: reason }),
    );
    create();
    expect(text()).toContain('Días de plan: Tiene una factura por pagar.');
    const upgrade = modal()
      .kindOptions()
      .find((option) => option.value === 'plan_upgrade');
    expect(upgrade?.disabled).toBeTrue();
  });

  it('searches the store among those with an active subscription', () => {
    jasmine.clock().install().mockDate();
    try {
      api.stores.and.returnValue(
        of([{ id: 8, name: 'Otra tienda', organization_name: 'Grupo', plan_name: 'Pro' }]),
      );
      create(null);
      expect(text()).toContain('Solo aparecen tiendas con suscripción activa.');
      expect(api.options).not.toHaveBeenCalled();

      modal().search$.next(' otra ');
      jasmine.clock().tick(300);
      expect(api.stores).toHaveBeenCalledOnceWith('otra');
      expect(modal().storeOptions()).toEqual([
        { value: 8, label: 'Otra tienda', detail: 'Grupo · Pro' },
      ]);

      modal().chooseStore(8);
      expect(api.options).toHaveBeenCalledOnceWith(8);
    } finally {
      jasmine.clock().uninstall();
    }
  });
});
