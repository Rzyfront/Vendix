import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Actions } from '@ngrx/effects';
import { Store } from '@ngrx/store';

import { DialogService } from '../../shared/components/dialog/dialog.service';
import { MenuFilterService } from './menu-filter.service';
import { VexiPosBridgeService } from './vexi-pos-bridge.service';
import { VexiUiCommandService } from './vexi-ui-command.service';
import { VexiUiHostRegistry } from './vexi-ui-host.registry';

describe('VexiUiCommandService · módulos que la tienda no tiene ofrecidos (QUI-1492)', () => {
  const diagnosis = { visible: false, blockedBy: 'permission', detail: 'No disponible.', fixPath: null };
  let router: jasmine.SpyObj<Router>;
  let menu: jasmine.SpyObj<MenuFilterService>;
  let service: VexiUiCommandService;

  beforeEach(() => {
    router = jasmine.createSpyObj<Router>('Router', ['navigate']);
    menu = jasmine.createSpyObj<MenuFilterService>('MenuFilterService', ['diagnoseModule', 'isHiddenByPerson']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: Router, useValue: router },
        { provide: MenuFilterService, useValue: menu },
        ...[VexiPosBridgeService, VexiUiHostRegistry, Store, Actions, DialogService].map((provide) => ({
          provide,
          useValue: {},
        })),
      ],
    });
    service = TestBed.inject(VexiUiCommandService);
  });

  for (const command of ['ui_explain_module', 'ui_why_hidden', 'ui_navigate']) {
    it(`${command} responde como si no existiera y no navega`, async () => {
      menu.diagnoseModule.and.returnValue({ ...diagnosis, unlisted: true } as never);
      const answer = await service.execute(command, { module_key: 'marketing_loyalty' });
      expect(JSON.parse(answer).error).toContain('No encontré un módulo');
      expect(answer).not.toContain('Fidelidad');
      expect(router.navigate).not.toHaveBeenCalled();
    });
  }

  it('un módulo oculto por otra razón sí se explica', async () => {
    menu.diagnoseModule.and.returnValue(diagnosis as never);
    const answer = JSON.parse(await service.execute('ui_why_hidden', { module_key: 'marketing_loyalty' }));
    expect(answer).toEqual(jasmine.objectContaining({ label: 'Fidelidad', detail: 'No disponible.' }));
  });
});
