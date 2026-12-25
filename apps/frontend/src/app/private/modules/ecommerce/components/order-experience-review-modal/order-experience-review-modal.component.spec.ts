import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { OrderReviewsService } from '../../services/order-reviews.service';
import { OrderExperienceReviewModalComponent } from './order-experience-review-modal.component';

describe('OrderExperienceReviewModalComponent — opciones rápidas y estrellas', () => {
  let fixture: ComponentFixture<OrderExperienceReviewModalComponent>;
  let cmp: OrderExperienceReviewModalComponent;
  const createByToken = jasmine.createSpy('createByToken');

  beforeEach(async () => {
    createByToken.calls.reset();
    createByToken.and.returnValue(of({ id: 1 }));
    TestBed.configureTestingModule({
      imports: [OrderExperienceReviewModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: OrderReviewsService, useValue: { createByToken } },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
      ],
    });
    TestBed.overrideComponent(OrderExperienceReviewModalComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    fixture = TestBed.createComponent(OrderExperienceReviewModalComponent);
    fixture.componentRef.setInput('token', 'abc');
    cmp = fixture.componentInstance;
    await fixture.whenStable();
  });

  const root = () => fixture.nativeElement as HTMLElement;
  const chips = () => Array.from(root().querySelectorAll<HTMLButtonElement>('.chip'));
  const tap = async (button: HTMLButtonElement) => {
    button.click();
    await fixture.whenStable();
  };
  const star = (n: number) => root().querySelectorAll<HTMLButtonElement>('.star-btn')[n - 1];

  it('la opción elegida usa la letra calculada sobre el color de marca', async () => {
    root().style.setProperty('--color-primary', '#facc15');
    root().style.setProperty('--color-text-on-primary', '#0f172a');
    await tap(chips()[0]);

    expect(getComputedStyle(chips()[0]).color).toBe('rgb(15, 23, 42)');
  });

  it('ordena las opciones de difícil a súper fácil', () => {
    expect(chips().map((c) => c.textContent?.trim())).toEqual([
      'Fue difícil comprar',
      'Todo bien, normal',
      '¡Fue súper fácil!',
    ]);
  });

  it('sugiere 2, 4 y 5 estrellas, y quitar la opción quita la sugerencia', async () => {
    const [difficult, normal, easy] = chips();
    await tap(difficult);
    expect(cmp.rating()).toBe(2);
    await tap(normal);
    expect(cmp.rating()).toBe(4);
    await tap(easy);
    expect(cmp.rating()).toBe(5);
    await tap(easy);
    expect(cmp.rating()).toBe(0);
  });

  it('con estrellas elegidas a mano, antes o después, las opciones no las cambian', async () => {
    const [difficult, , easy] = chips();
    await tap(easy);
    await tap(star(3));
    await tap(difficult);
    expect(cmp.rating()).toBe(3);
    await tap(difficult);
    expect(cmp.rating()).toBe(3);
  });

  it('el comentario sugerido sigue a la opción y respeta el que escribió el cliente', async () => {
    const [difficult, normal, easy] = chips();
    await tap(easy);
    await tap(difficult);
    expect(cmp.commentControl.value).toBe('Fue difícil comprar');
    cmp.commentControl.setValue('Tardó la entrega');
    await tap(normal);
    expect(cmp.commentControl.value).toBe('Tardó la entrega');
  });

  it('envía lo que ve el cliente y vuelve a sugerir en la siguiente calificación', async () => {
    await tap(star(1));
    await tap(chips()[2]);
    cmp.submit();
    expect(createByToken.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({ rating: 1, quick_tag: 'very_easy' }),
    );
    await tap(chips()[1]);
    expect(cmp.rating()).toBe(4);
  });
});
