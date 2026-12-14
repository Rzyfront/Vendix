import { TestBed } from '@angular/core/testing';
import {
  ActivatedRouteSnapshot,
  Router,
  RouterStateSnapshot,
  UrlTree,
  provideRouter,
} from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { AuthGuard, PARTNER_ACCOUNT_ORG_PANEL_BLOCKED } from './auth.guard';
import { AuthFacade } from '../store/auth/auth.facade';
import { ConfigFacade } from '../store/config/config.facade';
import { ToastService } from '../../shared/components/toast/toast.service';
import { SessionService } from '../services/session.service';

/**
 * C1 (Vendix Factura API): the partner app (API_PARTNER_ADMIN) only admits
 * owner/admin, the organization and store panels keep their rules, and a
 * partner account never stays in the organization panel (K1/K2).
 */
describe('AuthGuard — admin environments', () => {
  let guard: AuthGuard;
  let router: Router;
  let environment: string;
  let roles: string[];
  let user: any;
  let toast: jasmine.SpyObj<ToastService>;
  let logout: jasmine.Spy;

  beforeEach(() => {
    localStorage.removeItem('vendix_logged_out_recently');
    environment = 'API_PARTNER_ADMIN';
    roles = ['owner'];
    user = { id: 1, organizations: { account_type: 'API_PARTNER' } };
    toast = jasmine.createSpyObj('ToastService', ['error', 'warning']);
    logout = jasmine.createSpy('logout');

    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: {
            isAuthenticated: () => true,
            getRoles: () => roles,
            getCurrentUser: () => user,
            logout,
          },
        },
        {
          provide: ConfigFacade,
          useValue: {
            getCurrentConfig: () => ({ domainConfig: { environment } }),
          },
        },
        { provide: ToastService, useValue: toast },
        {
          provide: SessionService,
          useValue: {
            isTerminating: () => false,
            shouldSuppressNotifications: () => false,
          },
        },
      ],
    });
    guard = TestBed.inject(AuthGuard);
    router = TestBed.inject(Router);
  });

  function activate(url: string): Promise<boolean | UrlTree> {
    return firstValueFrom(
      guard.canActivate(
        {} as ActivatedRouteSnapshot,
        { url } as RouterStateSnapshot,
      ),
    );
  }

  function redirectOf(result: boolean | UrlTree): string | boolean {
    return result instanceof UrlTree ? router.serializeUrl(result) : result;
  }

  describe('partner app (API_PARTNER_ADMIN)', () => {
    it('lets the partner owner into its merchants', async () => {
      expect(await activate('/admin/merchants')).toBeTrue();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('lets an admin of the partner in too', async () => {
      roles = ['admin'];
      expect(await activate('/admin/merchants')).toBeTrue();
    });

    it('rejects a manager', async () => {
      roles = ['manager'];
      const result = await activate('/admin/merchants');
      expect(result).not.toBeTrue();
      expect(redirectOf(result)).toBe('/admin/dashboard');
      expect(toast.error).toHaveBeenCalledWith(
        'No tienes permisos para acceder a esta página',
      );
      expect(logout).not.toHaveBeenCalled();
    });
  });

  describe('organization panel (ORG_ADMIN)', () => {
    beforeEach(() => {
      environment = 'ORG_ADMIN';
      user = { id: 2, organizations: { account_type: 'MULTI_STORE_ORG' } };
    });

    it('keeps admitting owner and admin', async () => {
      expect(await activate('/admin/dashboard')).toBeTrue();
      roles = ['admin'];
      expect(await activate('/admin/stores')).toBeTrue();
    });

    it('rejects an accountant (option A: the accountant works from the store panel)', async () => {
      roles = ['accountant'];
      const result = await activate('/admin/dashboard');
      expect(result).not.toBeTrue();
      expect(redirectOf(result)).toBe('/admin/dashboard');
      expect(toast.error).toHaveBeenCalledWith(
        'No tienes permisos para acceder a esta página',
      );
    });

    it('keeps rejecting a manager', async () => {
      roles = ['manager'];
      expect(await activate('/admin/dashboard')).not.toBeTrue();
      expect(logout).not.toHaveBeenCalled();
    });

    it('closes the session of a partner account instead of opening the panel', async () => {
      user = { id: 1, organizations: { account_type: 'API_PARTNER' } };
      const result = await activate('/admin/dashboard');
      expect(redirectOf(result)).toBe('/auth/login');
      expect(toast.error).toHaveBeenCalledWith(PARTNER_ACCOUNT_ORG_PANEL_BLOCKED);
      expect(logout).toHaveBeenCalledTimes(1);
    });
  });

  describe('store panel (STORE_ADMIN)', () => {
    beforeEach(() => {
      environment = 'STORE_ADMIN';
      user = { id: 3, organizations: { account_type: 'SINGLE_STORE' } };
    });

    it('keeps admitting staff roles', async () => {
      roles = ['manager'];
      expect(await activate('/admin/dashboard')).toBeTrue();
      roles = ['cashier'];
      expect(await activate('/admin/pos')).toBeTrue();
    });

    it('keeps rejecting a customer', async () => {
      roles = ['customer'];
      expect(await activate('/admin/dashboard')).not.toBeTrue();
      expect(logout).not.toHaveBeenCalled();
    });

    // C5 (Parte C): `accountant` cuenta como rol de admin, igual que fiscal_supervisor.
    it('admits the accountant role and does not treat accountant+carrier as carrier-only', async () => {
      roles = ['accountant'];
      expect(await activate('/admin/dashboard')).toBeTrue();
      roles = ['accountant', 'carrier'];
      expect(await activate('/admin/dashboard')).toBeTrue();
      roles = ['carrier'];
      expect(await activate('/admin/dashboard')).not.toBeTrue();
    });
  });
});
