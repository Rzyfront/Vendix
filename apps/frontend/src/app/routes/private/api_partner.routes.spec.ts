import { TestBed } from '@angular/core/testing';
import { Route, provideRouter } from '@angular/router';
import { apiPartnerRoutes } from './api_partner.routes';
import { AuthGuard } from '../../core/guards/auth.guard';
import { onboardingGuard } from '../../core/guards/onboarding.guard';
import { ADMIN_LAYOUT_CONFIG_KEY } from '../../private/layouts/organization-admin/organization-admin-layout.component';
import { API_PARTNER_LAYOUT } from '../../private/modules/api-partner/api-partner-layout.config';
import { AuthFacade } from '../../core/store/auth/auth.facade';
import { legacyMyProfileLinkGuard } from '../../shared/components/my-profile/my-profile.routes';
import { PartnerKeysPageComponent } from '../../private/modules/api-partner/partner-keys/keys-page.component';

/** S18 — the partner app (API_PARTNER_ADMIN) on the organization layout. */
describe('apiPartnerRoutes', () => {
  const root = apiPartnerRoutes[0];
  const child = (path: string): Route | undefined =>
    root.children?.find((r) => r.path === path);

  it('mounts on /admin with the org guards and the partner menu', () => {
    expect(apiPartnerRoutes.length).toBe(1);
    expect(root.path).toBe('admin');
    expect(root.canActivate).toEqual([AuthGuard, onboardingGuard]);
    expect(root.canActivateChild).toEqual([legacyMyProfileLinkGuard, onboardingGuard]);
    expect(root.data?.[ADMIN_LAYOUT_CONFIG_KEY]).toBe(API_PARTNER_LAYOUT);
  });

  it('every menu entry has its route, and the admin landing goes to Comercios', () => {
    for (const item of API_PARTNER_LAYOUT.menuItems) {
      const path = item.route!.replace('/admin/', '');
      expect(child(path)).withContext(path).toBeDefined();
    }
    expect(child('')?.redirectTo).toBe('merchants');
    expect(child('dashboard')?.redirectTo).toBe('merchants');
    expect(child('**')?.redirectTo).toBe('merchants');
  });

  it('the ficha of a comercio and the link of the expiry e-mail (A7)', () => {
    expect(child('merchants/:id')?.loadComponent).toBeDefined();
    expect(child('subscriptions/stores/:id')?.redirectTo).toBe('merchants/:id');
  });

  it('«Llaves» loads the keys page', async () => {
    const component: any = await child('keys')!.loadComponent!();
    expect(component).toBe(PartnerKeysPageComponent);
  });

  it('«Documentos» has its list and the detail of a document', () => {
    expect(child('documents')?.loadComponent).toBeDefined();
    expect(child('documents/:id')?.loadComponent).toBeDefined();
  });

  it('«Cuenta» shows the account without AI', async () => {
    const component = await child('account')!.loadComponent!();
    TestBed.configureTestingModule({
      imports: [component as any],
      providers: [
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: {
            userOrganizationName: () => 'Aliado SAS',
            userName: () => 'Ana Pérez',
            userEmail: () => 'ana@aliado.co',
            logout: jasmine.createSpy('logout'),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(component as any);
    fixture.detectChanges();
    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Aliado SAS');
    expect(text).toContain('ana@aliado.co');
    expect(text).toContain('Vendix Factura API');
    expect(text).toContain('sin tope de documentos');
    expect(text.toLowerCase()).not.toMatch(/\bvex|\bia\b|inteligencia artificial/);
  });
});
