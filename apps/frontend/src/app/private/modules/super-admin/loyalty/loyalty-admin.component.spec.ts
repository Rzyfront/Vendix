import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { DialogService, ToastService } from '../../../../shared/components';
import { LoyaltyAdminComponent } from './loyalty-admin.component';
import { LoyaltyAdminService } from './loyalty-admin.service';

const STORE = { store_id: 7, name: 'Sol', organization_name: 'Org', enabled: false, allowed: false };
const OFF = { enabled: false, all_stores: false, google: false, mute_reward_ready: false, mute_reward_expiring: false };
const HEALTH = { late_sales: 3, unbalanced_cards: 0, google: null };

describe('Súper administrador · tarjeta de fidelidad (QUI-1492)', () => {
  let api: jasmine.SpyObj<LoyaltyAdminService>;
  let dialog: jasmine.SpyObj<DialogService>;

  async function mount(platform = OFF) {
    api = jasmine.createSpyObj<LoyaltyAdminService>('LoyaltyAdminService', ['platform', 'update', 'stores', 'setAllowed', 'issuers', 'health']);
    api.platform.and.returnValue(of(platform));
    api.health.and.returnValue(of(HEALTH));
    api.update.and.returnValue(of({}));
    api.issuers.and.returnValue(of([]));
    api.setAllowed.and.returnValue(of({}));
    api.stores.and.returnValue(of({ stores: [STORE], total: 1 }));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      imports: [LoyaltyAdminComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: LoyaltyAdminService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error']) },
      ],
    });
    const fixture = TestBed.createComponent(LoyaltyAdminComponent);
    await fixture.whenStable();
    return fixture;
  }
  const switchOf = (page: LoyaltyAdminComponent, key: string) =>
    page['switches'].find((item) => item.key === key)!;

  it('nace apagada y no nombra Apple', async () => {
    const fixture = await mount();
    const page = fixture.nativeElement as HTMLElement;
    expect(fixture.componentInstance.platform()).toEqual(OFF);
    expect(page.textContent).toContain('Sol');
    expect(page.textContent).not.toMatch(/apple/i);
  });

  it('cada interruptor pregunta antes; al cancelar vuelve a su lugar', async () => {
    const { componentInstance: page } = await mount();
    dialog.confirm.and.resolveTo(false);
    await page.turn(switchOf(page, 'enabled'), true);
    expect(api.update).not.toHaveBeenCalled();
    expect(page.platform()).toEqual(OFF);
    dialog.confirm.and.resolveTo(true);
    await page.turn(switchOf(page, 'enabled'), true);
    expect(api.update).toHaveBeenCalledOnceWith({ enabled: true });
    expect(page.platform()).toEqual({ ...OFF, enabled: true });
  });

  it('apagada no revisa nada; encendida muestra cómo va, y Google solo si está encendido', async () => {
    let page = (await mount()).nativeElement as HTMLElement;
    expect(api.health).not.toHaveBeenCalled();
    expect(page.querySelector('[data-testid="loyalty-health"]')).toBeNull();

    TestBed.resetTestingModule();
    const fixture = await mount({ ...OFF, enabled: true });
    page = fixture.nativeElement as HTMLElement;
    const section = () => page.querySelector('[data-testid="loyalty-health"]')!.textContent!;
    expect(section()).toContain('siguen sin revisar');
    expect(section()).toContain('coinciden con el historial de cada tarjeta');
    expect(section()).not.toContain('Google');

    api.health.and.returnValue(of({ ...HEALTH, google: { waiting: 4, stuck: 1, limited: 0 } }));
    fixture.componentInstance.check();
    await fixture.whenStable();
    expect(section()).toContain('Fallaron varias veces');
  });

  it('si la revisión falla, lo dice y el resto de la pantalla sigue', async () => {
    const fixture = await mount({ ...OFF, enabled: true });
    api.health.and.returnValue(throwError(() => new Error('red')));
    fixture.componentInstance.check();
    await fixture.whenStable();
    const page = fixture.nativeElement as HTMLElement;
    expect(page.querySelector('[data-testid="loyalty-health"] [role="alert"]')).not.toBeNull();
    expect(page.textContent).toContain('Sol');
  });

  it('silencia un aviso sin tocar lo demás', async () => {
    const { componentInstance: page } = await mount();
    dialog.confirm.and.resolveTo(true);
    await page.turn(switchOf(page, 'mute_reward_ready'), true);
    expect(api.update).toHaveBeenCalledOnceWith({ mute_reward_ready: true });
    expect(page.platform()).toEqual({ ...OFF, mute_reward_ready: true });
  });

  it('permitir en todas vuelve a leer la lista', async () => {
    const { componentInstance: page } = await mount();
    dialog.confirm.and.resolveTo(true);
    api.stores.calls.reset();
    await page.turn(switchOf(page, 'all_stores'), true);
    expect(api.stores).toHaveBeenCalledTimes(1);
  });

  it('permite una tienda; si falla, la deja como estaba', async () => {
    const { componentInstance: page } = await mount();
    page.allow(STORE, true);
    expect(api.setAllowed).toHaveBeenCalledOnceWith(7, true);
    expect(page.stores()?.[0].allowed).toBeTrue();
    page.stores.set([STORE]);
    api.setAllowed.and.returnValue(throwError(() => new Error('red')));
    page.allow(STORE, true);
    expect(page.stores()?.[0].allowed).toBeFalse();
  });
});
