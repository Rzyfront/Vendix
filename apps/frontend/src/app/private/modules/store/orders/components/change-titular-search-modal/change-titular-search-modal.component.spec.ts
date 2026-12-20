import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { Subject, of } from 'rxjs';

import { ChangeTitularSearchModalComponent } from './change-titular-search-modal.component';
import { CustomersService } from '../../../customers/services/customers.service';
import { Customer } from '../../../customers/models/customer.model';

/**
 * QUI-1266 — Como administrador en «Cambiar titular», quiero corregir o volver a
 * buscar un número de documento sin refrescar la página.
 */
describe('ChangeTitularSearchModalComponent — corregir y volver a buscar (QUI-1266)', () => {
  let fixture: ComponentFixture<ChangeTitularSearchModalComponent>;
  let component: ChangeTitularSearchModalComponent;
  let service: jasmine.SpyObj<CustomersService>;

  const ana = {
    id: 1, email: 'ana@test.co', first_name: 'Ana', document_type: 'CC', document_number: '10203040',
  } as Customer;

  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const lookupInput = () =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      'input[placeholder="Ingrese cédula o NIT..."]',
    )!;
  const type = async (value: string) => {
    const el = lookupInput();
    el.value = value;
    el.dispatchEvent(new Event('input'));
    await settle();
  };
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(async () => {
    service = jasmine.createSpyObj<CustomersService>('CustomersService', [
      'getCustomers',
      'lookupByDocument',
      'lookupExternalByDocument',
    ]);
    service.getCustomers.and.returnValue(of({ data: [ana] }) as never);
    service.lookupByDocument.and.returnValue(of(ana));
    service.lookupExternalByDocument.and.returnValue(of({ found: false }));
    TestBed.configureTestingModule({
      imports: [ChangeTitularSearchModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: {} } }),
        { provide: CustomersService, useValue: service },
      ],
    });
    fixture = TestBed.createComponent(ChangeTitularSearchModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('isOpen', true);
    await settle();
  });

  it('al cambiar el número desaparece el resultado anterior, el campo sigue editable y nada se elige solo', async () => {
    const emitted: Customer[] = [];
    component.selected.subscribe((c) => emitted.push(c));
    await type('10203040');
    component.onDocumentLookup();
    await settle();
    expect(text()).toContain('ana@test.co');
    expect(lookupInput().disabled).toBeFalse();
    expect(lookupInput().readOnly).toBeFalse();

    await type('102030');
    expect(text()).not.toContain('ana@test.co');
    expect(emitted).toEqual([]);
  });

  it('una respuesta tardía del número anterior no vuelve a aparecer', async () => {
    const slow = new Subject<Customer | null>();
    service.lookupByDocument.and.returnValues(slow, of(null));
    await type('10203040');
    component.onDocumentLookup();
    await type('99999999');
    component.onDocumentLookup();
    slow.next(ana);

    expect(component.lookupResult()).toBeNull();
    expect(service.lookupExternalByDocument).toHaveBeenCalledOnceWith('99999999');
  });

  it('al reabrir, buscar el mismo número consulta otra vez', async () => {
    component.onSearch('10203040');
    expect(component.searchResults()).toEqual([ana]);
    fixture.componentRef.setInput('isOpen', false);
    await settle();
    expect(component.searchResults()).toEqual([]);

    fixture.componentRef.setInput('isOpen', true);
    await settle();
    component.onSearch('10203040');
    expect(service.getCustomers).toHaveBeenCalledTimes(2);
    expect(component.searchResults()).toEqual([ana]);
  });

  describe('buscador general escribiendo en el campo real', () => {
    const searchInput = () =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>('app-inputsearch input')!;
    const write = (value: string) => {
      searchInput().value = value;
      searchInput().dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    const wait = (ms: number) => {
      jasmine.clock().tick(ms);
      fixture.detectChanges();
    };
    const setOpen = (isOpen: boolean) => {
      fixture.componentRef.setInput('isOpen', isOpen);
      fixture.detectChanges();
    };
    const clickButton = (selector: string) => {
      (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(selector)!.click();
      fixture.detectChanges();
    };
    const chooseResult = () => clickButton('button[aria-label^="Seleccionar"]');

    beforeEach(() => {
      // Igual que las pantallas que lo usan: elegir o cerrar baja `isOpen`.
      component.selected.subscribe(() => fixture.componentRef.setInput('isOpen', false));
      component.closed.subscribe(() => fixture.componentRef.setInput('isOpen', false));
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date(2026, 11, 17));
    });
    afterEach(() => jasmine.clock().uninstall());

    it('tras elegir y reabrir, el campo está vacío y repetir el mismo número consulta otra vez', () => {
      write('10203040');
      wait(300);
      chooseResult();
      expect(searchInput()).toBeNull();

      setOpen(true);
      expect(searchInput().value).toBe('');
      expect(text()).not.toContain('ana@test.co');

      write('10203040');
      wait(300);
      expect(service.getCustomers).toHaveBeenCalledTimes(2);
      expect(text()).toContain('ana@test.co');
    });

    for (const [how, leave] of [
      ['elegir', chooseResult],
      ['cerrar', () => clickButton('button[aria-label="Cerrar modal"]')],
    ] as const) {
      it(`${how} con una búsqueda pendiente la cancela: al reabrir no reaparecen resultados`, () => {
        write('10203040');
        wait(300);
        write('102030401');
        wait(100);
        leave();
        wait(300);
        expect(service.getCustomers).toHaveBeenCalledTimes(1);

        setOpen(true);
        wait(300);
        expect(service.getCustomers).toHaveBeenCalledTimes(1);
        expect(text()).not.toContain('ana@test.co');
      });
    }

    it('cada apertura empieza en «Buscar» con el foco en la ventana, no en el campo', async () => {
      setOpen(false);
      for (let i = 0; i < 2; i++) {
        setOpen(true);
        await Promise.resolve();
        expect(component.currentStep()).toBe('search');
        expect(document.activeElement?.getAttribute('role')).toBe('dialog');
        setOpen(false);
      }
    });

    it('mientras consulta muestra «Buscando clientes…»', () => {
      const slow = new Subject<unknown>();
      service.getCustomers.and.returnValue(slow as never);
      write('10203040');
      wait(300);
      expect(text()).toContain('Buscando clientes…');

      slow.next({ data: [ana] });
      fixture.detectChanges();
      expect(text()).not.toContain('Buscando clientes…');
      expect(text()).toContain('ana@test.co');
    });
  });
});
