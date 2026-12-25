import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Observable, Subject, of, throwError } from 'rxjs';

import { AuthService } from '../../../core/services/auth.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { CountryService } from '../../../services/country.service';
import { ImageUploadService } from '../../services/image-upload.service';
import { ToastService } from '../toast/toast.service';
import { MyProfileDataComponent } from './my-profile-data.component';

describe('QUI-1394 · «Mis datos» de Mi perfil', () => {
  it('la dirección sigue aunque el usuario de la sesión, que no la trae, llegue después', () => {
    const user$ = new Subject<object>();
    TestBed.configureTestingModule({
      imports: [MyProfileDataComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthService, useValue: { getToken: () => null, getProfile: () => of({}) } },
        { provide: AuthFacade, useValue: { user$ } },
        { provide: CountryService, useValue: { getCountries: () => [] } },
        { provide: ToastService, useValue: {} },
        { provide: ImageUploadService, useValue: {} },
      ],
    }).overrideComponent(MyProfileDataComponent, { set: { imports: [], template: '' } });
    const page = TestBed.createComponent(MyProfileDataComponent).componentInstance;

    page.updateLocalUserInfo({ first_name: 'Ana', addresses: [{ address_line1: 'Calle 1', is_primary: true }] });
    user$.next({ first_name: 'Ana María' });
    expect(page.userInfo().first_name).toBe('Ana María');
    expect(page.addressInfo()?.address_line_1).toBe('Calle 1');

    page.updateLocalUserInfo({ first_name: 'Ana', addresses: [] });
    expect(page.addressInfo()).toBeNull();
  });

  it('mientras llega la primera respuesta no deja editar ni dice «Sin registrar»', async () => {
    const profile = new Subject<unknown>();
    TestBed.configureTestingModule({
      imports: [MyProfileDataComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthService, useValue: { getToken: () => 't', getProfile: () => profile } },
        { provide: AuthFacade, useValue: { user$: of({ first_name: 'Ana' }) } },
        { provide: CountryService, useValue: { getCountries: () => [] } },
        { provide: ToastService, useValue: {} },
        { provide: ImageUploadService, useValue: {} },
      ],
    });
    const fixture = TestBed.createComponent(MyProfileDataComponent);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const edit = () =>
      Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Editar')!;
    expect(el.textContent).toContain('Ana');
    expect(el.textContent).not.toContain('Sin registrar');
    expect(edit().disabled).toBeTrue();

    profile.next({ success: true, data: { first_name: 'Ana', addresses: [] } });
    profile.complete();
    await fixture.whenStable();
    expect(el.textContent).toContain('Sin registrar');
    expect(edit().disabled).toBeFalse();
  });

  const failures: [string, Observable<unknown>][] = [
    ['HTTP 200 con success: false', of({ success: false, message: 'x', data: null })],
    ['error de red', throwError(() => new Error('x'))],
  ];
  for (const [name, failure] of failures) {
    it(`si no se pueden leer los datos (${name}), conserva los de la sesión y ofrece reintentar`, async () => {
      const getProfile = jasmine
        .createSpy('getProfile')
        .and.returnValues(failure, of({ success: true, data: { first_name: 'Ana', phone: '300', addresses: [] } }));
      spyOn(console, 'error');
      TestBed.configureTestingModule({
        imports: [MyProfileDataComponent],
        providers: [
          provideZonelessChangeDetection(),
          { provide: AuthService, useValue: { getToken: () => 't', getProfile } },
          { provide: AuthFacade, useValue: { user$: of({ first_name: 'Ana' }) } },
          { provide: CountryService, useValue: { getCountries: () => [] } },
          { provide: ToastService, useValue: {} },
          { provide: ImageUploadService, useValue: {} },
        ],
      });
      const fixture = TestBed.createComponent(MyProfileDataComponent);
      await fixture.whenStable();
      const el = fixture.nativeElement as HTMLElement;
      const button = (text: string) =>
        Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.trim() === text)!;
      expect(fixture.componentInstance.userInfo()).toEqual({ first_name: 'Ana' });
      expect(el.textContent).toContain('No pudimos cargar tus datos.');
      expect(el.textContent).not.toContain('Sin registrar');
      expect(button('Editar').disabled).toBeTrue();

      button('Reintentar').click();
      await fixture.whenStable();
      expect(el.textContent).not.toContain('No pudimos cargar');
      expect(el.textContent).toContain('300');
      expect(button('Editar').disabled).toBeFalse();
    });
  }
});
