import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
import { SameNitNoticeComponent } from './same-nit-notice.component';
import type { SameNitCheck, SameNitContext } from './same-nit.model';

/** QUI-1451: aviso temprano de NIT repetido entre tiendas de la organización. */
describe('SameNitNoticeComponent', () => {
  const shared: SameNitCheck = {
    in_use: true,
    configured_here: false,
    store_name: 'Centro',
    can_configure_organization: true,
    organization_managers: [],
  };
  let fixture: ComponentFixture<SameNitNoticeComponent>;
  let http: HttpTestingController;
  let performSwitch: jasmine.Spy;
  let navigate: jasmine.Spy;

  beforeEach(() => {
    jasmine.clock().install();
    performSwitch = jasmine.createSpy('performEnvironmentSwitch').and.resolveTo(true);
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [SameNitNoticeComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: Router, useValue: { navigate } },
        {
          provide: EnvironmentSwitchService,
          useValue: { performEnvironmentSwitch: performSwitch },
        },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(SameNitNoticeComponent);
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    http.verify();
  });

  function type(nit: string, context: SameNitContext | null = { scope: 'store' }): void {
    fixture.componentRef.setInput('nit', nit);
    fixture.componentRef.setInput('context', context);
    fixture.detectChanges();
    jasmine.clock().tick(600);
  }

  function answer(check: SameNitCheck, wrapped = true): void {
    http
      .expectOne((req) => req.urlWithParams.includes('/settings/fiscal-data/nit-check'))
      .flush(wrapped ? { data: check } : check);
    fixture.detectChanges();
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const find = (id: string) =>
    (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${id}"]`);

  it('nombra la tienda, explica y ofrece los dos caminos', () => {
    type('900123456');
    answer(shared);
    expect(text()).toContain('Este NIT ya lo usa la tienda Centro');
    expect(text()).toContain('un NIT es una sola empresa');
    expect(text()).toContain('Mis tiendas usan el mismo NIT');
    expect(text()).toContain('Esta tienda tiene otro NIT');
  });

  it('no consulta mientras se escribe ni cuando no hay que revisar', () => {
    type('900');
    type('900123456', null);
    expect(http.match(() => true).length).toBe(0);
    expect(find('same-nit-notice')).toBeNull();
  });

  it('al corregir el NIT desaparece el aviso anterior', () => {
    type('900123456');
    answer(shared);
    type('811999888');
    fixture.detectChanges();
    expect(find('same-nit-notice')).toBeNull();
    answer({ ...shared, in_use: false });
    expect(find('same-nit-notice')).toBeNull();
  });

  it('sin permiso dice quién puede y no ofrece el cambio', () => {
    type('900123456');
    answer({
      ...shared,
      can_configure_organization: false,
      organization_managers: ['Ana Prueba'],
    });
    expect(find('same-nit-managers')?.textContent).toContain('Pídeselo a Ana Prueba');
    expect(find('same-nit-go-organization')).toBeNull();
  });

  it('una tienda que ya lo tenía solo se avisa si va a crear otra configuración', () => {
    type('900123456');
    answer({ ...shared, configured_here: true });
    expect(find('same-nit-notice')).toBeNull();
    fixture.componentRef.setInput('creating', true);
    fixture.detectChanges();
    expect(find('same-nit-notice')).not.toBeNull();
  });

  it('desde la tienda cambia al panel de la organización y abre la guía', async () => {
    type('900123456');
    answer(shared);
    await fixture.componentInstance.goToOrganization();
    expect(performSwitch).toHaveBeenCalledOnceWith(
      'ORG_ADMIN',
      undefined,
      '/admin/settings/fiscal-scope',
      { guia: 'mismo-nit' },
    );
    expect(fixture.componentInstance.switchError()).toBeFalse();
  });

  it('si no puede cambiar de panel lo dice', async () => {
    performSwitch.and.rejectWith(new Error('403'));
    type('900123456');
    answer(shared);
    await fixture.componentInstance.goToOrganization();
    expect(fixture.componentInstance.switchError()).toBeTrue();
    expect(fixture.componentInstance.switching()).toBeFalse();
  });

  it('desde la organización consulta la tienda elegida y navega sin cambiar de panel', async () => {
    type('900123456', { scope: 'organization', storeId: 5 });
    const req = http.expectOne((r) => r.urlWithParams.includes('store_id=5'));
    expect(req.request.url).toContain('/organization/settings/fiscal-data/nit-check');
    req.flush(shared);
    fixture.detectChanges();
    expect(find('same-nit-notice')).not.toBeNull();
    await fixture.componentInstance.goToOrganization();
    expect(performSwitch).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/fiscal-scope'], {
      queryParams: { guia: 'mismo-nit' },
    });
  });

  it('si la consulta falla no estorba', () => {
    type('900123456');
    http.expectOne(() => true).flush(null, { status: 500, statusText: 'Error' });
    fixture.detectChanges();
    expect(find('same-nit-notice')).toBeNull();
  });
});
