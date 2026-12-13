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
  let getConfigChecklist: jasmine.Spy;

  const checklist = (items: ReturnType<typeof item>[]): FiscalConfigChecklist => ({
    completion_pct: 0,
    items,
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
          },
        },
        { provide: FiscalOperationsService, useValue: { getConfigChecklist } },
      ],
    });
  });

  afterEach(() => TestBed.resetTestingModule());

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
});
