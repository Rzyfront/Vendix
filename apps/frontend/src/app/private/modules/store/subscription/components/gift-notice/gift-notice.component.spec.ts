import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';

import { StoreReward, StoreRewardsService } from '../../services/store-rewards.service';
import { GiftNoticeComponent } from './gift-notice.component';

describe('GiftNoticeComponent', () => {
  const gift: StoreReward = {
    id: 1,
    kind: 'plan_upgrade',
    summary: '15 días del plan Pro',
    reason: 'Buen cliente',
    plan_name: 'Pro',
    days: 15,
    from: '2027-01-02T15:00:00Z',
    until: '2027-01-17T15:00:00Z',
    status: 'active',
    days_left: 15,
    percent_used: 0,
    pauses_plan: true,
    seen: false,
  };
  let api: jasmine.SpyObj<StoreRewardsService>;
  let router: jasmine.SpyObj<Router>;
  let fixture: ComponentFixture<GiftNoticeComponent>;

  async function show(
    rewards: StoreReward[],
    paused = false,
    current_period_end: string | null = null,
  ) {
    api.list.and.returnValue(of({ plan_name: 'Básico', current_period_end, rewards }));
    fixture = TestBed.createComponent(GiftNoticeComponent);
    fixture.componentRef.setInput('storeId', 5);
    fixture.componentRef.setInput('paused', paused);
    await fixture.whenStable();
  }
  const text = () => fixture.nativeElement.textContent as string;
  const press = async (label: string) => {
    const buttons = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    );
    buttons.find((button) => button.textContent?.includes(label))!.click();
    await fixture.whenStable();
  };

  beforeEach(() => {
    api = jasmine.createSpyObj<StoreRewardsService>('api', ['list', 'markSeen']);
    api.markSeen.and.returnValue(of(null));
    router = jasmine.createSpyObj<Router>('router', ['navigateByUrl']);
    TestBed.configureTestingModule({
      imports: [GiftNoticeComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreRewardsService, useValue: api },
        { provide: Router, useValue: router },
      ],
    });
  });

  it('dice qué le regalaron, desde cuándo y hasta cuándo', async () => {
    await show([gift]);
    expect(text()).toContain('15 días del plan Pro');
    expect(text()).toContain('Desde el 2 de enero de 2027 hasta el 17 de enero de 2027');
    expect(text()).toContain('Buen cliente');
    expect(text()).toContain('Los días de tu plan se guardan');
  });

  it('con más días de su mismo plan dice hasta cuándo va el plan, como el correo', async () => {
    const days: StoreReward = { ...gift, kind: 'plan_days', pauses_plan: false };
    const planEnd = '2027-02-15T15:00:00Z';
    await show([days, { ...days, id: 2, status: 'waiting' }], false, planEnd);
    expect(text().split('Tu plan ahora va hasta el 15 de febrero de 2027').length).toBe(3);
    expect(text()).not.toContain('17 de enero');
  });

  it('al cerrarlo queda visto y no vuelve a salir', async () => {
    await show([gift]);
    await press('Entendido');
    expect(api.markSeen).toHaveBeenCalledOnceWith([1]);
    expect(text()).not.toContain('15 días del plan Pro');
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('«Ver mi plan» lo marca visto y abre la suscripción', async () => {
    await show([gift]);
    await press('Ver mi plan');
    expect(api.markSeen).toHaveBeenCalledOnceWith([1]);
    expect(router.navigateByUrl).toHaveBeenCalledOnceWith('/admin/subscription');
  });

  it('no muestra lo ya visto ni lo terminado', async () => {
    await show([
      { ...gift, seen: true },
      { ...gift, id: 2, status: 'ended' },
    ]);
    expect(text().trim()).toBe('');
  });

  it('espera mientras otra cosa ocupa la pantalla', async () => {
    await show([gift], true);
    expect(text()).not.toContain('15 días del plan Pro');
    fixture.componentRef.setInput('paused', false);
    await fixture.whenStable();
    expect(text()).toContain('15 días del plan Pro');
  });

  it('si falla la consulta no estorba', async () => {
    api.list.and.returnValue(throwError(() => new Error('x')));
    fixture = TestBed.createComponent(GiftNoticeComponent);
    fixture.componentRef.setInput('storeId', 5);
    await fixture.whenStable();
    expect(text().trim()).toBe('');
  });
});
