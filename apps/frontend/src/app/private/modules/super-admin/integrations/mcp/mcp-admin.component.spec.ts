import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { DialogService, ToastService } from '../../../../../shared/components';
import { McpAdminComponent } from './mcp-admin.component';
import { McpAdminService } from './mcp-admin.service';

const STORE = { store_id: 7, name: 'Sol', organization_name: 'Org', enabled: true, blocked: false };

describe('Súper administrador · conexiones de inteligencia artificial (QUI-1385)', () => {
  let api: jasmine.SpyObj<McpAdminService>;
  let dialog: jasmine.SpyObj<DialogService>;

  async function mount() {
    api = jasmine.createSpyObj<McpAdminService>('McpAdminService', ['enabled', 'setEnabled', 'stores', 'setBlocked']);
    api.enabled.and.returnValue(of(false));
    api.setEnabled.and.returnValue(of({}));
    api.setBlocked.and.returnValue(of({}));
    api.stores.and.returnValue(of({ stores: [STORE], total: 1 }));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      imports: [McpAdminComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: McpAdminService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error']) },
      ],
    });
    const fixture = TestBed.createComponent(McpAdminComponent);
    await fixture.whenStable();
    return fixture;
  }

  it('el interruptor general pregunta antes; al cancelar vuelve a su lugar', async () => {
    const { componentInstance: page } = await mount();
    dialog.confirm.and.resolveTo(false);
    await page.turn(true);
    expect(api.setEnabled).not.toHaveBeenCalled();
    expect(page.enabled()).toBeFalse();
    dialog.confirm.and.resolveTo(true);
    await page.turn(true);
    expect(api.setEnabled).toHaveBeenCalledOnceWith(true);
    expect(page.enabled()).toBeTrue();
  });

  it('apaga una tienda; si falla, la deja como estaba', async () => {
    const fixture = await mount();
    const page = fixture.componentInstance;
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Sol');
    page.allow(STORE, false);
    expect(api.setBlocked).toHaveBeenCalledOnceWith(7, true);
    expect(page.stores()?.[0].blocked).toBeTrue();
    page.stores.set([STORE]);
    api.setBlocked.and.returnValue(throwError(() => new Error('red')));
    page.allow(STORE, false);
    expect(page.stores()?.[0].blocked).toBeFalse();
  });
});
