import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { NO_ERRORS_SCHEMA, signal, WritableSignal } from '@angular/core';

import { PosEntregaStepComponent } from './pos-entrega-step.component';
import { PosRestaurantIntegrationService } from '../../../services/pos-restaurant-integration.service';

describe('PosEntregaStepComponent', () => {
  let fixture: ComponentFixture<PosEntregaStepComponent>;
  let component: PosEntregaStepComponent;
  let isRestaurant: WritableSignal<boolean>;
  let session: WritableSignal<unknown>;

  beforeEach(async () => {
    isRestaurant = signal(false);
    session = signal(null);

    const integrationMock = {
      isRestaurantMode: () => isRestaurant(),
      currentTableSession: () => session(),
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
  describe('la mesa elegida, dentro de su tarjeta', () => {
    const el = (): HTMLElement => fixture.nativeElement;
    const card = (): HTMLElement => el().querySelector('.option-card')!;
    const change = (): HTMLButtonElement | null => el().querySelector('.change-table');
    const picker = () => fixture.debugElement.query(By.css('app-pos-open-table-modal'));
    const choose = (id: number, name: string, zone: string | null = 'Sala'): void => {
      component.onTableSelected({ id, name, zone } as never);
      fixture.detectChanges();
    };

    beforeEach(() => {
      isRestaurant.set(true);
      fixture.componentRef.setInput('picked', false);
      fixture.detectChanges();
    });

    it('sin mesa, la tarjeta es un solo botón y tocarla abre el selector', () => {
      expect(change()).toBeNull();
      card().querySelector<HTMLButtonElement>('[role="radio"]')!.click();
      fixture.detectChanges();
      expect(component.openTablePicker()).toBeTrue();
      expect(el().textContent).not.toContain('Elegir mesa');
    });

    it('muestra «Mesa 7 · Sala» y «Cambiar mesa», sin pastilla ni botón de abajo', () => {
      choose(7, '7');
      expect(card().querySelector('.option-row__table')!.textContent).toBe('Mesa 7 · Sala');
      expect(change()!.textContent!.trim()).toBe('Cambiar mesa');
      expect(change()!.getAttribute('aria-label')).toBe('Cambiar mesa. Ahora: Mesa 7 · Sala');
      expect(el().querySelector('.table-pill, .choose-table-btn')).toBeNull();
      expect(el().textContent).not.toContain('Elegir mesa');
      expect(el().querySelector('button button')).toBeNull();
      expect(change()!.tabIndex).toBe(0);
    });

    it('«Cambiar mesa» abre el selector con la actual marcada; cancelar la deja y elegir otra la cambia', () => {
      choose(7, 'Mesa 7');
      const advanced = jasmine.createSpy('advanced');
      component.advanceRequested.subscribe(advanced);
      change()!.click();
      fixture.detectChanges();
      expect(component.openTablePicker()).toBeTrue();
      expect(component.currentTableId()).toBe(7);
      expect(advanced).not.toHaveBeenCalled();

      picker().triggerEventHandler('isOpenChange', false);
      fixture.detectChanges();
      expect(component.checkoutTableId()).toBe(7);

      change()!.click();
      choose(9, 'Mesa 9', 'Terraza');
      expect(component.checkoutTableId()).toBe(9);
      expect(card().querySelector('.option-row__table')!.textContent).toBe('Mesa 9 · Terraza');
      expect(advanced).toHaveBeenCalledTimes(1);
    });

    it('con mesa, tocar la tarjeta sigue adelante sin volver a preguntar', () => {
      choose(7, 'Mesa 7');
      const advanced = jasmine.createSpy('advanced');
      component.advanceRequested.subscribe(advanced);
      card().querySelector<HTMLButtonElement>('[role="radio"]')!.click();
      expect(advanced).toHaveBeenCalledTimes(1);
      expect(component.openTablePicker()).toBeFalse();
    });

    it('«Para llevar» y domicilio sueltan la mesa', () => {
      for (const other of ['llevar', 'enviar'] as const) {
        choose(7, 'Mesa 7');
        component.onOptionClick(other);
        fixture.detectChanges();
        expect(component.checkoutTableId()).toBeNull();
        expect(component.pickedTable()).toBeNull();
        expect(change()).toBeNull();
      }
    });

    it('al elegir una mesa cuya cuenta ya no es la recordada, la da por vencida; la propia no', () => {
      session.set({ id: 50, table_id: 7 });
      const pick = (id: number, active_session: unknown): void =>
        component.onTableSelected({ id, name: `Mesa ${id}`, zone: null, active_session } as never);
      pick(7, null);
      expect(component.staleSessionId()).toBe(50);
      pick(7, { id: 50 });
      expect(component.staleSessionId()).toBeNull();
      pick(9, null);
      expect(component.staleSessionId()).toBeNull();
    });

    describe('orden guardada en edición: la mesa se ve, pero no se cambia', () => {
      beforeEach(() => {
        fixture.componentRef.setInput('tableLocked', true);
        fixture.componentRef.setInput('picked', true);
        component.choice.set('mesa');
      });

      it('con mesa, la muestra sin «Cambiar mesa» y tocar la tarjeta sigue adelante', () => {
        session.set({ id: 50, table_id: 15, table: { id: 15, name: '15', zone: null } });
        fixture.componentRef.setInput('tableId', 15);
        fixture.detectChanges();
        expect(card().querySelector('.option-row__table')!.textContent).toBe('Mesa 15');
        expect(change()).toBeNull();
        const advanced = jasmine.createSpy('advanced');
        component.advanceRequested.subscribe(advanced);
        card().querySelector<HTMLButtonElement>('[role="radio"]')!.click();
        expect(advanced).toHaveBeenCalledTimes(1);
        expect(component.openTablePicker()).toBeFalse();
        component.onTableSelected({ id: 22, name: 'Mesa 22', zone: null } as never);
        expect(component.checkoutTableId()).toBe(15);
      });

      it('sin mesa, no abre el selector ni bloquea el paso', () => {
        fixture.detectChanges();
        expect(card().textContent).toContain('Esta orden no tiene mesa asignada');
        expect(component.needsTable()).toBeFalse();
        const advanced = jasmine.createSpy('advanced');
        component.advanceRequested.subscribe(advanced);
        card().querySelector<HTMLButtonElement>('[role="radio"]')!.click();
        expect(advanced).toHaveBeenCalledTimes(1);
        expect(component.openTablePicker()).toBeFalse();
      });
    });

    it('las flechas en «Cambiar mesa» no sueltan la mesa ni llegan al cobro', () => {
      choose(7, 'Mesa 7');
      const outside = jasmine.createSpy('cobro');
      document.body.appendChild(el());
      document.addEventListener('keydown', outside);
      change()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      document.removeEventListener('keydown', outside);
      expect(component.checkoutTableId()).toBe(7);
      expect(outside).not.toHaveBeenCalled();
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
