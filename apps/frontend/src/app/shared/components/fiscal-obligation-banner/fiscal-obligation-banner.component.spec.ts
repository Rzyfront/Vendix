import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideRouter } from '@angular/router';

import {
  FISCAL_CRITICAL_DETAIL,
  FISCAL_CRITICAL_TITLE,
  FiscalObligationBannerComponent,
} from './fiscal-obligation-banner.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { FiscalArea } from '../../../core/models/fiscal-status.model';
import { phoneLayout } from '../../testing/phone-layout';
import { DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX } from '../dismissible-banner/dismissible-banner.component';
import {
  bannerModalForever,
  bannerModalRadio,
  chooseInBannerModal,
} from '../../testing/banner-dismiss-modal.testing';

describe('FiscalObligationBannerComponent CTAs', () => {
  const pending = signal<FiscalArea[]>([]);
  const authStub = {
    pendingFiscalObligations: pending,
    selectedAppType: signal<string>('STORE_ADMIN'),
    fiscalScope: signal<string>('STORE'),
    userSettings: signal<any>(null),
    updateUserSettings: jasmine.createSpy('updateUserSettings'),
    fiscalStatus: signal<any>(null),
    userId: signal<number | null>(7),
    userStore: signal<any>({ id: 3 }),
    userOrganization: signal<any>({ id: 1 }),
  };

  async function render(areas: FiscalArea[]) {
    pending.set(areas);
    const fixture = TestBed.createComponent(FiscalObligationBannerComponent);
    await fixture.whenStable();
    fixture.detectChanges();
    const links = Array.from(
      fixture.nativeElement.querySelectorAll('a.fiscal-banner__cta'),
    ) as HTMLAnchorElement[];
    return links.map((a) => a.getAttribute('href'));
  }

  beforeEach(() => {
    localStorage.clear();
    authStub.fiscalStatus.set(null);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AuthFacade, useValue: authStub },
      ],
    });
  });

  afterEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  it('con invoicing pendiente el CTA principal va al asistente de activación', async () => {
    const hrefs = await render(['invoicing']);
    expect(hrefs).toEqual(['/admin/invoicing/activation']);
  });

  it('con invoicing y payroll aparece además el CTA secundario al wizard fiscal', async () => {
    const hrefs = await render(['invoicing', 'payroll']);
    expect(hrefs[0]).toBe('/admin/invoicing/activation');
    expect(hrefs[1]).toBe('/admin/fiscal/wizard?areas=payroll');
    expect(hrefs.length).toBe(2);
  });

  it('sin invoicing el CTA va al wizard fiscal con las áreas pendientes', async () => {
    const hrefs = await render(['payroll']);
    expect(hrefs).toEqual(['/admin/fiscal/wizard?areas=payroll']);
  });

  it('organización con fiscal_scope STORE manda el CTA a la config DIAN por tienda', async () => {
    authStub.selectedAppType.set('ORG_ADMIN');
    authStub.fiscalScope.set('STORE');
    const hrefs = await render(['invoicing']);
    expect(hrefs).toEqual(['/admin/invoicing/dian-config']);
    authStub.selectedAppType.set('STORE_ADMIN');
  });

  async function mount(areas: FiscalArea[]) {
    pending.set(areas);
    const fixture = TestBed.createComponent(FiscalObligationBannerComponent);
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const expand = async () => {
      (el.querySelector('.dismissible-banner__toggle') as HTMLButtonElement).click();
      fixture.detectChanges();
      await fixture.whenStable();
    };
    return { fixture, el, expand };
  }

  it('aviso informativo (nómina): compacto en reposo y «No volver a mostrar» es definitivo', async () => {
    const { fixture, el } = await mount(['payroll']);
    expect(el.querySelector('.dismissible-banner--rest')).not.toBeNull();
    expect(el.querySelector('.dismissible-banner__detail')).toBeNull();
    chooseInBannerModal(() => fixture.detectChanges(), el, { forever: true });
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    expect(authStub.updateUserSettings).not.toHaveBeenCalled();
    const raw = JSON.parse(
      localStorage.getItem('vendix:banner-dismiss:7:store-3:fiscal-obligation')!,
    );
    expect(raw).toEqual(jasmine.objectContaining({ type: 'forever', version: 'suggestion' }));
    fixture.destroy();
    // Otra sugerencia (contabilidad) tampoco vuelve: la decisión es definitiva.
    const other = await mount(['accounting', 'payroll']);
    expect(other.el.querySelector('.dismissible-banner')).toBeNull();
  });

  it('obligación crítica (facturación por ingresos sobre UVT): sin casilla y se pospone como máximo 15 días', async () => {
    authStub.fiscalStatus.set({
      invoicing: { detector_signals: { revenue_over_uvt: true } },
    });
    const { fixture, el } = await mount(['invoicing']);
    expect(el.querySelector('.dismissible-banner--warning')).not.toBeNull();
    (el.querySelector('.dismissible-banner__close') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(bannerModalForever()).toBeNull();
    expect(bannerModalRadio('En un mes')).toBeNull();
    expect(bannerModalRadio('En 15 días')).not.toBeNull();
    bannerModalRadio('En 15 días')!.click();
    fixture.detectChanges();
    (Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Ocultar aviso',
    ) as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    const raw = JSON.parse(
      localStorage.getItem('vendix:banner-dismiss:7:store-3:fiscal-obligation')!,
    );
    expect(raw.type).toBe('snoozed');
    expect(raw.version).toBe('invoicing:critical');
    const days = (new Date(raw.until).getTime() - new Date(raw.at).getTime()) / 86_400_000;
    expect(days).toBe(15);
  });

  it('un «No volver a mostrar» de la sugerencia no silencia la obligación crítica', async () => {
    localStorage.setItem(
      'vendix:banner-dismiss:7:store-3:fiscal-obligation',
      JSON.stringify({ type: 'forever', at: new Date().toISOString(), version: 'suggestion' }),
    );
    authStub.fiscalStatus.set({
      invoicing: { detector_signals: { revenue_over_uvt: true } },
    });
    const { el } = await mount(['invoicing']);
    expect(el.querySelector('.dismissible-banner--warning')).not.toBeNull();
  });

  it('crítico: título y detalle de obligación y role="alert"; sugerencia: role="status"', async () => {
    const info = await mount(['invoicing']);
    const infoBanner = info.el.querySelector('.dismissible-banner') as HTMLElement;
    expect(infoBanner.getAttribute('role')).toBe('status');
    expect(infoBanner.querySelector('.dismissible-banner__title')?.textContent).toContain(
      'puede ayudarte',
    );
    authStub.fiscalStatus.set({
      invoicing: { detector_signals: { revenue_over_uvt: true } },
    });
    info.fixture.detectChanges();
    await info.fixture.whenStable();
    const banner = info.el.querySelector('.dismissible-banner') as HTMLElement;
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.querySelector('.dismissible-banner__title')?.textContent?.trim()).toBe(
      FISCAL_CRITICAL_TITLE,
    );
    expect(banner.querySelector('.dismissible-banner__summary')?.textContent?.trim()).toBe(
      FISCAL_CRITICAL_DETAIL,
    );
  });

  it('una obligación nueva vuelve a mostrar un aviso descartado', async () => {
    localStorage.setItem(
      'vendix:banner-dismiss:7:store-3:fiscal-obligation',
      JSON.stringify({ type: 'forever', at: new Date().toISOString(), version: 'payroll' }),
    );
    const silenced = await mount(['payroll']);
    expect(silenced.el.querySelector('.dismissible-banner')).toBeNull();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AuthFacade, useValue: authStub },
      ],
    });
    const renewed = await mount(['invoicing', 'payroll']);
    expect(renewed.el.querySelector('.dismissible-banner')).not.toBeNull();
  });

  it('descartado para siempre como sugerencia, vuelve a salir al volverse crítico', async () => {
    localStorage.setItem(
      'vendix:banner-dismiss:7:store-3:fiscal-obligation',
      JSON.stringify({ type: 'forever', at: new Date().toISOString(), version: 'invoicing' }),
    );
    const { fixture, el } = await mount(['invoicing']);
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    authStub.fiscalStatus.set({
      invoicing: { detector_signals: { revenue_over_uvt: true } },
    });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner--warning')).not.toBeNull();
  });

  it('crítico: el CTA corto «Activar» queda en reposo; informativo: no hay CTA corto', async () => {
    const info = await mount(['invoicing']);
    expect(info.el.querySelector('[bannerPrimary]')).toBeNull();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AuthFacade, useValue: authStub },
      ],
    });
    authStub.fiscalStatus.set({
      invoicing: { detector_signals: { revenue_over_uvt: true } },
    });
    const critical = await mount(['invoicing']);
    const primary = critical.el.querySelector(
      '.dismissible-banner__primary a[bannerPrimary]',
    ) as HTMLAnchorElement;
    expect(primary.textContent?.trim()).toBe('Activar');
    expect(primary.getAttribute('href')).toBe('/admin/invoicing/activation');
  });

  it('en el panel de organización el descarte usa org-<id> aunque la sesión traiga tienda', async () => {
    authStub.selectedAppType.set('ORG_ADMIN');
    const { fixture, el } = await mount(['payroll']);
    chooseInBannerModal(() => fixture.detectChanges(), el, { forever: true });
    await fixture.whenStable();
    expect(localStorage.getItem('vendix:banner-dismiss:7:org-1:fiscal-obligation')).not.toBeNull();
    expect(localStorage.getItem('vendix:banner-dismiss:7:store-3:fiscal-obligation')).toBeNull();
    authStub.selectedAppType.set('STORE_ADMIN');
  });

  for (const width of [320, 360]) {
    it(`crítico con «Activar» cabe en 60 px a ${width} px con X y «Ver más» enteros`, async () => {
      authStub.fiscalStatus.set({
        invoicing: { detector_signals: { revenue_over_uvt: true } },
      });
      const { el } = await mount(['invoicing', 'payroll']);
      const banner = el.querySelector('.dismissible-banner') as HTMLElement;
      const result = await phoneLayout(banner, {
        root: '.dismissible-banner',
        controls: [
          '.dismissible-banner__close',
          '.dismissible-banner__toggle',
          '[bannerPrimary]',
        ],
        width,
      });
      expect(result.viewportWidth).toBe(width);
      expect(result.height).toBeLessThanOrEqual(DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX);
      expect(result.clipped).toEqual([]);
    });
  }
});

describe('FiscalObligationBannerComponent posposición legacy (reloj falso)', () => {
  const pending = signal<FiscalArea[]>(['payroll']);
  const userSettings = signal<any>(null);
  const fiscalStatus = signal<any>(null);
  const authStub = {
    pendingFiscalObligations: pending,
    selectedAppType: signal<string>('STORE_ADMIN'),
    fiscalScope: signal<string>('STORE'),
    userSettings,
    fiscalStatus,
    userId: signal<number | null>(7),
    userStore: signal<any>({ id: 3 }),
    userOrganization: signal<any>({ id: 1 }),
  };

  /** Moves the fake clock in steps, flushing effects so timers re-arm. */
  function advance(ms: number): void {
    const step = 30 * 60_000;
    for (let left = ms; left > 0; left -= step) {
      jasmine.clock().tick(Math.min(step, left));
      TestBed.tick();
    }
  }

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-01T10:00:00Z'));
    localStorage.clear();
    pending.set(['payroll']);
    fiscalStatus.set(null);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AuthFacade, useValue: authStub },
      ],
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    jasmine.clock().uninstall();
    localStorage.clear();
    userSettings.set(null);
  });

  function shown(fixture: { detectChanges(): void; nativeElement: HTMLElement }): boolean {
    TestBed.tick();
    fixture.detectChanges();
    return fixture.nativeElement.querySelector('.dismissible-banner') !== null;
  }

  it('vuelve a mostrarse al vencer fiscal_banner_dismissed_until, sin recargar', () => {
    const until = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
    userSettings.set({ config: { fiscal_banner_dismissed_until: until } });
    const fixture = TestBed.createComponent(FiscalObligationBannerComponent);
    expect(shown(fixture)).toBeFalse();
    const raw = JSON.parse(
      localStorage.getItem('vendix:banner-dismiss:7:store-3:fiscal-obligation')!,
    );
    expect(raw).toEqual(
      jasmine.objectContaining({ type: 'snoozed', until, version: 'payroll' }),
    );
    advance(3 * 60 * 60_000 - 60_000);
    expect(shown(fixture)).toBeFalse();
    advance(2 * 60_000);
    expect(shown(fixture)).toBeTrue();
  });

  it('una posposición legacy ya vencida o con aviso crítico no oculta nada', () => {
    userSettings.set({
      config: { fiscal_banner_dismissed_until: new Date(Date.now() - 1000).toISOString() },
    });
    const expired = TestBed.createComponent(FiscalObligationBannerComponent);
    expect(shown(expired)).toBeTrue();
    expired.destroy();

    pending.set(['invoicing']);
    fiscalStatus.set({ invoicing: { detector_signals: { revenue_over_uvt: true } } });
    userSettings.set({
      config: {
        fiscal_banner_dismissed_until: new Date(Date.now() + 60 * 60_000).toISOString(),
      },
    });
    const critical = TestBed.createComponent(FiscalObligationBannerComponent);
    expect(shown(critical)).toBeTrue();
    expect(localStorage.length).toBe(0);
  });
});
