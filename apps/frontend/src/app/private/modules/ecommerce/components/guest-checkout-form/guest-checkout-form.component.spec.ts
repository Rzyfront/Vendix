import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { GuestCheckoutFormComponent } from './guest-checkout-form.component';

/** QUI-1227 · S4/S5: datos del invitado dentro del checkout, sin ventana. */
describe('GuestCheckoutFormComponent', () => {
  const render = async (inputs: Record<string, unknown> = {}) => {
    TestBed.configureTestingModule({
      imports: [GuestCheckoutFormComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { currencyCode: signal('COP'), currencySymbol: signal('$'), format: String, loadCurrency: () => undefined },
        },
      ],
    });
    const fixture = TestBed.createComponent(GuestCheckoutFormComponent);
    for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
    await fixture.whenStable();
    return fixture;
  };

  const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ') ?? '';

  it('pide solo nombre y número: vacío no deja seguir y muestra los dos errores', async () => {
    const fixture = await render();
    const cmp = fixture.componentInstance;
    expect(cmp.validate()).toBeFalse();
    await fixture.whenStable();
    expect(text(fixture.nativeElement)).toContain('Escribe tu nombre');
    expect(text(fixture.nativeElement)).toContain('Escribe tu número de celular');
  });

  it('dice cuál dato falta o está mal, y avisa cuando el comprador lo cambia', async () => {
    const fixture = await render();
    const cmp = fixture.componentInstance;
    expect(cmp.pendingMessage()).toBe('Revisa estos datos: Nombre y Número de celular.');
    const edited = jasmine.createSpy('edited');
    cmp.edited.subscribe(edited);
    cmp.form.patchValue({ first_name: 'Ana' });
    expect(edited).toHaveBeenCalled();
    expect(cmp.pendingMessage()).toBe('Escribe tu número de celular.');
    cmp.form.patchValue({ phone: '12' });
    expect(cmp.pendingMessage()).toBe('Escribe un número de celular válido.');
    cmp.form.patchValue({ phone: '3001234567' });
    expect(cmp.pendingMessage()).toBe('');
  });

  it('QUI-1543: un solo campo de nombre; el apellido aparece solo para facturar a una persona', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    const lastName = () => fixture.nativeElement.querySelector('[formcontrolname="last_name"]');
    expect(lastName()).toBeNull();
    cmp.toggleBilling();
    await fixture.whenStable();
    expect(lastName()).not.toBeNull();
    cmp.form.patchValue({ first_name: 'Ana', last_name: 'Gil', phone: '3001234567' });
    cmp.form.controls.person_type.setValue('JURIDICA');
    await fixture.whenStable();
    expect(lastName()).toBeNull();
    expect(cmp.value().last_name).toBeUndefined();
    cmp.toggleBilling();
    expect(cmp.value()).toEqual({ first_name: 'Ana', phone: '3001234567' });
  });

  it('con nombre y número sigue y entrega solo lo escrito', async () => {
    const fixture = await render();
    const cmp = fixture.componentInstance;
    cmp.form.patchValue({ first_name: ' Ana ', phone: '300 123 4567' });
    expect(cmp.validate()).toBeTrue();
    expect(cmp.value()).toEqual({ first_name: 'Ana', phone: '300 123 4567' });
  });

  it('al reservar el correo es obligatorio', async () => {
    const fixture = await render({ requireEmail: true });
    const cmp = fixture.componentInstance;
    cmp.form.patchValue({ first_name: 'Ana', phone: '3001234567' });
    expect(cmp.validate()).toBeFalse();
    expect(cmp.errorFor('email')).toBe('El correo es obligatorio para reservar');
    cmp.form.patchValue({ email: 'ana@example.com' });
    expect(cmp.validate()).toBeTrue();
    expect(cmp.value().email).toBe('ana@example.com');
  });

  it('«Agregar datos de facturación» solo aparece si la tienda factura electrónicamente', async () => {
    const off = await render();
    expect(text(off.nativeElement)).not.toContain('Agregar datos de facturación');
    TestBed.resetTestingModule();
    const on = await render({ invoicingEnabled: true });
    expect(text(on.nativeElement)).toContain('Agregar datos de facturación');
  });

  const button = (root: HTMLElement, label: string) =>
    Array.from(root.querySelectorAll('button')).find((b) => text(b).trim() === label) as HTMLButtonElement;

  it('el despliegue empieza por el tipo de persona, natural por defecto y sin razón social (14A)', async () => {
    const fixture = await render({ invoicingEnabled: true });
    (fixture.nativeElement.querySelector('.guest-form__billing-link') as HTMLButtonElement).click();
    await fixture.whenStable();
    const billing = text(fixture.nativeElement.querySelector('#guest-billing-fields'));
    expect(billing).toContain('Tipo de documento');
    expect(billing).toContain('Número de documento');
    expect(billing).not.toContain('Razón social');
    expect(billing).toContain('Correo para la factura');
    expect(billing.trim().startsWith('Tipo de persona')).toBeTrue();
    expect(button(fixture.nativeElement, 'Persona natural').getAttribute('aria-pressed')).toBe('true');
    expect(button(fixture.nativeElement, 'Persona jurídica').getAttribute('aria-pressed')).toBe('false');
  });

  it('persona jurídica despliega razón social y NIT, obligatorios, sin selector de documento', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    cmp.toggleBilling();
    cmp.form.patchValue({ first_name: 'Ana', phone: '3001234567' });
    await fixture.whenStable();
    button(fixture.nativeElement, 'Persona jurídica').click();
    expect(cmp.validate()).toBeFalse();
    await fixture.whenStable();
    const billing = text(fixture.nativeElement.querySelector('#guest-billing-fields'));
    expect(billing).toContain('NIT de la empresa');
    expect(billing).not.toContain('Tipo de documento');
    expect(billing).toContain('Escribe la razón social de la empresa');
    expect(billing).toContain('Escribe el NIT de la empresa');
    expect(billing).toContain('Escribe el correo donde te llega la factura');
  });

  it('volver a persona natural no envía la razón social ni el NIT que ya no se ven', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    cmp.toggleBilling();
    cmp.form.patchValue({ first_name: 'Ana', phone: '3001234567' });
    cmp.form.controls.person_type.setValue('JURIDICA');
    cmp.form.patchValue({ document_number: '900123456', legal_name: 'ACME SAS' });
    // Elegir la opción ya marcada no borra lo escrito.
    cmp.form.controls.person_type.setValue('JURIDICA');
    expect(cmp.value().legal_name).toBe('ACME SAS');
    cmp.form.controls.person_type.setValue('NATURAL');
    expect(cmp.validate()).toBeTrue();
    expect(cmp.value()).toEqual({ first_name: 'Ana', phone: '3001234567' });
  });

  it('quitar los datos de facturación vuelve a persona natural y no envía nada de la empresa', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    cmp.toggleBilling();
    cmp.form.patchValue({ first_name: 'Ana', phone: '3001234567' });
    cmp.form.controls.person_type.setValue('JURIDICA');
    cmp.form.patchValue({ document_number: '900123456', legal_name: 'ACME SAS', email: 'compras@acme.co' });
    cmp.toggleBilling();
    expect(cmp.validate()).toBeTrue();
    expect(cmp.value()).toEqual({ first_name: 'Ana', phone: '3001234567' });
    cmp.toggleBilling();
    expect(cmp.isCompany()).toBeFalse();
    expect(cmp.form.controls.document_number.value).toBe('');
  });

  it('persona natural con NIT pide apellido, no razón social, y viaja como NATURAL', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    cmp.toggleBilling();
    cmp.form.patchValue({
      first_name: 'Ana', phone: '3001234567', email: 'ana@example.com',
      document_type: 'NIT', document_number: '1020304050',
    });
    expect(cmp.validate()).toBeFalse();
    expect(cmp.errorFor('last_name')).toBe('Escribe tu apellido para la factura');
    expect(cmp.errorFor('legal_name')).toBeUndefined();
    cmp.form.patchValue({ last_name: 'Gil' });
    expect(cmp.validate()).toBeTrue();
    expect(cmp.value()).toEqual({
      first_name: 'Ana', last_name: 'Gil', phone: '3001234567', email: 'ana@example.com',
      document_type: 'NIT', document_number: '1020304050', person_type: 'NATURAL',
    });
  });

  it('sin celular lleva al campo «Número de celular»', async () => {
    const fixture = await render();
    document.body.appendChild(fixture.nativeElement);
    const cmp = fixture.componentInstance;
    cmp.form.patchValue({ first_name: 'Ana' });
    expect(cmp.validate()).toBeFalse();
    cmp.focusFirstError();
    expect(document.activeElement?.closest('[formcontrolname]')?.getAttribute('formcontrolname')).toBe('phone');
    fixture.nativeElement.remove();
  });

  it('con documento pide tipo y correo; la empresa entrega la razón social', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    cmp.toggleBilling();
    cmp.form.patchValue({ first_name: 'Ana', phone: '3001234567', document_number: '900123456' });
    expect(cmp.validate()).toBeFalse();
    expect(cmp.errorFor('document_type')).toBe('Elige el tipo de documento');
    expect(cmp.errorFor('email')).toBe('Escribe el correo donde te llega la factura');
    cmp.form.controls.person_type.setValue('JURIDICA');
    cmp.form.patchValue({ document_number: '900123456', email: 'compras@andina.co', legal_name: 'Comercial Andina SAS' });
    expect(cmp.validate()).toBeTrue();
    expect(cmp.value()).toEqual({
      first_name: 'Ana',
      phone: '3001234567',
      email: 'compras@andina.co',
      document_type: 'NIT',
      document_number: '900123456',
      legal_name: 'Comercial Andina SAS',
      person_type: 'JURIDICA',
    });
  });

  it('empresa sin razón social no deja seguir (la factura saldría a Consumidor Final)', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    cmp.toggleBilling();
    cmp.form.controls.person_type.setValue('JURIDICA');
    cmp.form.patchValue({
      first_name: 'Ana', phone: '3001234567', email: 'compras@andina.co',
      document_number: '900123456',
    });
    expect(cmp.validate()).toBeFalse();
    await fixture.whenStable();
    expect(text(fixture.nativeElement)).toContain('Escribe la razón social de la empresa');
  });

  it('con cédula pide el apellido y no envía la razón social', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    cmp.toggleBilling();
    cmp.form.patchValue({
      first_name: 'Ana', phone: '3001234567', email: 'ana@example.com',
      document_type: 'CC', document_number: '1020304050', legal_name: 'Andina SAS',
    });
    expect(cmp.validate()).toBeFalse();
    expect(cmp.errorFor('last_name')).toBe('Escribe tu apellido para la factura');
    cmp.form.patchValue({ last_name: 'Gil' });
    expect(cmp.validate()).toBeTrue();
    expect(cmp.value()).toEqual({
      first_name: 'Ana',
      last_name: 'Gil',
      phone: '3001234567',
      email: 'ana@example.com',
      document_type: 'CC',
      document_number: '1020304050',
      person_type: 'NATURAL',
    });
  });

  it('sin datos de facturación no envía documento: la venta sale a Consumidor Final', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    cmp.toggleBilling();
    cmp.form.patchValue({ first_name: 'Ana', phone: '3001234567', legal_name: 'Andina', document_type: 'NIT', document_number: '9001' });
    cmp.toggleBilling();
    expect(cmp.validate()).toBeTrue();
    expect(cmp.value()).toEqual({ first_name: 'Ana', phone: '3001234567' });
  });

  it('los tipos salen del catálogo de Vendix: pasaporte es PA y no hay PP', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const values = fixture.componentInstance.documentTypeOptions.map((o) => o.value);
    expect(values).toEqual(['CC', 'CE', 'NIT', 'TI', 'PA']);
    expect(values).not.toContain('PP');
  });

  it('pasaporte envía PA con el número limpio', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    cmp.toggleBilling();
    cmp.form.patchValue({
      first_name: 'Ana', last_name: 'Gil', phone: '3001234567', email: 'ana@example.com',
      document_type: 'PA', document_number: 'ab 123456',
    });
    expect(cmp.validate()).toBeTrue();
    expect(cmp.value()).toEqual(jasmine.objectContaining({ document_type: 'PA', document_number: 'AB123456' }));
  });

  it('valida el número según el tipo: una cédula con letras no deja seguir', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    cmp.toggleBilling();
    cmp.form.patchValue({
      first_name: 'Ana', last_name: 'Gil', phone: '3001234567', email: 'ana@example.com',
      document_type: 'CC', document_number: '10203A',
    });
    expect(cmp.validate()).toBeFalse();
    expect(cmp.errorFor('document_number')).toBe('Escribe un número válido de Cédula de Ciudadanía');
    cmp.form.patchValue({ document_number: '1.020.304.050' });
    expect(cmp.validate()).toBeTrue();
    expect(cmp.value().document_number).toBe('1020304050');
  });

  it('el NIT con su DV escrito con guion se acepta (el servidor separa el DV)', async () => {
    const fixture = await render({ invoicingEnabled: true });
    const cmp = fixture.componentInstance;
    cmp.toggleBilling();
    cmp.form.controls.person_type.setValue('JURIDICA');
    cmp.form.patchValue({
      first_name: 'Ana', phone: '3001234567', email: 'compras@acme.co',
      document_type: 'NIT', document_number: '900.123.456-8', legal_name: 'ACME SAS',
    });
    expect(cmp.validate()).toBeTrue();
    expect(cmp.value().document_number).toBe('900123456-8');
  });

  it('avisa el número escrito, que es el teléfono de la entrega', async () => {
    const fixture = await render();
    const seen: string[] = [];
    fixture.componentInstance.phoneChange.subscribe((p) => seen.push(p));
    fixture.componentInstance.form.controls.phone.setValue('3001234567');
    expect(seen).toEqual(['3001234567']);
  });
});
