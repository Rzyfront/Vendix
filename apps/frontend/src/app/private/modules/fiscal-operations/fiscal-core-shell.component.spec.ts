import { TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ActivatedRoute, provideRouter } from '@angular/router';

import { FiscalCoreShellComponent } from './fiscal-core-shell.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import type { FiscalArea } from '../../../core/models/fiscal-status.model';

/**
 * F3-R4 (R2, R6 · Q33/DT-66): Operación fiscal always shows its tabs. Without
 * any active area a light band offers the setup above them: always shown, with
 * no way to dismiss it and no modal. The organization panel keeps today's
 * activation panel until F6.
 */
describe('FiscalCoreShellComponent — pestañas siempre, banda de configuración (F3-R4)', () => {
  const activeAreas = signal<FiscalArea[]>([]);
  let owner: boolean;
  let permissions: string[];

  function render(scope: 'store' | 'organization' = 'store'): HTMLElement {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: {
            fiscalStatus: signal(null),
            activeFiscalAreas: activeAreas,
            isOwner: () => owner,
            hasAnyRole: () => false,
            hasPermission: (permission: string) => permissions.includes(permission),
            selectedAppType: () => 'STORE_ADMIN',
          },
        },
        {
          provide: ActivatedRoute,
          useValue: { pathFromRoot: [{ snapshot: { data: { fiscalApiScope: scope } } }] },
        },
      ],
    });
    // JIT render without the child components: only this shell's template logic.
    TestBed.overrideComponent(FiscalCoreShellComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(FiscalCoreShellComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    activeAreas.set([]);
    owner = true;
    permissions = [];
  });

  it('sin áreas activas: banda arriba de las pestañas, sin ventana emergente ni «Ahora no»', () => {
    const host = render();
    const band = host.querySelector('app-alert-banner');
    const header = host.querySelector('app-sticky-header');
    expect(band).not.toBeNull();
    expect(header).not.toBeNull();
    // The band goes before the tabs header and never replaces the module.
    expect(band!.compareDocumentPosition(header!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.querySelector('router-outlet')).not.toBeNull();
    expect(host.querySelector('app-fiscal-management-panel')).toBeNull();
    expect(host.querySelector('app-modal')).toBeNull();
    expect(host.textContent).not.toContain('Ahora no');
    expect(host.querySelectorAll('app-alert-banner button').length).toBe(0);
    expect(band!.getAttribute('heading')).toBe('Tu configuración fiscal está pendiente');
  });

  it('quien gestiona lo fiscal ve el enlace al asistente; los demás, a quién pedírselo', () => {
    let host = render();
    expect(host.textContent).toContain('Abrir el asistente fiscal');

    TestBed.resetTestingModule();
    owner = false;
    host = render();
    expect(host.textContent).not.toContain('Abrir el asistente fiscal');
    expect(host.textContent).toContain('Pídele al propietario de la tienda que la complete.');

    TestBed.resetTestingModule();
    permissions = ['store:settings:fiscal_status:write'];
    host = render();
    expect(host.textContent).toContain('Abrir el asistente fiscal');
  });

  it('con un área activa: solo las pestañas, sin banda', () => {
    activeAreas.set(['invoicing']);
    const host = render();
    expect(host.querySelector('app-alert-banner')).toBeNull();
    expect(host.querySelector('app-sticky-header')).not.toBeNull();
  });

  it('panel de organización sin áreas activas: el panel de activación de hoy (sin cambios hasta F6)', () => {
    const host = render('organization');
    expect(host.querySelector('app-fiscal-management-panel')).not.toBeNull();
    expect(host.querySelector('app-sticky-header')).toBeNull();
    expect(host.querySelector('app-alert-banner')).toBeNull();
  });
});
