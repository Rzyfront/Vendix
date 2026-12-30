import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { AccessGateService } from '../services/access-gate.service';
import { MenuFilterService } from '../services/menu-filter.service';
import { loyaltyGuard } from './loyalty.guard';

describe('loyaltyGuard (QUI-1492)', () => {
  const enter = (offered: boolean) => {
    let loaded = false;
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AccessGateService,
          useValue: {
            ensureLoaded: async () => void (loaded = true),
            // Before the answer arrives nobody knows: asking early would close it.
            loyaltyAvailable: () => loaded && offered,
          },
        },
        {
          provide: MenuFilterService,
          useValue: { currentMenuTree: () => [], firstActiveModuleRoute: () => '/admin/pos' },
        },
        { provide: Router, useValue: { parseUrl: (url: string) => url } },
      ],
    });
    return TestBed.runInInjectionContext(() => loyaltyGuard({} as never, {} as never));
  };

  it('apagada, el enlace directo lleva a la primera pantalla de la persona', async () => {
    expect(await enter(false)).toBe('/admin/pos' as never);
  });

  it('ofrecida a la tienda, espera la respuesta y entra', async () => {
    expect(await enter(true)).toBeTrue();
  });
});
