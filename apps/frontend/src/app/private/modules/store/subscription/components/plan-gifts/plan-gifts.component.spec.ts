import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { StoreReward, StoreRewardsService } from '../../services/store-rewards.service';
import { PlanGiftsComponent } from './plan-gifts.component';

describe('PlanGiftsComponent', () => {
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
    seen: true,
  };

  async function show(rewards: StoreReward[]): Promise<HTMLElement> {
    const data = { plan_name: 'Básico', current_period_end: '2027-02-10T15:00:00Z', rewards };
    TestBed.configureTestingModule({
      imports: [PlanGiftsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreRewardsService, useValue: { list: () => of(data) } },
      ],
    });
    const fixture = TestBed.createComponent(PlanGiftsComponent);
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }
  const clean = (el: HTMLElement) => el.textContent!.replace(/\s+/g, ' ').trim();

  it('muestra el regalo, lo que queda y qué sigue después', async () => {
    const el = await show([gift]);
    expect(clean(el)).toContain('Regalo: 15 días del plan Pro · quedan 15 días');
    expect(clean(el)).toContain('Desde el 2 de enero de 2027 hasta el 17 de enero de 2027');
    expect(clean(el)).toContain('Después sigues con tu plan Básico hasta el 10 de febrero de 2027.');
    expect(el.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('0');
  });

  it('muestra lo que queda de un paquete de IA y conserva los terminados', async () => {
    const el = await show([
      {
        ...gift,
        id: 2,
        kind: 'ai_topup',
        summary: 'Paquete de IA Mediana por 30 días',
        percent_used: 25,
        days_left: 1,
      },
      { ...gift, status: 'ended', days_left: 0, percent_used: 100 },
    ]);
    expect(clean(el)).toContain('queda el 75 % · queda 1 día');
    expect(clean(el)).toContain('15 días del plan Pro · terminado');
    expect(el.querySelectorAll('[role="progressbar"]').length).toBe(1);
    expect(clean(el)).not.toContain('Después sigues');
  });

  it('los días de su mismo plan no se confunden con el final del plan', async () => {
    const el = await show([{ ...gift, kind: 'plan_days' }]);
    expect(clean(el)).toContain(
      'Usas estos días desde el 2 de enero de 2027 hasta el 17 de enero de 2027',
    );
    expect(clean(el)).toContain('tu plan Básico hasta el 10 de febrero de 2027.');
  });

  it('un regalo anterior que no hizo esperar el plan no promete un después', async () => {
    const el = await show([{ ...gift, pauses_plan: false }]);
    expect(clean(el)).toContain('quedan 15 días');
    expect(clean(el)).not.toContain('Después sigues');
  });

  it('sin regalos no ocupa espacio', async () => {
    expect(clean(await show([]))).toBe('');
  });
});
