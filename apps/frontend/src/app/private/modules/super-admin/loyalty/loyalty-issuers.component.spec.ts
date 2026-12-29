import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { DialogService, ToastService } from '../../../../shared/components';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { OrganizationsLookupService } from '../stores/services/organizations-lookup.service';
import { LoyaltyAdminService, type LoyaltyIssuer } from './loyalty-admin.service';
import { LoyaltyIssuerFormComponent } from './loyalty-issuer-form.component';
import { LoyaltyIssuersComponent } from './loyalty-issuers.component';

const ISSUER: LoyaltyIssuer = {
  id: 3,
  label: 'Principal',
  issuer_id: '3388000000000000001',
  service_account_email: 'prueba@example-project.iam.gserviceaccount.com',
  status: 'testing',
  expires_on: '2027-03-10',
  days_left: 15,
  last_check_at: null,
  last_error: null,
  organization: null,
};

describe('Súper administrador · emisores de Google Wallet (QUI-1492)', () => {
  let api: jasmine.SpyObj<LoyaltyAdminService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;

  beforeEach(() => {
    api = jasmine.createSpyObj<LoyaltyAdminService>('LoyaltyAdminService', [
      'issuers', 'saveIssuer', 'testIssuer', 'turnIssuer',
    ]);
    api.issuers.and.returnValue(of([ISSUER]));
    api.saveIssuer.and.returnValue(of({}));
    api.turnIssuer.and.returnValue(of({}));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: LoyaltyAdminService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        { provide: OrganizationsLookupService, useValue: { searchOrganizations: () => of([]) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: signal('comma_dot'),
            currencyDecimals: signal(0),
            loadCurrency: () => undefined,
            format: String,
          },
        },
      ],
    });
  });

  async function mountList() {
    const fixture = TestBed.createComponent(LoyaltyIssuersComponent);
    await fixture.whenStable();
    return fixture;
  }

  async function mountForm(issuer: LoyaltyIssuer | null) {
    const fixture = TestBed.createComponent(LoyaltyIssuerFormComponent);
    fixture.componentRef.setInput('issuer', issuer);
    await fixture.whenStable();
    return fixture.componentInstance;
  }

  it('muestra de quién es, su estado y cuándo vence, sin nombrar Apple', async () => {
    const { nativeElement } = await mountList();
    const text = (nativeElement as HTMLElement).textContent!;
    for (const part of ['Principal', 'Probado', 'Vendix', '10/03/2027 (15 días)']) expect(text).toContain(part);
    expect(text).not.toMatch(/apple/i);
  });

  it('uno rechazado solo se puede editar', async () => {
    api.issuers.and.returnValue(of([{ ...ISSUER, status: 'revoked', last_error: 'Google rechazó la clave' }]));
    const { nativeElement } = await mountList();
    const row = (nativeElement as HTMLElement).querySelector('[data-testid="loyalty-issuer"]')!;
    expect(row.textContent).toContain('Google rechazó la clave');
    expect([...row.querySelectorAll('button')].map((button) => button.textContent!.trim())).toEqual(['Editar']);
  });

  it('la prueba dice hasta dónde llegó, y si falla dice el motivo', async () => {
    const { componentInstance: page } = await mountList();
    api.testIssuer.and.returnValue(of('signature'));
    page.test(ISSUER);
    expect(toast.success.calls.mostRecent().args[0]).toContain('todavía no se puede probar');
    api.testIssuer.and.returnValue(
      throwError(() => ({
        error: { error_code: 'LOYALTY_ISSUER_CHECK_FAILED', message: 'x', details: { reason: 'La clave ya venció' } },
      })),
    );
    api.issuers.calls.reset();
    page.test(ISSUER);
    expect(toast.error.calls.mostRecent().args[0]).toContain('Motivo: La clave ya venció');
    expect(api.issuers).toHaveBeenCalledTimes(1);
  });

  it('activar y desactivar preguntan antes', async () => {
    const { componentInstance: page } = await mountList();
    dialog.confirm.and.resolveTo(false);
    await page.turn(ISSUER);
    expect(api.turnIssuer).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await page.turn(ISSUER);
    expect(api.turnIssuer).toHaveBeenCalledOnceWith(3, true);
    await page.turn({ ...ISSUER, status: 'active' });
    expect(api.turnIssuer).toHaveBeenCalledWith(3, false);
  });

  it('agregar pide nombre, número y archivo, y los envía una vez', async () => {
    const form = await mountForm(null);
    form.label.set(' Principal ');
    form.issuerId.set('3388000000000000001');
    expect(form.ready()).toBeFalse();
    await form.readKey(new File(['{"a":1}'], 'clave.json'));
    expect(form.ready()).toBeTrue();
    form.save();
    expect(api.saveIssuer).toHaveBeenCalledOnceWith(null, {
      label: 'Principal',
      expires_on: null,
      service_account_secret: '{"a":1}',
      issuer_id: '3388000000000000001',
      organization_id: null,
    });
  });

  it('un archivo enorme no se lee', async () => {
    const form = await mountForm(null);
    form.label.set('Principal');
    form.issuerId.set('3388000000000000001');
    await form.readKey(new File(['x'.repeat(10_001)], 'foto.json'));
    expect(form.ready()).toBeFalse();
    expect(form.error()).toContain('no es una clave');
  });

  it('editar conserva la fecha; con clave nueva, la fecha anterior se borra', async () => {
    const form = await mountForm(ISSUER);
    form.save();
    expect(api.saveIssuer).toHaveBeenCalledOnceWith(3, { label: 'Principal', expires_on: '2027-03-10' });
    const other = await mountForm(ISSUER);
    await other.readKey(new File(['{}'], 'clave.json'));
    expect(other.expiresOn()).toBe('');
    // Sin archivo nuevo, la clave y su fecha siguen siendo las de antes.
    other.dropKey();
    expect(other.expiresOn()).toBe('2027-03-10');
  });

  it('la fecha recién escrita no se pierde al subir la clave nueva', async () => {
    const form = await mountForm(ISSUER);
    form.expiresOn.set('2028-01-31');
    await form.readKey(new File(['{}'], 'clave.json'));
    form.save();
    expect(api.saveIssuer).toHaveBeenCalledOnceWith(3, {
      label: 'Principal', expires_on: '2028-01-31', service_account_secret: '{}',
    });
  });

  it('al editar, con un archivo rechazado a la vista no deja guardar hasta quitarlo', async () => {
    const form = await mountForm(ISSUER);
    await form.readKey(new File(['x'.repeat(10_001)], 'foto.json'));
    expect(form.ready()).toBeFalse();
    expect(form.expiresOn()).toBe('2027-03-10');
    form.dropKey();
    expect(form.ready()).toBeTrue();
    // Tampoco mientras se lee, y uno quitado a mitad de la lectura no se usa.
    const reading = form.readKey(new File(['{}'], 'clave.json'));
    expect(form.ready()).toBeFalse();
    form.dropKey();
    await reading;
    form.save();
    expect(api.saveIssuer).toHaveBeenCalledOnceWith(3, { label: 'Principal', expires_on: '2027-03-10' });
  });

  it('el ID mal escrito se puede corregir', async () => {
    const form = await mountForm(ISSUER);
    form.issuerId.set('33');
    expect(form.ready()).toBeFalse();
    form.issuerId.set('3388000000000000002');
    form.save();
    expect(api.saveIssuer).toHaveBeenCalledOnceWith(3, {
      label: 'Principal', expires_on: '2027-03-10', issuer_id: '3388000000000000002',
    });
  });
});
