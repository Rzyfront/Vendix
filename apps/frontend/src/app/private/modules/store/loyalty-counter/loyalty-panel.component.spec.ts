import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import type { LoyaltyPreview } from './loyalty-counter.model';
import { LoyaltyCounterService } from './loyalty-counter.service';
import { LoyaltyPanelComponent } from './loyalty-panel.component';

const REWARD = {
  id: 7, reward_type: 'product' as const, reward_value: null, max_discount: null,
  product_id: 1, variant_id: null, product_name: 'Hamburguesa', expires_at: null,
};
const PREVIEW: LoyaltyPreview = {
  stamps: 1, reason: null, reason_facts: null, rewards: [],
  card: { id: 3, stamps_balance: 7, stamps_required: 8, next_reward: REWARD },
};

describe('LoyaltyPanelComponent (QUI-1492)', () => {
  const open = signal(true);
  let answer: LoyaltyPreview | null;
  let preview: jasmine.Spy;
  let fixture: ComponentFixture<LoyaltyPanelComponent>;

  const show = async (next: LoyaltyPreview | null, inputs: Record<string, unknown> = {}) => {
    // El bloque anterior sigue vivo y volvería a preguntar al cambiar el interruptor.
    fixture?.destroy();
    answer = next;
    fixture = TestBed.createComponent(LoyaltyPanelComponent);
    const all = {
      customer: { id: 5, name: 'Ana Prueba' }, lines: [{ product_id: 1, quantity: 1, total: 22000 }], ...inputs,
    };
    for (const [name, value] of Object.entries(all)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 340));
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const text = (id?: string): string =>
    ((id ? fixture.nativeElement.querySelector(`[data-testid="${id}"]`) : fixture.nativeElement)?.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const button = (label: string): HTMLButtonElement | undefined =>
    (Array.from(fixture.nativeElement.querySelectorAll('button')) as HTMLButtonElement[]).find((candidate) =>
      candidate.textContent?.includes(label),
    );

  beforeEach(() => {
    open.set(true);
    preview = jasmine.createSpy('preview').and.callFake(() => of(answer));
    TestBed.configureTestingModule({
      providers: [
        { provide: LoyaltyCounterService, useValue: { open, changes: signal(0), canRedeem: () => true, preview } },
        { provide: CurrencyFormatService, useValue: { format: (value: number) => `$${value}` } },
      ],
    });
  });

  it('apagada, sin cliente o sin tarjeta no pinta nada', async () => {
    open.set(false);
    await show(PREVIEW);
    expect(preview).not.toHaveBeenCalled();
    expect(fixture.nativeElement.childElementCount).toBe(0);

    open.set(true);
    await show(PREVIEW, { customer: null });
    expect(preview).not.toHaveBeenCalled();
    expect(fixture.nativeElement.childElementCount).toBe(0);

    await show({ ...PREVIEW, card: null, stamps: 0, reason: 'no_card' });
    expect(fixture.nativeElement.childElementCount).toBe(0);
  });

  it('muestra el avance, que la compra completa la tarjeta y qué gana', async () => {
    await show(PREVIEW);
    expect(text('loyalty-progress')).toBe('7 de 8');
    expect(text('loyalty-message')).toBe('Con esta compra completa su tarjeta');
    expect(text('loyalty-wins')).toContain('Hamburguesa gratis, para la próxima compra');
  });

  it('dice por qué no suma', async () => {
    await show({
      ...PREVIEW, stamps: 0, reason: 'below_minimum',
      reason_facts: { min_purchase: 15000, amount_per_stamp: null, last_stamp_at: null },
    });
    expect(text('loyalty-message')).toBe('No suma: compra menor a $15000');
    expect(text('loyalty-wins')).toBe('');
  });

  it('ofrece usar el premio y, puesto, quitarlo', async () => {
    const used = jasmine.createSpy('used');
    const removed = jasmine.createSpy('removed');
    await show({ ...PREVIEW, rewards: [REWARD] });
    fixture.componentInstance.use.subscribe(used);
    button('Usar premio')!.click();
    expect(used).toHaveBeenCalledOnceWith(REWARD);

    await show({ ...PREVIEW, rewards: [REWARD] }, { appliedCode: 'PREMIO-ABCD2345' });
    fixture.componentInstance.remove.subscribe(removed);
    expect(button('Usar premio')).toBeUndefined();
    button('Quitar premio')!.click();
    expect(removed).toHaveBeenCalledTimes(1);
  });

  it('ofrece el premio de una tarjeta que ya terminó aunque no tenga la de hoy', async () => {
    const used = jasmine.createSpy('used');
    const removed = jasmine.createSpy('removed');
    const ended: LoyaltyPreview = { ...PREVIEW, card: null, stamps: 0, reason: 'no_card', rewards: [REWARD] };
    await show(ended);
    fixture.componentInstance.use.subscribe(used);
    expect(text('loyalty-reward')).toContain('Hamburguesa gratis');
    expect(text('loyalty-progress')).toBe('');
    button('Usar premio')!.click();
    expect(used).toHaveBeenCalledOnceWith(REWARD);

    // En la mesa, puesto queda apartado y ya no viene en la lista: igual se puede quitar.
    await show({ ...ended, rewards: [] }, { appliedCode: 'PREMIO-ABCD2345' });
    fixture.componentInstance.remove.subscribe(removed);
    button('Quitar premio')!.click();
    expect(removed).toHaveBeenCalledTimes(1);

    // El saldo a favor no se usa en la venta: solo, no hay nada que mostrar.
    await show({ ...ended, rewards: [{ ...REWARD, reward_type: 'store_credit', reward_value: 5000 }] });
    expect(fixture.nativeElement.childElementCount).toBe(0);
  });

  it('en una cuenta dividida explica que el premio va antes, y sin permiso no lo ofrece', async () => {
    await show({ ...PREVIEW, rewards: [REWARD] }, { split: true });
    expect(button('Usar premio')).toBeUndefined();
    expect(text('loyalty-reward')).toContain('El premio se aplica antes de dividir la cuenta');

    await show({ ...PREVIEW, rewards: [REWARD] }, { allowUse: false });
    expect(button('Usar premio')).toBeUndefined();
    expect(text('loyalty-reward')).toContain('Hamburguesa gratis');
  });
});
