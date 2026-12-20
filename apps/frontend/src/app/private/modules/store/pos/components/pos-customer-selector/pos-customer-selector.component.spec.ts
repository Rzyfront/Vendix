import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { of } from 'rxjs';

import { PosCustomerSelectorComponent } from './pos-customer-selector.component';
import { PosCustomerService } from '../../services/pos-customer.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { PosCustomer, PosCustomerAddress } from '../../models/customer.model';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';

describe('PosCustomerSelectorComponent — una línea por establecimiento', () => {
  let fixture: ComponentFixture<PosCustomerSelectorComponent>;
  let component: PosCustomerSelectorComponent;
  let service: jasmine.SpyObj<PosCustomerService>;

  const sede = (id: number, label: string | null, is_primary = false): PosCustomerAddress => ({
    id,
    label,
    address_line1: `Calle ${id}`,
    city: 'Bogotá',
    country_code: 'CO',
    type: 'shipping',
    is_primary,
  });
  const customer = (id: number, name: string, addresses: PosCustomerAddress[]): PosCustomer => ({
    id,
    email: `c${id}@test.co`,
    first_name: name,
    document_type: 'NIT',
    document_number: `900${id}`,
    addresses,
    created_at: new Date(),
    updated_at: new Date(),
  });
  const acme = customer(1, 'ACME', [sede(10, 'Sede Norte', true), sede(11, 'Sede Sur')]);
  const juan = customer(2, 'Juan', [sede(20, 'Casa', true)]);
  const ana = customer(3, 'Ana', []);
  const luis = customer(4, 'Luis', []);

  let enterPicks = false;
  const mount = (split: boolean, results: PosCustomer[]) => {
    service.searchCustomers.and.returnValue(
      of({ data: results, total: results.length, page: 1, limit: 10, totalPages: 1 }),
    );
    fixture = TestBed.createComponent(PosCustomerSelectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('splitByEstablishment', split);
    fixture.componentRef.setInput('enterPicksHighlighted', enterPicks);
    fixture.componentRef.setInput('initialView', 'search');
    fixture.detectChanges();
    component.onSearch('ac');
    fixture.detectChanges();
  };
  const rowButtons = (): HTMLButtonElement[] =>
    Array.from(fixture.nativeElement.querySelectorAll('button.customer-result'));

  beforeEach(() => {
    service = jasmine.createSpyObj<PosCustomerService>('PosCustomerService', [
      'searchCustomers',
      'topCustomers',
      'resolveCustomer',
    ]);
    service.topCustomers.and.returnValue(of([]));
    TestBed.configureTestingModule({
      imports: [PosCustomerSelectorComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PosCustomerService, useValue: service },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']),
        },
      ],
    });
  });

  it('divide al cliente con 2+ sedes en una línea por sede y deja igual al de 0/1', () => {
    mount(true, [acme, juan]);

    expect(component.resultRows().map((r) => r.key)).toEqual(['1-10', '1-11', '2']);
    const rows = rowButtons();
    expect(rows.length).toBe(3);
    expect(rows[0].textContent).toContain('ACME');
    expect(rows[0].textContent).toContain('Sede Norte');
    expect(rows[0].textContent).toContain('Principal');
    expect(rows[1].textContent).toContain('Sede Sur');
    expect(rows[2].querySelector('.result-establishment')).toBeNull();
  });

  it('elegir una línea de sede emite el cliente con preferred_address_id', () => {
    mount(true, [acme, juan]);
    const emitted: PosCustomer[] = [];
    component.customerSelected.subscribe((c) => emitted.push(c));

    rowButtons()[1].click();
    expect(emitted.length).toBe(1);
    expect(emitted[0].id).toBe(1);
    expect(emitted[0].preferred_address_id).toBe(11);
  });

  it('elegir un cliente sin sedes divididas lo emite tal cual (sin preferred_address_id)', () => {
    mount(true, [acme, juan]);
    const emitted: PosCustomer[] = [];
    component.customerSelected.subscribe((c) => emitted.push(c));

    rowButtons()[2].click();
    expect(emitted[0]).toBe(juan);
    expect(emitted[0].preferred_address_id).toBeUndefined();
  });

  it('sin sedes divididas conserva el tope de 3 clientes y el aviso de "más"', () => {
    mount(true, [ana, juan, luis, customer(5, 'Eva', [])]);
    expect(component.resultRows().length).toBe(3);
    expect(component.resultsOverflow()).toBe(1);
  });

  it('con sedes divididas sube el tope a 5 líneas y cuenta las líneas restantes', () => {
    const big = customer(6, 'Big', [1, 2, 3, 4, 5, 6].map((n) => sede(60 + n, `Sede ${n}`)));
    mount(true, [big]);
    expect(component.resultRows().length).toBe(5);
    expect(component.resultsOverflow()).toBe(1);
  });

  it('sin el opt-in (hospitalidad/mesas) sigue siendo una línea por cliente', () => {
    mount(false, [acme, juan]);
    expect(component.resultRows().map((r) => r.key)).toEqual(['1', '2']);
    expect(fixture.nativeElement.querySelector('.result-establishment')).toBeNull();
  });

  it('Rafael 15:21 (4): la línea con dirección antepone su etiqueta; sin etiqueta queda como antes', () => {
    const casa: PosCustomerAddress = {
      ...sede(30, 'Casa', true),
      address_line1: 'Carrera 35 con Calle 14h',
      city: 'Riohacha',
    };
    const sinNombre: PosCustomerAddress = { ...sede(31, null), address_line1: 'Calle 2 # 7-15', city: 'Riohacha' };
    mount(true, [customer(7, 'Rosa', [casa, sinNombre])]);

    const texts = rowButtons().map((b) =>
      (b.querySelector('.result-establishment-text')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
    );
    expect(texts).toEqual(['Casa · Carrera 35 con Calle 14h, Riohacha', 'Calle 2 # 7-15, Riohacha']);
  });

  it('4b: «Volver» del buscador avisa al anfitrión (searchDismissed) y vuelve al resumen', () => {
    mount(true, []);
    const dismissed = jasmine.createSpy('dismissed');
    component.searchDismissed.subscribe(dismissed);

    (fixture.nativeElement.querySelector('.back-btn') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(dismissed).toHaveBeenCalledTimes(1);
    expect(component.view()).toBe('overview');
  });

  it('la tarjeta del cliente elegido muestra la sede elegida', () => {
    mount(true, []);
    fixture.componentRef.setInput('selectedCustomer', { ...acme, preferred_address_id: 11 });
    component.back();
    fixture.detectChanges();
    const card = fixture.nativeElement.querySelector('.selected-customer') as HTMLElement;
    expect(card.textContent).toContain('Sede Sur · Calle 11, Bogotá');
  });

  it('sin el atajo (edición de orden y otros módulos) Enter solo busca: no resalta ni elige', () => {
    mount(true, [acme, juan]);
    const emitted: PosCustomer[] = [];
    component.customerSelected.subscribe((c) => emitted.push(c));
    expect(rowButtons()[0].classList).not.toContain('customer-result--active');
    const calls = service.searchCustomers.calls.count();
    const inputEl = fixture.nativeElement.querySelector('app-inputsearch input') as HTMLInputElement;
    inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    inputEl.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true }));
    fixture.detectChanges();
    expect(emitted.length).toBe(0);
    expect(service.searchCustomers.calls.count()).toBe(calls + 1);
  });

  describe('ADENDA 6 · teclado del buscador', () => {
    beforeEach(() => (enterPicks = true));
    afterEach(() => (enterPicks = false));
    const input = (): HTMLInputElement =>
      fixture.nativeElement.querySelector('app-inputsearch input') as HTMLInputElement;
    const press = (key: string, init: KeyboardEventInit = {}): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
      input().dispatchEvent(event);
      fixture.detectChanges();
      return event;
    };
    const typed = (value: string): void => {
      input().value = value;
    };

    it('Enter elige la primera línea resaltada (con su sede) y no deja pasar la tecla', () => {
      mount(true, [acme, juan]);
      typed('ac');
      const emitted: PosCustomer[] = [];
      component.customerSelected.subscribe((c) => emitted.push(c));

      expect(rowButtons()[0].classList).toContain('customer-result--active');
      const event = press('Enter');
      expect(event.defaultPrevented).toBeTrue();
      expect(emitted.length).toBe(1);
      expect(emitted[0].preferred_address_id).toBe(10);
    });

    it('↓/↑ mueven el resaltado y Enter elige esa línea', () => {
      mount(true, [acme, juan]);
      typed('ac');
      const emitted: PosCustomer[] = [];
      component.customerSelected.subscribe((c) => emitted.push(c));

      press('ArrowDown');
      press('ArrowDown');
      press('ArrowDown'); // tope: se queda en la última
      expect(rowButtons()[2].classList).toContain('customer-result--active');
      press('ArrowUp');
      expect(rowButtons()[1].classList).toContain('customer-result--active');
      press('Enter');
      expect(emitted.length).toBe(1);
      expect(emitted[0].preferred_address_id).toBe(11);
    });

    it('sin resultados Enter no elige a nadie', () => {
      mount(true, []);
      typed('ac');
      const emitted: PosCustomer[] = [];
      component.customerSelected.subscribe((c) => emitted.push(c));
      press('Enter');
      expect(emitted.length).toBe(0);
    });

    it('Enter sostenido (repeat) no elige dos veces', () => {
      mount(true, [acme, juan]);
      typed('ac');
      const emitted: PosCustomer[] = [];
      component.customerSelected.subscribe((c) => emitted.push(c));
      press('Enter', { repeat: true });
      expect(emitted.length).toBe(0);
      const el = input(); // tras elegir, el buscador se cierra: el resto del Enter sostenido cae en él
      press('Enter');
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true }));
      expect(emitted.length).toBe(1);
    });

    it('si el texto cambió y la búsqueda no corrió, Enter busca sin elegir; el siguiente Enter elige', () => {
      mount(true, [acme, juan]);
      const emitted: PosCustomer[] = [];
      component.customerSelected.subscribe((c) => emitted.push(c));
      service.searchCustomers.and.returnValue(
        of({ data: [juan], total: 1, page: 1, limit: 10, totalPages: 1 }),
      );
      typed('juan');
      press('Enter');
      expect(emitted.length).toBe(0);
      expect(service.searchCustomers).toHaveBeenCalledWith(jasmine.objectContaining({ query: 'juan' }));
      press('Enter');
      expect(emitted.length).toBe(1);
      expect(emitted[0].id).toBe(2);
    });
  });

  // QUI-1217 H2 — el alta al cobrar en el POS también pide los permisos.
  describe('permisos del cliente al crear desde el cobro', () => {
    beforeEach(() => TestBed.overrideProvider(CurrencyFormatService, { useValue: {} }));

    const resolved = () => {
      service.resolveCustomer.and.returnValue(
        of({ customer: ana, was_created: true, was_updated: false, matched_by: null, document_conflict: false }),
      );
      fixture = TestBed.createComponent(PosCustomerSelectorComponent);
      component = fixture.componentInstance;
      fixture.componentRef.setInput('initialView', 'search');
      fixture.detectChanges();
      component.activeTab.set('create');
      fixture.detectChanges();
      component.form.patchValue({ firstName: 'Ana', email: 'ana@test.co' });
    };

    it('muestra los dos permisos encendidos en el formulario de alta', () => {
      resolved();
      const labels = Array.from(
        fixture.nativeElement.querySelectorAll('app-setting-toggle') as NodeListOf<HTMLElement>,
      ).map((el) => el.textContent ?? '');
      expect(labels.some((t) => t.includes('Permiso para comunicarnos contigo'))).toBeTrue();
      expect(labels.some((t) => t.includes('Publicidad inteligente a tu medida'))).toBeTrue();
      expect(component.form.controls['contact_consent'].value).toBeTrue();
    });

    it('sin tocarlos no envía permisos (el cliente queda «sin dato», decisión 7C)', () => {
      resolved();
      component.resolveIfNeeded().subscribe();
      const request = service.resolveCustomer.calls.mostRecent().args[0];
      expect('contact_consent' in request).toBeFalse();
      expect('smart_ads_consent' in request).toBeFalse();
      expect('consent_source' in request).toBeFalse();
    });

    it('si el cajero apaga «comunicarnos contigo» envía solo ese permiso con origen pos y lo reinicia', () => {
      resolved();
      const contact = component.form.controls['contact_consent'];
      contact.setValue(false);
      contact.markAsDirty();
      component.resolveIfNeeded().subscribe();
      const request = service.resolveCustomer.calls.mostRecent().args[0];
      expect(request.contact_consent).toBeFalse();
      expect('smart_ads_consent' in request).toBeFalse();
      expect(request.consent_source).toBe('pos');
      expect(contact.value).toBeTrue();
      expect(contact.dirty).toBeFalse();
    });
  });
});
