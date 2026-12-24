import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { firstValueFrom, of, take } from 'rxjs';

import { AccessGateService } from '../../../core/services/access-gate.service';
import { IndustryPaywallService } from '../../../core/services/industry-paywall.service';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { SubscriptionAccessService } from '../../../core/services/subscription-access.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { STORE_ADMIN_MENU_ITEMS } from './store-admin-menu-items';

/** Herramientas → Vendix Print: solo para quien configura las impresoras. */
describe('STORE_ADMIN menu — Herramientas', () => {
  const tools = async (
    permissions: string[],
    panelUi: Record<string, boolean>,
  ): Promise<string[] | undefined> => {
    const keys = Object.keys(panelUi).filter((key) => panelUi[key]);
    const organization = { operating_scope: 'STORE', fiscal_scope: 'STORE' };
    TestBed.configureTestingModule({
      providers: [
        {
          provide: AuthFacade,
          useValue: {
            getVisibleModules$: () => of(keys),
            userStoreType$: of('physical'),
            userIndustries$: of(['retail']),
            storeSettings$: of({}),
            userOrganization$: of(organization),
            activeFiscalAreas$: of([]),
            currentAppPanelUi$: of(panelUi),
            userPermissions$: of(permissions),
            fiscalScope: signal('STORE'),
            operatingScope: signal('STORE'),
            activeFiscalAreas: signal([]),
            fiscalStatus: signal(null),
            storeSettings: signal({}),
            userIndustries: signal(['retail']),
            userStoreType: signal('physical'),
            currentAppPanelUi: signal(panelUi),
            selectedAppType: signal('STORE_ADMIN'),
            storeHasPqrs: signal(false),
            hasPermission: (p: string) => permissions.includes(p),
            hasAnyPermission: (list: string[]) => list.some((p) => permissions.includes(p)),
            hasAnyRole: () => false,
            isModuleVisible: (key: string) => keys.includes(key),
            isOwner: () => false,
            isAdmin: () => false,
          },
        },
        {
          provide: AccessGateService,
          useValue: {
            mode: signal('audit'),
            industries: signal(null),
            orgPanelUi: signal(null),
            currentPlan: signal(null),
            report: () => undefined,
            currentApp: () => 'STORE_ADMIN',
            ensureLoaded: () => Promise.resolve(),
          },
        },
        { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
        { provide: ToastService, useValue: {} },
        { provide: IndustryPaywallService, useValue: {} },
        { provide: Router, useValue: { navigated: false } },
      ],
    });
    const menu = await firstValueFrom(
      TestBed.inject(MenuFilterService)
        .filterMenuItems([...STORE_ADMIN_MENU_ITEMS])
        .pipe(take(1)),
    );
    return menu
      .find((item) => item.label === 'Herramientas')
      ?.children?.map((child) => child.label);
  };

  it('quien configura las impresoras ve Vendix Print, también con un panel guardado de antes', async () => {
    expect(await tools(['store:vendix_print:read'], { pos: true })).toEqual(['Vendix Print']);
  });

  it('la tienda la puede apagar desde su panel', async () => {
    expect(
      await tools(['store:vendix_print:read'], { pos: true, tools_vendix_print: false }),
    ).toBeUndefined();
  });

  it('quien solo imprime no ve Herramientas, aunque su panel la tenga encendida', async () => {
    expect(
      await tools(['store:vendix_print:print'], { pos: true, tools_vendix_print: true }),
    ).toBeUndefined();
  });
});
