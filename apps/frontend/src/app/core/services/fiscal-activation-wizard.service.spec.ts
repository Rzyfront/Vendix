import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';

import {
  FISCAL_AREAS_REQUIRED_MESSAGE,
  FiscalActivationWizardService,
} from './fiscal-activation-wizard.service';
import { AuthFacade } from '../store/auth/auth.facade';

describe('FiscalActivationWizardService (legal-data draft isolation)', () => {
  const LEGACY_KEY = 'vendix:fiscal-wizard-draft:store:STORE:none';

  const auth = {
    selectedAppType: signal<string | null>('STORE_ADMIN'),
    userId: signal<number | null>(1),
    userOrganization: signal<{ id: number } | null>({ id: 10 }),
    userStore: signal<{ id: number } | null>({ id: 100 }),
    fiscalStatus: signal(null),
  };
  let service: FiscalActivationWizardService;

  function signInAs(user_id: number | null, organization_id: number, store_id: number): void {
    auth.userId.set(user_id);
    auth.userOrganization.set({ id: organization_id });
    auth.userStore.set({ id: store_id });
  }

  function draftKeys(): string[] {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith('vendix:fiscal-wizard-draft:')) keys.push(key);
    }
    return keys;
  }

  beforeEach(() => {
    draftKeys().forEach((key) => localStorage.removeItem(key));
    signInAs(1, 10, 100);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthFacade, useValue: auth },
      ],
    });
    service = TestBed.inject(FiscalActivationWizardService);
  });

  afterEach(() => {
    draftKeys().forEach((key) => localStorage.removeItem(key));
  });

  it('does not restore a draft saved by another tenant', () => {
    service.saveWizardDraft({ legal_name: 'Tenant A', nit: '900000001' });

    signInAs(2, 20, 200);

    expect(service.hydrateWizardDraft()).toBeNull();
  });

  it('restores the draft for the same user, organization and store', () => {
    service.saveWizardDraft({ legal_name: 'Tenant A' });

    expect(service.hydrateWizardDraft()).toEqual({ legal_name: 'Tenant A' });
  });

  it('does not persist a draft without a known user', () => {
    signInAs(null, 10, 100);

    service.saveWizardDraft({ legal_name: 'Anonymous' });

    expect(draftKeys()).toEqual([]);
  });

  it('purges and never returns a legacy tenant-less draft', () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify({ legal_name: 'Platform' }));

    expect(service.hydrateWizardDraft()).toBeNull();
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
  });
});

/** FQ2 (RQ2.9 · W-05, DT-83) — el asistente habla español, nunca texto crudo de Nest. */
describe('FiscalActivationWizardService — errores en español (FQ2 · W-05)', () => {
  const auth = {
    selectedAppType: signal<string | null>('STORE_ADMIN'),
    userId: signal<number | null>(1),
    userOrganization: signal<{ id: number } | null>({ id: 10 }),
    userStore: signal<{ id: number } | null>({ id: 100 }),
    fiscalStatus: signal(null),
    patchFiscalStatus: () => undefined,
  };
  let service: FiscalActivationWizardService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthFacade, useValue: auth },
      ],
    });
    service = TestBed.inject(FiscalActivationWizardService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => httpMock.verify());

  it('terminar sin elegir área dice «Elige al menos un área…» sin llamar al servidor', async () => {
    await expectAsync(service.startWizard([])).toBeRejected();

    expect(service.error()).toBe(FISCAL_AREAS_REQUIRED_MESSAGE);
    expect(service.error()).toMatch(/^Elige al menos un área/);
  });

  it('el 400 en inglés del servidor «At least one fiscal area is required» sale en español', async () => {
    const pending = service.startWizard(['invoicing']);
    httpMock.expectOne((r) => r.url.endsWith('/start-wizard')).flush(
      {
        statusCode: 400,
        error_code: 'FISCAL_STATUS_WIZARD_STEP_INVALID',
        message: 'At least one fiscal area is required',
      },
      { status: 400, statusText: 'Bad Request' },
    );
    await expectAsync(pending).toBeRejected();

    expect(service.error()).toBe(FISCAL_AREAS_REQUIRED_MESSAGE);
    expect(service.error()).not.toContain('At least one');
  });

  it('un 409 con código muestra el texto del código, no el crudo', async () => {
    const pending = service.startWizard(['invoicing']);
    httpMock.expectOne((r) => r.url.endsWith('/start-wizard')).flush(
      {
        statusCode: 409,
        error_code: 'FISCAL_STATUS_CONCURRENT_UPDATE',
        message: 'Concurrent update',
      },
      { status: 409, statusText: 'Conflict' },
    );
    await expectAsync(pending).toBeRejected();

    expect(service.error()).toContain('Otra persona cambió el estado fiscal');
  });

  it('FISCAL_PROCESS_NOT_READY expone la lista de pendientes y se limpia con el error', async () => {
    const pending = service.startWizard(['invoicing']);
    httpMock.expectOne((r) => r.url.endsWith('/start-wizard')).flush(
      {
        statusCode: 422,
        error_code: 'FISCAL_PROCESS_NOT_READY',
        details: {
          missing: [
            { code: 'NIT', message: 'Falta el NIT del emisor.', action_route: '/admin/settings/fiscal' },
          ],
        },
      },
      { status: 422, statusText: 'Unprocessable Entity' },
    );
    await expectAsync(pending).toBeRejected();

    expect(service.errorMissing().length).toBe(1);
    service.error.set(null);
    expect(service.errorMissing()).toEqual([]);
  });
});
