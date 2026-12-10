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

    it('AJUSTE 2: un clic en mesa sin mesa abre el picker de mesa al instante', () => {
      isRestaurant.set(true);
      fixture.componentRef.setInput('picked', false);
      fixture.detectChanges();

      component.onOptionClick('mesa');
      expect(component.openTablePicker()).toBeTrue();
      // Hasta elegir la mesa, «Mesa» no queda elegida.
      expect(component.picked()).toBeFalse();
      expect(component.selectedKey()).toBe('');
    });

    it('AJUSTE 2: cancelar el picker de mesa deja el paso sin elegir y no avanza', () => {
      isRestaurant.set(true);
      fixture.componentRef.setInput('picked', false);
      fixture.detectChanges();
      const advanced = jasmine.createSpy('advanced');
      component.advanceRequested.subscribe(advanced);

      component.onOptionClick('mesa');
      component.openTablePicker.set(false);

      expect(advanced).not.toHaveBeenCalled();
      expect(component.picked()).toBeFalse();
      expect(component.choice()).toBe('llevar');
    });

    it('rafael-bugs: sin elección del cajero ninguna fila sale marcada', () => {
      fixture.componentRef.setInput('picked', false);
      fixture.detectChanges();
      const checked = fixture.nativeElement.querySelectorAll('[role="radio"][aria-checked="true"]');
      expect(checked.length).toBe(0);

      const advanced = jasmine.createSpy('advanced');
      component.advanceRequested.subscribe(advanced);
      component.onOptionClick('llevar');
      fixture.detectChanges();
      expect(component.picked()).toBeTrue();
      expect(advanced).toHaveBeenCalledTimes(1);
      expect(fixture.nativeElement.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toContain('Para llevar');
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

    it('R2/AJUSTE 2: Mesa abre el picker con el mismo clic; con mesa elegida avanza', () => {
      isRestaurant.set(true);
      fixture.detectChanges();
      const advanced = jasmine.createSpy('advanced');
      component.advanceRequested.subscribe(advanced);

      component.onOptionClick('mesa');
      expect(advanced).not.toHaveBeenCalled();
      expect(component.openTablePicker()).toBeTrue();

      component.onTableSelected({ id: 4, name: 'Mesa 4' } as never);
      expect(advanced).toHaveBeenCalledTimes(1);
      expect(component.choice()).toBe('mesa');
      expect(component.picked()).toBeTrue();
      expect(component.openTablePicker()).toBeFalse();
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

    it('↓ mueve el foco a la opción marcada y el Enter siguiente avanza con ella', async () => {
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
  describe('pos-envio-flujo · paso único (tipo de pedido + método de envío)', () => {
    const methods = [
      { id: 3, name: 'Domicilio propio', type: 'own_fleet', is_active: true },
      { id: 4, name: 'Recoger en tienda', type: 'pickup', is_active: true },
      { id: 5, name: 'Mensajería', type: 'carrier', is_active: true },
      { id: 6, name: 'Inactivo', type: 'own_fleet', is_active: false },
    ];
    const titles = (): string[] =>
      fixture.debugElement
        .queryAll(By.css('.option-row__title'))
        .map((el) => (el.nativeElement as HTMLElement).textContent?.trim() ?? '');
    const unified = (list: unknown[] = methods): void => {
      fixture.componentRef.setInput('unified', true);
      fixture.componentRef.setInput('shippingMethods', list);
      // El shell refleja el método elegido de vuelta en el input.
      component.methodPicked.subscribe((id) => fixture.componentRef.setInput('shippingMethodId', id));
      fixture.detectChanges();
    };

    it('muestra en una sola lista Para llevar, Recoger y un botón por método de domicilio activo', () => {
      unified();
      expect(titles()).toEqual(['Para llevar', 'Recoger en tienda', 'Domicilio propio', 'Mensajería']);
      expect(fixture.nativeElement.textContent).not.toContain('Configurar envíos');
    });

    it('tienda con mesas ve «Para consumir en mesa» primero; sin mesas no', () => {
      isRestaurant.set(true);
      unified();
      expect(titles()[0]).toBe('Para consumir en mesa');
      isRestaurant.set(false);
      fixture.detectChanges();
      expect(titles()).not.toContain('Para consumir en mesa');
    });

    it('sin métodos de envío solo «Para llevar» y el enlace «Configurar envíos»', () => {
      unified([]);
      expect(titles()).toEqual(['Para llevar']);
      const configure = jasmine.createSpy('configure');
      component.configureShipping.subscribe(configure);
      const link = fixture.nativeElement.querySelector('.configure-shipping-link') as HTMLButtonElement;
      expect(link.textContent?.trim()).toBe('Configurar envíos');
      link.click();
      expect(configure).toHaveBeenCalledTimes(1);
    });

    it('P1-4 · cargando: indicador de carga, nunca «Configurar envíos»', () => {
      fixture.componentRef.setInput('methodsStatus', 'loading');
      unified([]);
      expect(fixture.nativeElement.textContent).toContain('Cargando métodos de envío');
      expect(fixture.nativeElement.querySelector('.configure-shipping-link')).toBeNull();
    });

    it('P1-4 · carga fallida: «Reintentar» en lugar de «Configurar envíos»', () => {
      fixture.componentRef.setInput('methodsStatus', 'error');
      unified([]);
      const retry = jasmine.createSpy('retry');
      component.retryMethods.subscribe(retry);
      expect(fixture.nativeElement.textContent).toContain('No se pudieron cargar los métodos de envío');
      expect(fixture.nativeElement.textContent).not.toContain('Configurar envíos');
      const button = fixture.nativeElement.querySelector('[data-testid="pedido-methods-error"] button') as HTMLButtonElement;
      button.click();
      expect(retry).toHaveBeenCalledTimes(1);
    });

    it('«Recoger en tienda» solo aparece con un método pickup activo', () => {
      unified(methods.filter((m) => m.type !== 'pickup'));
      expect(titles()).not.toContain('Recoger en tienda');
    });

    it('clic en un método marca choice=enviar, emite su id y pide avanzar', () => {
      unified();
      const advanced = jasmine.createSpy('advanced');
      const picked = jasmine.createSpy('picked');
      component.advanceRequested.subscribe(advanced);
      component.methodPicked.subscribe(picked);

      (fixture.nativeElement.querySelector('[data-option="m:3"]') as HTMLButtonElement).click();
      fixture.detectChanges();

      expect(component.choice()).toBe('enviar');
      expect(picked).toHaveBeenCalledOnceWith(3);
      expect(advanced).toHaveBeenCalledTimes(1);
      expect(component.selectedKey()).toBe('m:3');
      const checked = fixture.nativeElement.querySelector('[aria-checked="true"] .option-row__title');
      expect(checked.textContent.trim()).toBe('Domicilio propio');
    });

    it('las flechas recorren todas las opciones, incluidos los métodos, sin avanzar', () => {
      unified();
      const advanced = jasmine.createSpy('advanced');
      component.advanceRequested.subscribe(advanced);
      const down = () => {
        component.onKeyDown(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
        fixture.detectChanges();
      };

      down();
      expect(component.selectedKey()).toBe('m:4');
      down();
      expect(component.selectedKey()).toBe('m:3');
      down();
      expect(component.selectedKey()).toBe('m:5');
      down();
      expect(component.selectedKey()).toBe('llevar');
      expect(component.choice()).toBe('llevar');
      expect(advanced).not.toHaveBeenCalled();
    });

    it('sin «unified» conserva exactamente las 3 opciones de siempre (no regresión)', () => {
      isRestaurant.set(true);
      fixture.componentRef.setInput('shippingMethods', methods);
      fixture.detectChanges();
      expect(titles()).toEqual(['Para consumir en mesa', 'Para llevar', 'Domicilio']);
    });
  });
});
