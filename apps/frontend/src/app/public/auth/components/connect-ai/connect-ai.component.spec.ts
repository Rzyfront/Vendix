import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { SessionService } from '../../../../core/services/session.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import {
  forgetAiConnect,
  rememberAiConnect,
  takeAiConnectRoute,
} from '../../../../core/utils/ai-connect-intent';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { ConnectAiComponent } from './connect-ai.component';
import { AiConnectRequest, ConnectAiService } from './connect-ai.service';

/**
 * QUI-1385 · Como dueño, quiero ver qué programa pide entrar, elegir la tienda
 * y autorizar o cancelar.
 */
const REQUEST: AiConnectRequest = {
  program: { name: 'ChatGPT', returns_to: 'chatgpt.com', local: false, known: true },
  user: { name: 'Laura Gómez', email: 'laura@tienda.co' },
  stores: [
    { id: 10, name: 'Tienda A', changes_enabled: true },
    { id: 20, name: 'Tienda B', changes_enabled: false },
  ],
  consent: { version: 'v1', text: 'Autorizo la consulta.' },
};

describe('conectar una IA', () => {
  let service: jasmine.SpyObj<ConnectAiService>;
  let loggedIn: ReturnType<typeof signal<boolean>>;
  let terminateSession: jasmine.Spy;
  let navigate: jasmine.Spy;
  let left: string[];
  let sameWindow: jasmine.Spy;

  beforeEach(() => {
    left = [];
    terminateSession = jasmine.createSpy('terminateSession');
    loggedIn = signal(true);
    service = jasmine.createSpyObj('ConnectAiService', ['load', 'approve', 'deny']);
    service.load.and.returnValue(of(REQUEST));
    service.approve.and.returnValue(of('https://api.test/seguir'));
    service.deny.and.returnValue(of('https://api.test/cancelar'));
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: ConnectAiService, useValue: service },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: SessionService, useValue: { terminateSession } },
        { provide: AuthFacade, useValue: { isAuthenticated: loggedIn } },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ uid: 'abc' }) } },
        },
      ],
    });
    navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    const prototype = ConnectAiComponent.prototype as unknown as {
      go(url: string): void;
      embedded(): boolean;
    };
    spyOn(prototype, 'go').and.callFake((url) => void left.push(url));
    // Karma corre dentro de un marco.
    sameWindow = spyOn(prototype, 'embedded').and.returnValue(false);
  });
  afterEach(() => forgetAiConnect());

  async function open() {
    const fixture = TestBed.createComponent(ConnectAiComponent);
    await fixture.whenStable();
    const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
    return { fixture, page: fixture.componentInstance, text };
  }

  it('muestra el programa, a dónde vuelve y qué se autoriza', async () => {
    const { text, page } = await open();
    expect(text()).toContain('Conectar ChatGPT');
    expect(text()).toContain('Volverás a chatgpt.com');
    expect(text()).toContain('Autorizo la consulta.');
    expect(text()).not.toContain('no reconoce');
    expect(page.form.controls.personal_data.value).toBeFalse();
  });

  it('dice con qué usuario se autoriza y deja usar otra cuenta sin perder la solicitud', async () => {
    const { text, page } = await open();
    expect(text()).toContain('Entraste como');
    expect(text()).toContain('Laura Gómez');
    expect(text()).toContain('laura@tienda.co');
    page.switchAccount();
    expect(terminateSession).toHaveBeenCalledOnceWith('explicit', '/auth/login');
    expect(service.deny).not.toHaveBeenCalled();
    expect(takeAiConnectRoute()).toBe('/auth/conectar-ia/abc');
  });

  it('la solicitud se recuerda hasta que se decide o vence', async () => {
    service.approve.and.returnValue(throwError(() => ({ status: 401 })));
    const { page } = await open();
    page.form.patchValue({ store_id: 10, password: 'clave', accepted: true });
    page.approve();
    expect(takeAiConnectRoute()).toBe('/auth/conectar-ia/abc');
    rememberAiConnect('abc');
    service.approve.and.returnValue(throwError(() => ({ status: 410 })));
    page.form.patchValue({ password: 'clave' });
    page.approve();
    expect(takeAiConnectRoute()).toBeNull();
    rememberAiConnect('abc');
    page.cancel();
    expect(left).toEqual(['https://api.test/cancelar']);
    expect(takeAiConnectRoute()).toBeNull();
  });

  it('avisa cuando no reconoce el programa', async () => {
    service.load.and.returnValue(
      of({ ...REQUEST, program: { ...REQUEST.program, name: 'Otro', known: false } }),
    );
    expect((await open()).text()).toContain('Vendix no reconoce este programa.');
  });

  it('no autoriza hasta elegir tienda, escribir la contraseña y aceptar', async () => {
    const { page, fixture } = await open();
    page.approve();
    expect(service.approve).not.toHaveBeenCalled();
    page.form.patchValue({ store_id: 20, password: 'clave' });
    expect(page.ready()).toBeFalse();
    page.form.patchValue({ accepted: true });
    await fixture.whenStable();
    expect(page.ready()).toBeTrue();
    page.approve();
    expect(service.approve).toHaveBeenCalledOnceWith('abc', {
      store_id: 20,
      personal_data: false,
      can_propose: false,
      expires_in_days: 90,
      password: 'clave',
      consent_version: 'v1',
    });
    expect(left).toEqual(['https://api.test/seguir']);
  });

  it('proponer cambios se ofrece solo donde la tienda lo permite, y nace apagado', async () => {
    const { page, fixture, text } = await open();
    page.form.patchValue({ store_id: 10, password: 'clave', accepted: true });
    await fixture.whenStable();
    expect(text()).toContain('También proponer cambios');
    expect(text()).toContain('No podrá cambiar nada');
    page.form.patchValue({ can_propose: true });
    await fixture.whenStable();
    expect(text()).toContain('Podrá proponer cambios. Tú apruebas cada uno.');
    expect(text()).not.toContain('No podrá cambiar nada');
    // Al pasar a una tienda que no lo permite, lo marcado no viaja.
    page.form.patchValue({ store_id: 20 });
    await fixture.whenStable();
    expect(text()).not.toContain('proponer cambios');
    page.approve();
    expect(service.approve.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({ store_id: 20, can_propose: false }),
    );
    page.busy.set(false);
    page.form.patchValue({ store_id: 10 });
    page.approve();
    expect(service.approve.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({ store_id: 10, can_propose: true }),
    );
  });

  it('con la contraseña mala explica el error y deja corregirla', async () => {
    service.approve.and.returnValue(
      throwError(() => ({ status: 400, error: { error_code: 'MCP_PASSWORD_INVALID' } })),
    );
    const { page, fixture, text } = await open();
    page.form.patchValue({ store_id: 10, password: 'mala', accepted: true });
    page.approve();
    await fixture.whenStable();
    expect(text()).toContain('La contraseña no es correcta.');
    expect(page.form.controls.password.value).toBe('');
    expect(page.busy()).toBeFalse();
    expect(left).toEqual([]);
  });

  it('con una sola tienda ya viene elegida; sin ninguna solo se puede volver', async () => {
    service.load.and.returnValue(of({ ...REQUEST, stores: [REQUEST.stores[0]] }));
    expect((await open()).page.form.controls.store_id.value).toBe(10);
    service.load.and.returnValue(of({ ...REQUEST, stores: [] }));
    const { page, text } = await open();
    expect(text()).toContain('No tienes tiendas con esta conexión encendida');
    page.cancel();
    expect(left).toEqual(['https://api.test/cancelar']);
  });

  it('sin sesión manda a iniciarla y recuerda volver, una sola vez', async () => {
    loggedIn.set(false);
    await open();
    expect(navigate).toHaveBeenCalledOnceWith('/auth/login');
    expect(service.load).not.toHaveBeenCalled();
    expect(takeAiConnectRoute()).toBe('/auth/conectar-ia/abc');
    expect(takeAiConnectRoute()).toBeNull();
  });

  it('una solicitud vieja o alterada no cambia a dónde lleva el inicio de sesión', () => {
    rememberAiConnect('abc', Date.now() - 31 * 60_000);
    expect(takeAiConnectRoute()).toBeNull();
    rememberAiConnect('../../admin');
    expect(takeAiConnectRoute()).toBeNull();
  });

  it('dentro de otra página no muestra nada que autorizar', async () => {
    sameWindow.and.returnValue(true);
    const { text } = await open();
    expect(text()).toContain('Abre esta página en su propia ventana.');
    expect(service.load).not.toHaveBeenCalled();
  });
});
