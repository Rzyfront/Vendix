import { provideZonelessChangeDetection } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components';
import { LoyaltyService, type LoyaltyCard, type LoyaltyCardDetail } from '../services/loyalty.service';
import { LoyaltyCardsComponent } from './loyalty-cards.component';

const CARD: LoyaltyCard = {
  id: 4, status: 'active', customer_name: 'Laura Gómez', phone: '••• 0000', stamps: 2, stamps_required: 8, rewards: 0,
  last_earned_at: null, enrolled_at: '2027-07-01T15:00:00Z', enrolled_store: 'La Brasa',
};
const DETAIL: LoyaltyCardDetail = {
  ...CARD, ledger_truncated: false, voidable_rewards: 0, reward_history: [],
  ledger: [
    {
      id: '1', kind: 'purchase', stamps: 2, store: 'La Brasa', source_type: 'order', source_number: 'ORD-7',
      reason: null, actor: null, created_at: '2027-07-02T15:00:00Z',
    },
  ],
};
const REASON = 'No se sumó la compra de ayer';

describe('Marketing › Fidelidad · Clientes (QUI-1492)', () => {
  let api: jasmine.SpyObj<LoyaltyService>;
  let fixture: ComponentFixture<LoyaltyCardsComponent>;
  let page: LoyaltyCardsComponent;

  async function mount(detail = DETAIL, permissions = ['store:loyalty:adjust']) {
    api = jasmine.createSpyObj<LoyaltyService>('LoyaltyService', ['cards', 'card', 'adjust']);
    api.cards.and.returnValue(of({ cards: [CARD], total: 1 }));
    api.card.and.returnValue(of(detail));
    TestBed.configureTestingModule({
      imports: [LoyaltyCardsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: LoyaltyService, useValue: api },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: AuthFacade, useValue: { hasPermission: (name: string) => permissions.includes(name) } },
      ],
    });
    fixture = TestBed.createComponent(LoyaltyCardsComponent);
    fixture.componentRef.setInput('timezone', 'America/Bogota');
    page = fixture.componentInstance;
    await fixture.whenStable();
    page.open(CARD);
    await fixture.whenStable();
  }
  const write = (stamps: number, reason = REASON) => {
    page.stampsControl.setValue(stamps);
    page.reasonControl.setValue(reason);
  };

  it('muestra el avance y el libro con la compra de donde salió', async () => {
    await mount();
    expect(fixture.nativeElement.textContent).toContain('2 de 8');
    expect(document.body.textContent).toContain('Compra · ORD-7');
  });

  it('corregir exige cambio y motivo de 10 letras', async () => {
    await mount();
    write(1, 'corto     ');
    expect(page.ready()).toBeFalse();
    page.adjust();
    expect(api.adjust).not.toHaveBeenCalled();
    write(1);
    expect(page.ready()).toBeTrue();
  });

  it('un motivo de más de 200 letras lo dice en el campo y no deja guardar', async () => {
    await mount();
    write(1, 'a'.repeat(203));
    await fixture.whenStable();
    expect(document.body.textContent).toContain('Máximo 200 letras: sobran 3.');
    expect(page.ready()).toBeFalse();
    write(1, `${'a'.repeat(200)}  `);
    expect(page.ready()).toBeTrue();
  });

  it('reintentar la misma corrección usa la misma llave; otra corrección, otra', async () => {
    await mount();
    api.adjust.and.returnValue(throwError(() => new Error('red')));
    write(1);
    page.adjust();
    page.adjust();
    write(2);
    page.adjust();
    const keys = api.adjust.calls.allArgs().map(([, { idempotency_key }]) => idempotency_key);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('dice qué va a pasar antes de guardar', async () => {
    await mount({ ...DETAIL, stamps: 6 });
    write(2);
    expect(page.consequence()).toContain('completa la tarjeta');
    write(1);
    expect(page.consequence()).toBeNull();
  });

  it('quitar más de lo que hay solo se puede si hay un premio que anular', async () => {
    await mount();
    write(-3);
    expect(page.consequence()).toBe('La tarjeta no tiene tantos sellos para quitar.');
    expect(page.ready()).toBeFalse();
    // Apartado en una cuenta: se ve, pero ya no se anula.
    page.detail.set({ ...DETAIL, rewards: 1 });
    expect(page.ready()).toBeFalse();
    page.detail.set({ ...DETAIL, rewards: 1, voidable_rewards: 1 });
    expect(page.consequence()).toContain('se anulará un premio');
    expect(page.ready()).toBeTrue();
  });

  it('las tarjetas de un programa anterior tienen su filtro solo cuando existen', async () => {
    await mount();
    expect(page.filters().map(({ value }) => value)).not.toContain('past');
    fixture.componentRef.setInput('hasPast', true);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('Tarjeta anterior');
    page.choose('past');
    expect(api.cards.calls.mostRecent().args).toEqual([1, 20, 'past', '']);
  });

  it('sin permiso de corregir se ve el libro, no el formulario', async () => {
    await mount(DETAIL, []);
    expect(document.body.textContent).toContain('Compra · ORD-7');
    expect(document.getElementById('loyalty-adjust')).toBeNull();
  });

  it('si la búsqueda falla lo dice, y busca desde la primera página', async () => {
    await mount();
    api.cards.and.returnValue(throwError(() => new Error('red')));
    page.find('laura');
    expect(page.error()).not.toBe('');
    expect(api.cards.calls.mostRecent().args).toEqual([1, 20, 'all', 'laura']);
  });
});
