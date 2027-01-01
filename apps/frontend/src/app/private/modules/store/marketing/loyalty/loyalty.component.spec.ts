import { provideZonelessChangeDetection, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { LoyaltyConfigureComponent } from './components/loyalty-configure.component';
import { LoyaltyDesignComponent } from './components/loyalty-design.component';
import { LoyaltyItemsPickerComponent } from './components/loyalty-items-picker.component';
import { LoyaltyNoticesComponent } from './components/loyalty-notices.component';
import { LoyaltyOfferComponent } from './components/loyalty-offer.component';
import { LoyaltyStoresComponent } from './components/loyalty-stores.component';
import { LoyaltyComponent } from './loyalty.component';
import type { LoyaltyEditorStore } from './services/loyalty-editor.store';
import { LoyaltyPosterService } from './services/loyalty-poster.service';
import {
  LoyaltyService,
  type LoyaltyNoticeSettings,
  type LoyaltyNoticeTemplate,
  type LoyaltyOverview,
  type LoyaltyProgram,
  type LoyaltyRules,
  type LoyaltySettings,
} from './services/loyalty.service';
import { By } from '@angular/platform-browser';
import { type Route, type Routes } from '@angular/router';
import { storeAdminRoutes } from '../../../../../routes/private/store_admin.routes';

const findRoute = (routes: Routes, path: string): Route | undefined => {
  for (const route of routes) {
    const found = route.path === path ? route : findRoute(route.children ?? [], path);
    if (found) return found;
  }
  return undefined;
};

const RULES: LoyaltyRules = {
  earn_mode: 'purchase', min_purchase: 15000, amount_per_stamp: null, max_stamps_per_sale: 1, stamps_required: 8,
  welcome_stamps: 1, cooldown_minutes: 240, inactivity_months: null, reward_type: 'product', reward_product_id: 5,
  reward_variant_id: null, reward_value: null, reward_max_discount: null, claim_days: 30, on_complete: 'restart',
  terms_text: null, earn_product_ids: [], earn_category_ids: [],
};
const DESIGN = {
  name: 'Tarjeta', card_title: null, bg_color: '#A5301E', fg_color: '#FFFFFF', accent_color: '#FFFFFF', icon: 'star',
};
const STORE = { id: 1, name: 'La Brasa', timezone: 'America/Bogota', logo_url: null, brand_color: null };
const PROGRAM: LoyaltyProgram = {
  id: 9, status: 'active', version: 1, is_owner: true, owner_store_name: 'La Brasa', ends_on: null, design: DESIGN,
  rules: RULES, reward_label: 'Hamburguesa gratis',
  reward_product: { id: 5, name: 'Hamburguesa', available: true, variant_name: null }, earn_products: [],
  earn_categories: [], conditions: ['Sumas 1 sello.'], missing: null, counts: { cards: 4, half_way: 3, live_rewards: 2 },
  stores: [{ store_id: 1, name: 'La Brasa', is_active: true, is_owner: true, reward_product: null, earn_products: [] }],
};
const DRAFT: LoyaltyProgram = { ...PROGRAM, status: 'draft', counts: { cards: 0, half_way: 0, live_rewards: 0 } };
const BRANCH = {
  store_id: 2, name: 'Sede Norte', is_active: true, is_owner: false, earn_products: [],
  reward_product: { id: 50, name: 'Hamburguesa Norte', available: true, variant_id: null },
};
const SETTINGS: LoyaltySettings = {
  enabled: true, offer_on_store_qr: true, offer_after_checkout: true, offer_own_qr: true, redeem_requires_card: false,
  own_qr: {
    url: 'https://uno.example.com/fidelidad', generated_at: '2027-07-01T15:00:00Z',
    current_url: 'https://uno.example.com/fidelidad', outdated: false,
  },
};
const NOTICES: LoyaltyNoticeSettings = { channel: null, template_id: null, per_week: 2, away_days: 30 };
const TEMPLATES: LoyaltyNoticeTemplate[] = [
  { id: 71, name: 'aviso_tarjeta', language: 'es', problem: null },
  { id: 72, name: 'corta', language: 'es', problem: 'La plantilla debe tener solo dos datos en el texto.' },
];
const ESTIMATE = {
  reward_cost: 9000, cost_basis: 'cost' as const, sales_per_reward: 210000, sales_basis: 'history' as const, percent: 4.3,
};

describe('Marketing › Fidelidad · Configurar (QUI-1492)', () => {
  let api: jasmine.SpyObj<LoyaltyService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  let poster: jasmine.SpyObj<LoyaltyPosterService>;
  let fixture: ComponentFixture<LoyaltyComponent>;
  let page: LoyaltyComponent;
  let editor: LoyaltyEditorStore;
  let el: HTMLElement;

  async function mount(
    program: LoyaltyProgram | null = PROGRAM,
    {
      settings = SETTINGS,
      permissions = ['store:loyalty:read', 'store:loyalty:manage'],
      previous = null as LoyaltyOverview['previous'],
      notices = NOTICES,
      templates = TEMPLATES,
    } = {},
  ) {
    const overview: LoyaltyOverview = {
      store: STORE, program, previous, has_past_cards: previous !== null,
      example: { design: DESIGN, rules: { ...RULES, reward_product_id: null } },
    };
    api = jasmine.createSpyObj<LoyaltyService>('LoyaltyService', [
      'overview', 'settings', 'saveSettings', 'ownQr', 'create', 'update', 'estimate', 'activate', 'pause', 'end',
      'clearEnd', 'candidates', 'share', 'unshare', 'products', 'earnProducts', 'categories', 'cards',
      'noticeSettings', 'saveNoticeSettings', 'noticeTemplates',
    ]);
    api.overview.and.returnValue(of(overview));
    api.settings.and.returnValue(of(settings));
    api.noticeSettings.and.returnValue(of(notices));
    api.noticeTemplates.and.returnValue(of(templates));
    api.saveNoticeSettings.and.callFake((change) => of({ ...notices, ...change }));
    api.estimate.and.returnValue(of(ESTIMATE));
    api.products.and.returnValue(of([]));
    api.earnProducts.and.returnValue(of([]));
    api.categories.and.returnValue(of([]));
    api.cards.and.returnValue(of({ cards: [], total: 0 }));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning', 'info']);
    poster = jasmine.createSpyObj<LoyaltyPosterService>('LoyaltyPosterService', ['print']);
    poster.print.and.resolveTo();
    TestBed.configureTestingModule({
      imports: [LoyaltyComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: LoyaltyService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        { provide: LoyaltyPosterService, useValue: poster },
        { provide: AuthFacade, useValue: { hasPermission: (name: string) => permissions.includes(name) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (value: number) => `$${value}`, currencyDecimals: signal(0), currencySymbol: signal('$'),
            currencyCode: signal('COP'), currencyFormatStyle: signal('dot_comma'), loadCurrency: async () => undefined,
          },
        },
      ],
    });
    fixture = TestBed.createComponent(LoyaltyComponent);
    page = fixture.componentInstance;
    editor = page['editor'];
    el = fixture.nativeElement;
    await fixture.whenStable();
  }
  const find = (id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const warns = () => {
    // Karma toma cualquier `beforeunload` como una recarga de la página de pruebas.
    const karmaUnload = window.onbeforeunload;
    window.onbeforeunload = null;
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    window.onbeforeunload = karmaUnload;
    return event.defaultPrevented;
  };
  const child = <T>(type: new (...args: never[]) => T): T =>
    fixture.debugElement.query(By.directive(type)).componentInstance as T;

  it('la primera vez abre con el ejemplo, sin activar, y dice qué falta', async () => {
    await mount(null, { settings: { ...SETTINGS, enabled: false } });
    expect(page.badge().text).toBe('Sin activar');
    expect(find('loyalty-estimate')!.textContent).toContain('Escoge el producto que se gana.');
    page.run('activate');
    expect(toast.warning).toHaveBeenCalledOnceWith('Escoge el producto que se gana.');
    expect(page.activating()).toBeFalse();
    expect(el.textContent).not.toMatch(/apple/i);
  });

  it('la vista previa cambia al instante, sin guardar', async () => {
    await mount();
    editor.form.patchValue({ stamps_required: 12, bg_color: '#1F2937' });
    await fixture.whenStable();
    const card = find('loyalty-preview')!;
    expect(card.textContent).toContain('3 de 12');
    expect(card.style.backgroundColor).toBe('rgb(31, 41, 55)');
    expect(api.update).not.toHaveBeenCalled();
    expect(page.actions().find(({ id }) => id === 'save')!.disabled).toBeFalse();
  });

  it('un color que no se lee no se guarda, y la propuesta lo arregla', async () => {
    await mount();
    editor.form.patchValue({ fg_color: '#B04030' });
    await fixture.whenStable();
    expect(find('loyalty-contrast-fg_color')).not.toBeNull();
    expect(await editor.save()).toBeFalse();
    expect(api.update).not.toHaveBeenCalled();
    const [warning] = child(LoyaltyDesignComponent).warnings();
    child(LoyaltyDesignComponent).use(warning.key, warning.proposal!);
    await fixture.whenStable();
    expect(find('loyalty-contrast-fg_color')).toBeNull();
    expect(editor.problem()).toBeNull();
  });

  it('la paleta y el código del color se actualizan entre sí', async () => {
    await mount();
    const palette = el.querySelector<HTMLInputElement>('input[type="color"]')!;
    const code = palette.parentElement!.querySelector<HTMLInputElement>('app-input input')!;
    const type = async (field: HTMLInputElement, value: string) => {
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await fixture.whenStable();
    };
    await type(palette, '#0000aa');
    expect(code.value).toBe('#0000AA');
    expect(editor.design().bg_color).toBe('#0000AA');
    await type(code, '#1F2937');
    expect(palette.value).toBe('#1f2937');
    editor.fill();
    await fixture.whenStable();
    expect([palette.value, code.value]).toEqual(['#a5301e', '#A5301E']);
  });

  it('salir con cambios sin guardar pregunta; sin cambios, no', async () => {
    await mount();
    const route = findRoute(storeAdminRoutes, 'loyalty')!;
    const leave = () => (route.canDeactivate![0] as (page: LoyaltyComponent | null) => unknown)(page);
    expect(await leave()).toBeTrue();
    expect(dialog.confirm).not.toHaveBeenCalled();
    editor.form.patchValue({ stamps_required: 12 });
    dialog.confirm.and.resolveTo(false);
    expect(await leave()).toBeFalse();
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain('Si sales, se perderán');
    expect(editor.rules().stamps_required).toBe(12);
    dialog.confirm.and.resolveTo(true);
    expect(await leave()).toBeTrue();
  });

  it('abrir la pantalla con el ejemplo y salir no pregunta', async () => {
    await mount(null);
    expect(page.canLeave()).toBeTrue();
  });

  it('recargar o cerrar la pestaña avisa solo si hay cambios que se pueden guardar', async () => {
    await mount();
    expect(warns()).toBeFalse();
    editor.form.patchValue({ stamps_required: 12 });
    expect(warns()).toBeTrue();
    editor.fill();
    expect(warns()).toBeFalse();
    editor.form.patchValue({ stamps_required: 12 });
    fixture.destroy();
    expect(warns()).toBeFalse();
  });

  it('quien no puede cambiar la tarjeta no recibe el aviso al recargar', async () => {
    await mount({ ...PROGRAM, is_owner: false });
    editor.form.patchValue({ stamps_required: 12 });
    expect(warns()).toBeFalse();
  });

  it('los productos que suman se buscan aparte de los que sirven de premio', async () => {
    await mount({ ...PROGRAM, rules: { ...RULES, earn_mode: 'product' } });
    api.products.calls.reset();
    const picker = fixture.debugElement.queryAll(By.directive(LoyaltyItemsPickerComponent))
      .map(({ componentInstance }) => componentInstance as LoyaltyItemsPickerComponent)
      .find((item) => item.kind() === 'products')!;
    picker['search$'].next('queso');
    await new Promise((done) => setTimeout(done, 300));
    expect(api.earnProducts).toHaveBeenCalledOnceWith('queso', undefined);
    expect(api.products).not.toHaveBeenCalled();
  });

  it('muestra el costo antes de activar y pide aceptar el uso de la marca', async () => {
    await mount(DRAFT);
    api.activate.and.returnValue(of(PROGRAM));
    await new Promise((done) => setTimeout(done, 450));
    await fixture.whenStable();
    page.run('activate');
    expect(page.activating()).toBeTrue();
    expect(page.cost()).toBe('Cada premio cuesta unos $9000 por cada $210000 vendidos (4,3 %).');
    expect(page.canActivate()).toBeFalse();
    page.brand.set(true);
    await page.activate();
    expect(api.activate).toHaveBeenCalledOnceWith(9, true);
    expect(page.activating()).toBeFalse();
    expect(page.badge().text).toBe('Activa');
  });

  it('cambiar reglas avisa que las tarjetas empezadas no cambian; el diseño no pregunta', async () => {
    await mount();
    api.update.and.returnValue(of({ ...PROGRAM, version: 2, rules: { ...RULES, stamps_required: 10 } }));
    dialog.confirm.and.resolveTo(false);
    editor.form.patchValue({ stamps_required: 10 });
    expect(await editor.save()).toBeFalse();
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain('terminan con las reglas de hoy');
    expect(api.update).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    expect(await editor.save()).toBeTrue();
    expect(editor.dirty()).toBeFalse();

    dialog.confirm.calls.reset();
    editor.form.patchValue({ card_title: 'Club' });
    await editor.save();
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(Object.keys(api.update.calls.mostRecent().args[1])).toEqual(['design']);
  });

  it('pasar de «Termina» a «Empieza otra» avisa que las completas no se reabren', async () => {
    await mount({ ...PROGRAM, rules: { ...RULES, on_complete: 'stop' } });
    dialog.confirm.and.resolveTo(false);
    editor.form.patchValue({ on_complete: 'restart' });
    await editor.save();
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain('no se vuelven a abrir');
  });

  it('terminar muestra las tarjetas a medias y los premios, y exige una fecha desde hoy', async () => {
    await mount();
    const configure = child(LoyaltyConfigureComponent);
    api.end.and.returnValue(of({ ...PROGRAM, ends_on: '2099-12-31' }));
    configure.openEnd();
    expect(configure.endSummary()).toBe('Hay 3 tarjetas a medias. Hay 2 premios sin reclamar.');
    await configure.confirmEnd();
    configure.endControl.setValue('2020-01-01');
    await configure.confirmEnd();
    expect(api.end).not.toHaveBeenCalled();
    configure.endControl.setValue('2099-12-31');
    await configure.confirmEnd();
    expect(api.end).toHaveBeenCalledOnceWith(9, '2099-12-31');
    await fixture.whenStable();
    expect(el.textContent).toContain('Termina el 31/12/2099');
  });

  it('reanudar conserva la fecha de fin, y quitarla es otra acción', async () => {
    const ending = { ...PROGRAM, ends_on: '2099-12-31' };
    await mount({ ...ending, status: 'paused' });
    api.activate.and.returnValue(of(ending));
    api.clearEnd.and.returnValue(of(PROGRAM));
    const press = async (label: string) => {
      [...el.querySelectorAll('button')].find((button) => button.textContent?.trim() === label)!.click();
      await fixture.whenStable();
    };
    await press('Reanudar');
    expect(api.clearEnd).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Termina el 31/12/2099');
    await press('Quitar fecha de fin');
    expect(api.clearEnd).toHaveBeenCalledOnceWith(9);
    expect(api.activate).toHaveBeenCalledTimes(1);
    expect(el.textContent).not.toContain('Termina el');
  });

  it('con otra tarjeta activa sigue diciendo cuántos premios quedan de la anterior y dónde buscarlos', async () => {
    const previous = { id: 3, name: 'Vieja', ends_at: '2027-06-30T15:00:00Z', live_rewards: 1 };
    await mount(PROGRAM, { previous });
    expect(el.textContent).toContain('«Vieja» terminó el');
    expect(el.textContent).toContain('Búscalos en Clientes › Tarjeta anterior.');
  });

  it('cambiar el producto de una sede avisa que también cambia en las tarjetas empezadas', async () => {
    const shared = { ...PROGRAM, stores: [...PROGRAM.stores, BRANCH] };
    await mount(shared);
    api.share.and.returnValue(of(shared));
    dialog.confirm.and.resolveTo(false);
    const stores = child(LoyaltyStoresComponent);
    const edit = () =>
      el.querySelector<HTMLButtonElement>('button[aria-label="Cambiar productos de Sede Norte"]')!.click();
    edit();
    stores.choice.update((choice) => choice && { ...choice, reward: { product_id: 51, variant_id: null, name: 'Y' } });
    await stores.confirm();
    const { message } = dialog.confirm.calls.mostRecent().args[0];
    expect(message).toContain('tarjetas ya empezadas');
    expect(message).toContain('Hay 2 premios sin reclamar: quien ganó el premio de hoy también recibirá allá el producto nuevo.');
    expect(api.share).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await stores.confirm();
    expect(api.share).toHaveBeenCalledTimes(1);

    // Guardar sin cambiar nada no pregunta.
    dialog.confirm.calls.reset();
    edit();
    await stores.confirm();
    expect(dialog.confirm).not.toHaveBeenCalled();
  });

  it('una tienda desactivada se reconoce y solo se puede quitar', async () => {
    await mount({ ...PROGRAM, stores: [...PROGRAM.stores, { ...BRANCH, is_active: false }] });
    expect(find('loyalty-shared-store')!.textContent).toContain('Tienda desactivada');
    expect(el.querySelector('button[aria-label="Cambiar productos de Sede Norte"]')).toBeNull();
    expect(el.querySelector('button[aria-label="Quitar Sede Norte"]')).not.toBeNull();
  });

  it('una sede sin premio o sin productos que suman dice cuál falta', async () => {
    const earning = { ...RULES, earn_mode: 'product' as const, earn_product_ids: [7] };
    const says = async (rules: LoyaltyRules, store: Partial<typeof BRANCH> | object) => {
      TestBed.resetTestingModule();
      await mount({ ...PROGRAM, rules, stores: [...PROGRAM.stores, { ...BRANCH, ...store }] });
      return find('loyalty-shared-store')!.textContent!;
    };
    const missing = 'Falta escoger los productos que suman';
    let text = await says(earning, { reward_product: null });
    expect(text).toContain('Falta escoger el premio en esta tienda');
    expect(text).toContain(missing);
    text = await says({ ...earning, reward_type: 'percent', reward_product_id: null, reward_value: 10 }, { reward_product: null });
    expect(text).toContain(missing);
    expect(text).not.toContain('el premio');
    text = await says(earning, { earn_products: [{ id: 70, name: 'Café', available: true }] });
    expect(text).toContain('Premio: Hamburguesa Norte');
    expect(text).not.toContain('Falta');
    expect(await says(RULES, {})).not.toContain('Falta');
    expect(await says(earning, { is_active: false })).not.toContain('Falta');
  });

  it('un valor negativo se avisa antes de guardar', async () => {
    await mount();
    editor.form.patchValue({ min_purchase: -1 });
    expect(editor.problem()).toBe('Los valores no pueden ser negativos.');
  });

  it('apagar en la tienda dice cuántos premios quedan; al cancelar el interruptor vuelve', async () => {
    await mount();
    dialog.confirm.and.resolveTo(false);
    await editor.setOption('enabled', false);
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain('Hay 2 premios sin reclamar');
    expect(api.saveSettings).not.toHaveBeenCalled();
    expect(editor.settings()!.enabled).toBeTrue();
  });

  it('si no se pudo guardar dónde se ofrece, el interruptor vuelve a su lugar', async () => {
    await mount();
    api.saveSettings.and.returnValue(throwError(() => new Error('red')));
    await editor.setOption('offer_after_checkout', false);
    expect(api.saveSettings).toHaveBeenCalledOnceWith({ offer_after_checkout: false });
    expect(editor.settings()!.offer_after_checkout).toBeTrue();
    expect(toast.error).toHaveBeenCalled();
  });

  it('avisa si cambió la dirección del QR y, al imprimir uno nuevo, el aviso se va', async () => {
    const own_qr = { ...SETTINGS.own_qr, current_url: 'https://dos.example.com/fidelidad', outdated: true };
    await mount(PROGRAM, { settings: { ...SETTINGS, own_qr } });
    expect(find('loyalty-qr')!.textContent).toContain('Vuelve a imprimir el QR');
    api.ownQr.and.returnValue(of({ url: own_qr.current_url, image: 'data:,' }));
    await child(LoyaltyOfferComponent).print('half_letter');
    expect(poster.print.calls.mostRecent().args[1]).toBe('half_letter');
    await fixture.whenStable();
    expect(find('loyalty-qr')!.textContent).not.toContain('Vuelve a imprimir el QR');
  });

  /** Escoge en la lista que tiene ese nombre, como lo haría la persona. */
  const choose = async (label: string, option: string) => {
    const text = [...find('loyalty-notices')!.querySelectorAll('label')].find((l) => l.textContent?.includes(label))!;
    const list = el.querySelector<HTMLSelectElement>(`select[id="${text.htmlFor}"]`)!;
    list.selectedIndex = [...list.options].findIndex((row) => row.textContent?.trim() === option);
    list.dispatchEvent(new Event('change', { bubbles: true }));
    await fixture.whenStable();
  };

  it('avisos: correo, tope y recordatorio se guardan al escogerlos', async () => {
    await mount();
    await choose('Enviar también por', 'Correo');
    expect(api.saveNoticeSettings).toHaveBeenCalledOnceWith({ channel: 'email' });
    await choose('Máximo por cliente', 'No enviar');
    expect(api.saveNoticeSettings.calls.mostRecent().args[0]).toEqual({ per_week: 0 });
    await choose('Recordar a quien no vuelve', 'No recordar');
    expect(api.saveNoticeSettings.calls.mostRecent().args[0]).toEqual({ away_days: null });
  });

  it('avisos: WhatsApp espera la plantilla y solo ofrece las que sirven', async () => {
    await mount();
    await choose('Enviar también por', 'WhatsApp');
    expect(api.saveNoticeSettings).not.toHaveBeenCalled();
    expect(find('loyalty-notices-pending')!.textContent).toContain('Escoge la plantilla');
    expect(find('loyalty-notices')!.textContent).not.toContain('corta');
    await choose('Plantilla de WhatsApp', 'aviso_tarjeta (es)');
    expect(api.saveNoticeSettings).toHaveBeenCalledOnceWith({ channel: 'whatsapp', template_id: 71 });
    expect(find('loyalty-notices-pending')).toBeNull();
  });

  it('avisos: sin una plantilla que sirva dice cómo crearla, y volver a «Ninguno» no guarda nada', async () => {
    await mount(PROGRAM, { templates: [TEMPLATES[1]] });
    await choose('Enviar también por', 'WhatsApp');
    expect(find('loyalty-notices-pending')!.textContent).toContain('Configuración → Plantillas → WhatsApp');
    await choose('Enviar también por', 'Ninguno');
    expect(find('loyalty-notices-pending')).toBeNull();
    expect(api.saveNoticeSettings).not.toHaveBeenCalled();
  });

  it('avisos: si la plantilla en uso dejó de servir, dice por qué', async () => {
    await mount(PROGRAM, { notices: { ...NOTICES, channel: 'whatsapp', template_id: 72 } });
    expect(find('loyalty-notices')!.textContent).toContain('solo dos datos');
  });

  it('avisos: si no se pudo guardar, vuelve lo que estaba', async () => {
    await mount();
    const answer = new Subject<LoyaltyNoticeSettings>();
    api.saveNoticeSettings.and.returnValue(answer);
    await choose('Enviar también por', 'Correo');
    answer.error(new Error('red'));
    await fixture.whenStable();
    expect(child(LoyaltyNoticesComponent).settings()).toEqual(NOTICES);
    expect(find('loyalty-notices')!.querySelector('select')!.selectedOptions[0].textContent).toContain('Ninguno');
    expect(toast.error).toHaveBeenCalled();
  });

  it('agregar una sede exige escoger su producto equivalente', async () => {
    await mount();
    const stores = child(LoyaltyStoresComponent);
    api.share.and.returnValue(of({ ...PROGRAM, stores: [...PROGRAM.stores, BRANCH] }));
    await stores.add({ store_id: 2, name: 'Sede Norte', older_cards: 0 });
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(api.share).not.toHaveBeenCalled();
    expect(stores.complete()).toBeFalse();
    stores.choice.update((choice) => choice && { ...choice, reward: { product_id: 50, variant_id: null, name: 'X' } });
    await stores.confirm();
    expect(api.share).toHaveBeenCalledOnceWith(9, {
      store_id: 2, reward_product_id: 50, reward_variant_id: null, earn_product_ids: [],
    });
    await fixture.whenStable();
    expect(find('loyalty-shared-store')!.textContent).toContain('Sede Norte');
  });

  it('agregar una sede avisa si hay tarjetas empezadas con otro premio, aunque el de hoy no sea un producto', async () => {
    const percent = { ...RULES, reward_type: 'percent' as const, reward_product_id: null, reward_value: 20 };
    await mount({ ...PROGRAM, rules: percent });
    const stores = child(LoyaltyStoresComponent);
    api.share.and.returnValue(of(PROGRAM));
    dialog.confirm.and.resolveTo(false);
    await stores.add({ store_id: 2, name: 'Sede Norte', older_cards: 3 });
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain('Hay 3 tarjetas empezadas');
    expect(api.share).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await stores.add({ store_id: 2, name: 'Sede Norte', older_cards: 1 });
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain('Hay 1 tarjeta empezada');
    expect(api.share).toHaveBeenCalledTimes(1);
  });

  it('cambiar el tipo de premio vacía el valor; deshacer trae el guardado', async () => {
    const rules = { ...RULES, reward_product_id: null, reward_value: 20, reward_max_discount: 5000 };
    await mount({ ...PROGRAM, rules: { ...rules, reward_type: 'percent' } });
    expect(editor.rules()).toEqual(jasmine.objectContaining({ reward_value: 20, reward_max_discount: 5000 }));
    editor.form.controls.reward_type.setValue('percent');
    expect(editor.rules().reward_value).toBe(20);
    editor.form.controls.reward_type.setValue('fixed');
    expect(editor.rules().reward_value).toBeNull();
    expect(await editor.save()).toBeFalse();
    expect(toast.warning).toHaveBeenCalledOnceWith('Escribe el valor del premio.');
    editor.fill();
    expect(editor.dirty()).toBeFalse();
    expect(editor.rules()).toEqual(jasmine.objectContaining({ reward_value: 20, reward_max_discount: 5000 }));
  });

  it('unas condiciones de más de 1500 letras lo dicen en el campo y no se guardan', async () => {
    await mount();
    editor.form.patchValue({ terms_text: 'a'.repeat(1502) });
    await fixture.whenStable();
    expect(el.textContent).toContain('Máximo 1500 letras: sobran 2.');
    expect(await editor.save()).toBeFalse();
    expect(api.update).not.toHaveBeenCalled();
    editor.form.patchValue({ terms_text: 'a'.repeat(1500) });
    expect(editor.problem()).toBeNull();
  });

  it('las presentaciones del producto guardado se piden por su número', async () => {
    await mount();
    api.products.calls.reset();
    api.products.and.returnValue(
      of([{ id: 6, name: 'Perro', price: 9000, has_cost: true, variants: [{ id: 61, name: 'Grande', price: 9000 }] }]),
    );
    editor.form.patchValue({ reward_product_id: 6 });
    await fixture.whenStable();
    expect(api.products).toHaveBeenCalledOnceWith('', undefined, 6);
    expect(el.textContent).toContain('Presentación');
  });

  it('al cambiar el premio pide el de cada sede y sigue guardando con la respuesta', async () => {
    await mount({ ...PROGRAM, stores: [...PROGRAM.stores, BRANCH] });
    dialog.confirm.and.resolveTo(true);
    const missing = {
      status: 400, error: { error_code: 'LOYALTY_STORE_ITEMS_MISSING', message: 'x', details: { store_ids: [2] } },
    };
    api.update.and.returnValues(throwError(() => missing), of({ ...PROGRAM, version: 2 }));
    editor.form.patchValue({ reward_product_id: 6 });
    editor.rewardName.set('Perro');
    const saving = editor.save();
    const stores = child(LoyaltyStoresComponent);
    await new Promise((done) => setTimeout(done));
    await fixture.whenStable();
    expect(stores.choice()?.while_saving).toBeTrue();
    // El producto de antes no viene escogido, y se dice cuál es el nuevo.
    expect(stores.complete()).toBeFalse();
    expect(find('loyalty-owner-reward')!.textContent).toContain('En tu tienda se gana');
    expect(find('loyalty-owner-reward')!.textContent).toContain('Perro');
    stores.choice.update((choice) => choice && { ...choice, reward: { product_id: 51, variant_id: null, name: 'Y' } });
    await stores.confirm();
    expect(await saving).toBeTrue();
    expect(api.update.calls.mostRecent().args[1].equivalents).toEqual([
      { store_id: 2, reward_product_id: 51, reward_variant_id: null, earn_product_ids: [] },
    ]);
  });

  it('si solo cambian los productos que suman, conserva el premio de la sede y pide lo otro', async () => {
    const rules = { ...RULES, earn_mode: 'product' as const, earn_product_ids: [7] };
    const branch = { ...BRANCH, earn_products: [{ id: 70, name: 'Papas Norte', available: true }] };
    await mount({ ...PROGRAM, rules, stores: [...PROGRAM.stores, branch] });
    dialog.confirm.and.resolveTo(true);
    const error = { error_code: 'LOYALTY_STORE_ITEMS_MISSING', message: 'x', details: { store_ids: [2] } };
    api.update.and.returnValue(throwError(() => ({ status: 400, error })));
    editor.form.patchValue({ earn_product_ids: [8] });
    const saving = editor.save();
    await new Promise((done) => setTimeout(done));
    await fixture.whenStable();
    const stores = child(LoyaltyStoresComponent);
    expect(stores.choice()).toEqual(jasmine.objectContaining({ earn: [], reward: jasmine.objectContaining({ product_id: 50 }) }));
    stores.cancel();
    expect(await saving).toBeFalse();
  });

  it('lo escogido sin guardar conserva su nombre al mirar Clientes y volver', async () => {
    await mount({ ...PROGRAM, rules: { ...RULES, earn_mode: 'product' } });
    api.earnProducts.and.returnValue(of([1843, 1850].map((id) => ({ id, name: `Queso ${id}`, price: 9000, has_cost: true, variants: [] }))));
    const picker = () => child(LoyaltyItemsPickerComponent);
    picker()['search$'].next('q');
    await new Promise((done) => setTimeout(done, 300));
    editor.form.controls.earn_product_ids.setValue([1843]);
    page['picked'].set('cards');
    await fixture.whenStable();
    page['picked'].set('configure');
    await fixture.whenStable();
    expect(picker()['options']()).toEqual([{ value: 1843, label: 'Queso 1843' }]);
  });

  it('una sede que la comparte ve las condiciones y no puede cambiarlas', async () => {
    await mount({ ...PROGRAM, is_owner: false, owner_store_name: 'Sede Centro' });
    expect(el.textContent).toContain('La tarjeta es de Sede Centro');
    expect(el.textContent).toContain('Sumas 1 sello.');
    expect(el.querySelector('app-loyalty-rules')).toBeNull();
    expect(page.actions()).toEqual([]);
    expect(api.estimate).not.toHaveBeenCalled();
  });

  it('sin permiso de configurar solo queda Clientes', async () => {
    await mount(PROGRAM, { permissions: ['store:loyalty:read'] });
    expect(page.tabs().map(({ id }) => id)).toEqual(['cards']);
    expect(el.querySelector('app-loyalty-configure')).toBeNull();
    expect(el.querySelector('app-loyalty-cards')).not.toBeNull();
  });

  it('Resultados solo lo ve quien supervisa, aunque no pueda configurar', async () => {
    await mount(PROGRAM, { permissions: ['store:loyalty:read', 'store:loyalty:adjust'] });
    expect(page.tabs().map(({ id }) => id)).toEqual(['cards', 'results']);
    expect(page.tab()).toBe('cards');
    page['picked'].set('results');
    expect(page.tab()).toBe('results');
  });

  it('todo control tiene nombre para quien usa lector de pantalla', async () => {
    await mount();
    const nameless = [...el.querySelectorAll<HTMLElement>('button, input, select, textarea')].filter((control) => {
      const id = control.id && el.querySelector(`label[for="${control.id}"]`)?.textContent;
      return !(
        control.getAttribute('aria-label') || control.getAttribute('aria-labelledby') || control.textContent?.trim() ||
        id || control.closest('label')?.textContent?.trim() || control.title
      );
    });
    expect(nameless.map((control) => control.outerHTML.slice(0, 160))).toEqual([]);
  });
});
