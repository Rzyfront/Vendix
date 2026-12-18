import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { Router, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import {
  FISCAL_SETUP_BANNER_PERMISSION,
  FISCAL_SETUP_BANNER_ROUTE,
  FiscalSetupBannerComponent,
} from './fiscal-setup-banner.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { FiscalOperationsService } from '../../../../fiscal-operations/services/fiscal-operations.service';
import { FiscalConfigChecklist } from '../../../../fiscal-operations/interfaces/fiscal-operations.interface';
import { phoneLayout } from '../../../../../../shared/testing/phone-layout';
import {
  bannerModal,
  chooseInBannerModal,
} from '../../../../../../shared/testing/banner-dismiss-modal.testing';

type AreaState = 'INACTIVE' | 'WIP' | 'ACTIVE' | 'LOCKED';
/** Fiscal status block with the given area states and completed wizard steps. */
const status = (
  states: Partial<Record<'invoicing' | 'accounting' | 'payroll', AreaState>> = {},
  completed: string[] = [],
) =>
  Object.fromEntries(
    (['invoicing', 'accounting', 'payroll'] as const).map((area) => [
      area,
      { state: states[area] ?? 'INACTIVE', wizard: { completed_steps: completed } },
    ]),
  );

const item = (key: string, complete: boolean) => ({
  key,
  label: `Pieza ${key}`,
  complete,
  detail: `Detalle ${key}`,
  link_hint: 'fiscal/dian',
});

describe('FiscalSetupBannerComponent (panel principal: una línea, sin tarjeta invasiva)', () => {
  const fiscalScope = signal<'STORE' | 'ORGANIZATION'>('STORE');
  const owner = signal(true);
  const permissions = signal<string[]>([]);
  const fiscalStatus = signal<unknown>(status({ accounting: 'ACTIVE' }));
  let getConfigChecklist: jasmine.Spy;

  /** QUI-1286: identity loaded (the wizard was started) unless the test says otherwise. */
  const checklist = (
    items: ReturnType<typeof item>[],
    identityComplete = true,
  ): FiscalConfigChecklist => ({
    completion_pct: 0,
    items: [item('fiscal_identity', identityComplete), ...items],
  });

  function render(response: unknown) {
    getConfigChecklist.and.returnValue(
      response instanceof Error ? throwError(() => response) : of({ data: response }),
    );
    const fixture = TestBed.createComponent(FiscalSetupBannerComponent);
    fixture.detectChanges();
    return fixture;
  }

  const banner = (el: HTMLElement) =>
    el.querySelector<HTMLElement>('[data-testid="fiscal-setup-banner"]');
  const text = (el: HTMLElement | null) =>
    el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

  beforeEach(() => {
    fiscalScope.set('STORE');
    owner.set(true);
    permissions.set([]);
    fiscalStatus.set(status({ accounting: 'ACTIVE' }));
    localStorage.clear();
    getConfigChecklist = jasmine.createSpy('getConfigChecklist');
    TestBed.configureTestingModule({
      imports: [FiscalSetupBannerComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: {
            fiscalScope,
            isOwner: () => owner(),
            hasPermission: (p: string) => permissions().includes(p),
            fiscalStatus,
            userId: signal(7),
            userStore: signal({ id: 3 }),
            userOrganization: signal({ id: 1 }),
            selectedAppType: signal('STORE_ADMIN'),
          },
        },
        { provide: FiscalOperationsService, useValue: { getConfigChecklist } },
      ],
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    localStorage.clear();
  });

  it('con piezas pendientes muestra una línea corta con «Revisar» y nada del detalle', () => {
    const fixture = render(checklist([item('a', true), item('b', false), item('c', false)]));
    const el: HTMLElement = fixture.nativeElement;

    expect(getConfigChecklist).toHaveBeenCalledOnceWith('store');
    expect(text(banner(el))).toBe('Faltan 2 configuraciones fiscales Revisar');
    // The detail lives in Operación fiscal, never on the home dashboard.
    expect(text(el)).not.toContain('Pieza b');
    expect(text(el)).not.toContain('% completo');
    expect(el.querySelector('[data-testid="fiscal-setup-status-card"]')).toBeNull();
  });

  it('con una sola pieza pendiente usa el singular', () => {
    const fixture = render(checklist([item('a', true), item('b', false)]));
    expect(text(banner(fixture.nativeElement))).toBe('Falta 1 configuración fiscal Revisar');
  });

  it('«Revisar» lleva al dashboard de Operación fiscal', async () => {
    const fixture = render(checklist([item('b', false)]));
    const router = TestBed.inject(Router);
    const navigate = spyOn(router, 'navigateByUrl').and.resolveTo(true);
    const link = (fixture.nativeElement as HTMLElement).querySelector<HTMLAnchorElement>(
      '[data-testid="fiscal-setup-banner-link"]',
    )!;
    expect(link.getAttribute('href')).toBe(FISCAL_SETUP_BANNER_ROUTE);
    expect(link.getAttribute('aria-label')).toBe(
      'Revisar la configuración fiscal en Operación fiscal',
    );
    expect(FISCAL_SETUP_BANNER_ROUTE).toBe('/admin/fiscal/dashboard');
    link.click();
    expect(navigate).toHaveBeenCalled();
    expect(String(navigate.calls.mostRecent().args[0])).toBe('/admin/fiscal/dashboard');
  });

  it('mide entre 30 y 40 px y queda en una línea en escritorio y en celular (360 px, letra grande)', async () => {
    const longChecklist = checklist(
      Array.from({ length: 12 }, (_, i) => item(String(i), false)),
    );
    const fixture = render(longChecklist);
    const root = banner(fixture.nativeElement)!;
    document.body.appendChild(fixture.nativeElement);
    try {
      const desktop = root.getBoundingClientRect().height;
      expect(desktop).toBeGreaterThanOrEqual(30);
      expect(desktop).toBeLessThanOrEqual(40);
      // One line: the text never wraps, it is cut with an ellipsis.
      const textEl = root.querySelector<HTMLElement>('[data-testid="fiscal-setup-banner-text"]')!;
      expect(getComputedStyle(root).whiteSpace).toBe('nowrap');
      expect(getComputedStyle(textEl).textOverflow).toBe('ellipsis');
      expect(textEl.getBoundingClientRect().height).toBeLessThan(24);

      for (const rootFontSize of [undefined, '20px']) {
        const phone = await phoneLayout(fixture.nativeElement, {
          root: '[data-testid="fiscal-setup-banner"]',
          width: 320,
          rootFontSize,
        });
        expect(phone.viewportWidth).toBe(320);
        expect(phone.height).toBeGreaterThanOrEqual(30);
        expect(phone.height).toBeLessThanOrEqual(40);
      }
    } finally {
      fixture.nativeElement.remove();
    }
  });

  it('con la configuración completa no muestra nada', () => {
    const fixture = render(checklist([item('a', true), item('b', true)]));
    expect(banner(fixture.nativeElement)).toBeNull();
    expect(text(fixture.nativeElement)).toBe('');
  });

  it('si el checklist falla queda oculto sin romper el panel', () => {
    const fixture = render(new Error('500'));
    expect(banner(fixture.nativeElement)).toBeNull();
  });

  it('tienda con fiscal de la organización: ni pide ni muestra', () => {
    fiscalScope.set('ORGANIZATION');
    const fixture = render(checklist([item('b', false)]));
    expect(getConfigChecklist).not.toHaveBeenCalled();
    expect(banner(fixture.nativeElement)).toBeNull();
  });

  it('usuario sin permiso del tablero fiscal: ni pide ni muestra', () => {
    owner.set(false);
    const fixture = render(checklist([item('b', false)]));
    expect(getConfigChecklist).not.toHaveBeenCalled();
    expect(banner(fixture.nativeElement)).toBeNull();
  });

  it('usuario no dueño con el permiso del tablero fiscal sí lo ve', () => {
    owner.set(false);
    permissions.set([FISCAL_SETUP_BANNER_PERMISSION]);
    const fixture = render(checklist([item('b', false)]));
    expect(banner(fixture.nativeElement)).not.toBeNull();
  });

  it('QUI-1286: tienda que nunca empezó el asistente fiscal no lo ve', () => {
    fiscalStatus.set(status());
    const fixture = render(checklist([item('b', false), item('c', false)], false));
    expect(banner(fixture.nativeElement)).toBeNull();
  });

  it('QUI-1286: con un área configurada pero sin identidad fiscal cargada no lo ve', () => {
    const fixture = render(checklist([item('b', false)], false));
    expect(banner(fixture.nativeElement)).toBeNull();
  });

  it('QUI-1286: con la identidad cargada pero ninguna área configurada no lo ve', () => {
    fiscalStatus.set(status());
    const fixture = render(checklist([item('b', false)]));
    expect(banner(fixture.nativeElement)).toBeNull();
  });

  it('QUI-1286: identidad cargada + un paso de área del asistente (impuestos) sí lo ve', () => {
    fiscalStatus.set(status({}, ['area_selection', 'legal_data', 'default_taxes']));
    const fixture = render(checklist([item('b', false)]));
    expect(text(banner(fixture.nativeElement))).toBe('Falta 1 configuración fiscal Revisar');
  });

  it('QUI-1286: la X abre el modal; Escape lo cierra y el aviso sigue', async () => {
    const fixture = render(checklist([item('b', false)]));
    const el: HTMLElement = fixture.nativeElement;
    const close = el.querySelector<HTMLButtonElement>('[data-testid="fiscal-setup-banner-close"]')!;
    expect(close.getAttribute('aria-label')).toBe('Ocultar aviso de configuración fiscal');
    close.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(bannerModal()).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(bannerModal()).toBeNull();
    expect(banner(el)).not.toBeNull();
  });

  it('QUI-1286: «No volver a mostrar» lo oculta para esta persona y tienda', async () => {
    const fixture = render(checklist([item('b', false)]));
    const el: HTMLElement = fixture.nativeElement;
    chooseInBannerModal(() => fixture.detectChanges(), el, { forever: true }, '[data-testid="fiscal-setup-banner-close"]');
    await fixture.whenStable();
    expect(banner(el)).toBeNull();
    const raw = JSON.parse(
      localStorage.getItem('vendix:banner-dismiss:7:store-3:fiscal-setup')!,
    );
    expect(raw.type).toBe('forever');
  });
});
