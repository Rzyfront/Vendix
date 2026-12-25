import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { provideMockActions } from '@ngrx/effects/testing';
import { Action } from '@ngrx/store';
import { Subject, of } from 'rxjs';

import * as AuthActions from '../../../../core/store/auth/auth.actions';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { StoreUiService } from '../../../../private/modules/ecommerce/services/store-ui.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { ResetPasswordComponent } from '../../../ecommerce/pages/reset-password/reset-password.component';
import { ResetOwnerPasswordComponent } from './reset-owner-password';

/**
 * QUI-1264 — como persona que abre el enlace del correo, quiero que al guardar
 * la página me confirme que ya puedo ingresar, y que si el enlace ya no sirve
 * me deje pedir otro.
 */
describe('Páginas para restablecer la contraseña (QUI-1264)', () => {
  let actions$: Subject<Action>;
  let authError: ReturnType<typeof signal<unknown>>;
  let facade: any;
  let storeUi: jasmine.SpyObj<StoreUiService>;
  let router: Router;

  beforeEach(() => {
    actions$ = new Subject<Action>();
    authError = signal<unknown>(null);
    facade = {
      authError,
      authLoading: signal(false),
      setAuthError: (error: unknown) => authError.set(error),
      resetOwnerPassword: jasmine.createSpy('resetOwnerPassword'),
      resetCustomerPassword: jasmine.createSpy('resetCustomerPassword'),
    };
    storeUi = jasmine.createSpyObj('StoreUiService', ['openLoginModal', 'openForgotModal']);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: CurrencyFormatService, useValue: {} },
        provideMockActions(() => actions$),
        { provide: AuthFacade, useValue: facade },
        { provide: StoreUiService, useValue: storeUi },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error']) },
        {
          provide: ActivatedRoute,
          useValue: { queryParamMap: of(convertToParamMap({ token: 'abc', store_id: '22' })) },
        },
      ],
    });
    router = TestBed.inject(Router);
    spyOn(router, 'navigate').and.resolveTo(true);
    spyOn(router, 'navigateByUrl').and.resolveTo(true);
  });

  async function settle(fixture: ComponentFixture<unknown>): Promise<string> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return (fixture.nativeElement.textContent as string).replace(/\s+/g, ' ');
  }

  async function click(fixture: ComponentFixture<unknown>, label: string) {
    const button = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('button'),
    ).find((b) => b.textContent?.trim() === label);
    expect(button).withContext(label).toBeDefined();
    button!.click();
    await fixture.whenStable();
  }

  const PAGES = [
    {
      name: 'panel',
      type: ResetOwnerPasswordComponent,
      success: AuthActions.resetOwnerPasswordSuccess(),
      save: () => expect(facade.resetOwnerPassword).toHaveBeenCalledOnceWith('abc', 'Nueva#Clave2026'),
      login: () => expect(router.navigate).toHaveBeenCalledWith(['/auth/login']),
      forgot: () => expect(router.navigate).toHaveBeenCalledWith(['/auth/forgot-owner-password']),
    },
    {
      name: 'tienda en línea',
      type: ResetPasswordComponent,
      success: AuthActions.resetCustomerPasswordSuccess(),
      save: () =>
        expect(facade.resetCustomerPassword).toHaveBeenCalledOnceWith('abc', 'Nueva#Clave2026', 22),
      login: () => expect(storeUi.openLoginModal).toHaveBeenCalled(),
      forgot: () => expect(storeUi.openForgotModal).toHaveBeenCalled(),
    },
  ];

  for (const page of PAGES) {
    it(`${page.name}: abrir el enlace no cambia nada; guardar sí`, async () => {
      const fixture = TestBed.createComponent<any>(page.type as any);
      await settle(fixture);
      expect(facade.resetOwnerPassword).not.toHaveBeenCalled();
      expect(facade.resetCustomerPassword).not.toHaveBeenCalled();

      fixture.componentInstance.resetPasswordForm.setValue({
        new_password: 'Nueva#Clave2026',
        confirmPassword: 'Nueva#Clave2026',
      });
      fixture.componentInstance.onSubmit();
      page.save();
    });

    it(`${page.name}: al guardar confirma que ya puede ingresar`, async () => {
      const fixture = TestBed.createComponent<any>(page.type as any);
      expect(await settle(fixture)).not.toContain('Ya puedes ingresar');
      actions$.next(page.success);

      expect(await settle(fixture)).toContain('Ya puedes ingresar con tu contraseña nueva');
      expect(fixture.nativeElement.querySelector('form')).toBeNull();
      await click(fixture, 'Iniciar sesión');
      page.login();
    });

    it(`${page.name}: un enlace que ya no sirve ofrece pedir otro`, async () => {
      const fixture = TestBed.createComponent<any>(page.type as any);
      await settle(fixture);
      authError.set({ error_code: 'OTRO', message: 'Otro error' });
      expect(await settle(fixture)).not.toContain('Pedir un enlace nuevo');

      authError.set({
        error_code: 'AUTH_RESET_TOKEN_001',
        message: 'El enlace no es válido o caducó. Pide uno nuevo.',
      });
      await settle(fixture);
      await click(fixture, 'Pedir un enlace nuevo');
      page.forgot();
    });
  }
});
