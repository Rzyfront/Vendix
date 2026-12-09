import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { NO_ERRORS_SCHEMA, signal, WritableSignal } from '@angular/core';

import { PosEntregaStepComponent } from './pos-entrega-step.component';
import { PosRestaurantIntegrationService } from '../../../services/pos-restaurant-integration.service';

describe('PosEntregaStepComponent', () => {
  let fixture: ComponentFixture<PosEntregaStepComponent>;
  let component: PosEntregaStepComponent;
  let isRestaurant: WritableSignal<boolean>;

  beforeEach(async () => {
    isRestaurant = signal(false);

    const integrationMock = {
      isRestaurantMode: () => isRestaurant(),
      currentTableSession: () => null,
      hasOpenTableSession: () => false,
    };

    await TestBed.configureTestingModule({
      imports: [PosEntregaStepComponent],
      providers: [
        {
          provide: PosRestaurantIntegrationService,
          useValue: integrationMock,
        },
      ],
    });
    TestBed.overrideComponent(PosEntregaStepComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    await TestBed.compileComponents();

    fixture = TestBed.createComponent(PosEntregaStepComponent);
    component = fixture.componentInstance;
  });

  describe('render Entrega', () => {
    it('muestra 2 opciones en tienda no-restaurante (Para llevar y Enviar)', () => {
      isRestaurant.set(false);
      fixture.detectChanges();

      const options = fixture.debugElement.queryAll(By.css('.option-row'));
      expect(options.length).toBe(2);
      expect(component.availableChoices()).toEqual(['llevar', 'enviar']);
    });

    it('muestra 3 opciones en tienda restaurante (Mesa, Para llevar y Enviar)', () => {
      isRestaurant.set(true);
      fixture.detectChanges();

      const options = fixture.debugElement.queryAll(By.css('.option-row'));
      expect(options.length).toBe(3);
      expect(component.availableChoices()).toEqual(['mesa', 'llevar', 'enviar']);
      expect(fixture.nativeElement.querySelector('[role="radiogroup"]').getAttribute('aria-label')).toBe('Pedido');
      expect(options.map((option) => option.nativeElement.querySelector('.option-row__title')?.textContent?.trim()))
        .toEqual(['Para consumir en mesa', 'Para llevar', 'Domicilio']);
    });

    it('re-seleccionar opción mesa sin mesa abre el picker de mesa', () => {
      isRestaurant.set(true);
      fixture.detectChanges();

      component.onOptionClick('mesa');
      expect(component.choice()).toBe('mesa');
      expect(component.needsTable()).toBeTrue();

      // Re-click on already selected mesa
      component.onOptionClick('mesa');
      expect(component.openTablePicker()).toBeTrue();
    });

    it('R2: un solo clic en Para llevar o Domicilio elige y pide avanzar', () => {
      component.choice.set('enviar');
      const advanced = jasmine.createSpy('advanced');
      component.advanceRequested.subscribe(advanced);

      component.onOptionClick('llevar');
      expect(component.choice()).toBe('llevar');
      expect(advanced).toHaveBeenCalledTimes(1);

      component.onOptionClick('enviar');
      expect(component.choice()).toBe('enviar');
      expect(advanced).toHaveBeenCalledTimes(2);
    });

    it('R2: Mesa espera la mesa; con mesa elegida en el picker avanza', () => {
      isRestaurant.set(true);
      fixture.detectChanges();
      const advanced = jasmine.createSpy('advanced');
      component.advanceRequested.subscribe(advanced);

      component.onOptionClick('mesa');
      expect(advanced).not.toHaveBeenCalled();
      expect(component.openTablePicker()).toBeFalse();

      component.onTableSelected({ id: 4, name: 'Mesa 4' } as never);
      expect(advanced).toHaveBeenCalledTimes(1);
    });

    it('R2: Mesa con mesa ya asignada avanza en el primer clic', () => {
      isRestaurant.set(true);
      fixture.componentRef.setInput('tableId', 7);
      fixture.detectChanges();
      const advanced = jasmine.createSpy('advanced');
      component.advanceRequested.subscribe(advanced);

      component.onOptionClick('mesa');

      expect(advanced).toHaveBeenCalledTimes(1);
    });

    it('las flechas cambian la opción sin avanzar', () => {
      const advanced = jasmine.createSpy('advanced');
      component.advanceRequested.subscribe(advanced);

      component.onKeyDown(new KeyboardEvent('keydown', { key: 'ArrowDown' }));

      expect(component.choice()).toBe('enviar');
      expect(advanced).not.toHaveBeenCalled();
    });

    it('H2: ↓ mueve el foco a la opción marcada y el Enter siguiente avanza con ella', async () => {
      fixture.detectChanges();
      const advanced = jasmine.createSpy('advanced');
      component.advanceRequested.subscribe(advanced);
      const radios = (): HTMLButtonElement[] =>
        Array.from(fixture.nativeElement.querySelectorAll('[role="radio"]'));
      const llevar = radios().find((b) => b.getAttribute('aria-checked') === 'true')!;
      llevar.focus();

      llevar.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      fixture.detectChanges();
      await fixture.whenStable();

      const focused = document.activeElement as HTMLButtonElement;
      expect(focused.getAttribute('aria-checked')).toBe('true');
      expect(component.choice()).toBe('enviar');
      focused.click(); // what Enter does on the focused radio
      expect(component.choice()).toBe('enviar');
      expect(advanced).toHaveBeenCalledTimes(1);
    });

    it('R1: mientras se programa no ofrece Mesa', () => {
      isRestaurant.set(true);
      fixture.componentRef.setInput('allowTable', false);
      fixture.detectChanges();

      expect(component.availableChoices()).toEqual(['llevar', 'enviar']);
      expect(fixture.debugElement.queryAll(By.css('.option-row')).length).toBe(2);
    });
  });
});
