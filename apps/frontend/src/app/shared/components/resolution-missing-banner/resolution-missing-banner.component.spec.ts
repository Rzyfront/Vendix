import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import {
  RESOLUTION_MISSING_DETAIL_ORGANIZATION,
  RESOLUTION_MISSING_TITLE,
  ResolutionMissingBannerComponent,
} from './resolution-missing-banner.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { DianConfigApiService } from '../../services/dian/dian-config-api.service';

function inUse(source: 'resolution' | 'none', exhausted = false) {
  return {
    success: true,
    data: {
      accounting_entity_id: 1,
      items: [
        {
          document_type: 'sales_invoice',
          source,
          resolution_id: source === 'none' ? null : 9,
          prefix: source === 'none' ? null : 'FE2',
          resolution_number: null,
          next_number: null,
          valid_to: null,
          is_internal_series: false,
          active_count: source === 'none' ? 0 : 1,
          single_active_enforced: false,
          exhausted,
        },
      ],
    },
  };
}

describe('ResolutionMissingBannerComponent (QUI-1141)', () => {
  const authStub = {
    selectedAppType: signal<string>('STORE_ADMIN'),
    fiscalScope: signal<string>('ORGANIZATION'),
    fiscalStatus: signal<any>({ invoicing: { state: 'ACTIVE' } }),
    userPermissions: signal<string[]>(['invoicing:read', 'invoicing:write']),
    userStore: signal<any>({ id: 3 }),
    userId: signal<number | null>(7),
    userOrganization: signal<any>({ id: 1 }),
    userSettings: signal<any>(null),
    updateUserSettings: jasmine.createSpy('updateUserSettings'),
  };
  let apiStub: { getResolutionsInUse: jasmine.Spy };

  async function render() {
    const fixture = TestBed.createComponent(ResolutionMissingBannerComponent);
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    localStorage.clear();
    authStub.selectedAppType.set('STORE_ADMIN');
    authStub.fiscalScope.set('ORGANIZATION');
    authStub.fiscalStatus.set({ invoicing: { state: 'ACTIVE' } });
    authStub.userPermissions.set(['invoicing:read', 'invoicing:write']);
    apiStub = { getResolutionsInUse: jasmine.createSpy('getResolutionsInUse') };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AuthFacade, useValue: authStub },
        { provide: DianConfigApiService, useValue: apiStub },
      ],
    });
  });

  afterEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  it('avisa a la tienda de una organización sin resolución asignada y vigente', async () => {
    apiStub.getResolutionsInUse.and.returnValue(of(inUse('none')));
    const el = await render();
    expect(el.textContent).toContain(RESOLUTION_MISSING_TITLE);
    expect(el.textContent).toContain(RESOLUTION_MISSING_DETAIL_ORGANIZATION);
    expect(el.querySelector('a.resolution-banner__cta')).toBeNull();
  });

  it('en modo tienda ofrece registrar la resolución', async () => {
    authStub.fiscalScope.set('STORE');
    apiStub.getResolutionsInUse.and.returnValue(of(inUse('none')));
    const el = await render();
    expect(el.querySelector('a.resolution-banner__cta')?.getAttribute('href')).toBe(
      '/admin/invoicing/resolutions',
    );
  });

  it('con resolución vigente no muestra nada', async () => {
    apiStub.getResolutionsInUse.and.returnValue(of(inUse('resolution')));
    const el = await render();
    expect(el.textContent).not.toContain(RESOLUTION_MISSING_TITLE);
  });

  it('avisa cuando la resolución asignada tiene el rango agotado aunque siga vigente por fechas', async () => {
    apiStub.getResolutionsInUse.and.returnValue(of(inUse('resolution', true)));
    const el = await render();
    expect(el.textContent).toContain(RESOLUTION_MISSING_TITLE);
  });

  it('sin facturación electrónica activa no consulta ni avisa', async () => {
    authStub.fiscalStatus.set({ invoicing: { state: 'INACTIVE' } });
    const el = await render();
    expect(apiStub.getResolutionsInUse).not.toHaveBeenCalled();
    expect(el.textContent).not.toContain(RESOLUTION_MISSING_TITLE);
  });

  it('sin permiso de facturación no consulta', async () => {
    authStub.userPermissions.set([]);
    await render();
    expect(apiStub.getResolutionsInUse).not.toHaveBeenCalled();
  });

  it('permisos-cajero r1 H7: con solo invoicing:read (cajero) no consulta ni muestra la franja', async () => {
    authStub.userPermissions.set(['invoicing:read']);
    const el = await render();
    expect(apiStub.getResolutionsInUse).not.toHaveBeenCalled();
    expect(el.textContent).not.toContain(RESOLUTION_MISSING_TITLE);
  });

  it('si la consulta falla no muestra el aviso', async () => {
    apiStub.getResolutionsInUse.and.returnValue(throwError(() => new Error('403')));
    const el = await render();
    expect(el.textContent).not.toContain(RESOLUTION_MISSING_TITLE);
  });
});
