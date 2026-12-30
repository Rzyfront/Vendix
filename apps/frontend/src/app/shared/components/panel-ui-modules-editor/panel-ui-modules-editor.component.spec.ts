import { LiveAnnouncer } from '@angular/cdk/a11y';
import { type CdkDragDrop, CdkDropList } from '@angular/cdk/drag-drop';
import { provideZonelessChangeDetection } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';

import { resolvePanelOrder } from '../../../core/utils/panel-order.util';
import { APP_MODULES } from '../../constants/app-modules.constant';
import { PANEL_CATALOG_WITH_APPS } from '../../constants/panel-catalog.constant';
import { type PanelCard, panelCardCount, searchPanelCards } from './panel-cards.model';
import { type PanelModuleNode, isNodeOn, keysInside, panelModulesTree, switchPanelNode } from './panel-modules-tree';
import { PanelUiModulesEditorComponent } from './panel-ui-modules-editor.component';

type Modules = Record<string, boolean>;

describe('PanelUiModulesEditorComponent (QUI-1392)', () => {
  let fixture: ComponentFixture<PanelUiModulesEditorComponent>;
  let el: HTMLElement;
  let emitted: Modules[];

  async function setup(inputs: Record<string, unknown> = {}) {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    fixture = TestBed.createComponent(PanelUiModulesEditorComponent);
    fixture.componentRef.setInput('appType', 'STORE_ADMIN');
    fixture.componentRef.setInput('value', {});
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    emitted = [];
    // As every consumer does: merge what comes and give it back.
    fixture.componentInstance.valueChange.subscribe((next) => {
      emitted.push(next);
      fixture.componentRef.setInput('value', { ...fixture.componentInstance.value(), ...next });
    });
    await fixture.whenStable();
    el = fixture.nativeElement;
  }

  const card = (id: string) => el.querySelector<HTMLElement>(`[data-testid="panel-card-${id}"]`)!;
  const toggleOf = (id: string) => card(id).querySelector<HTMLButtonElement>('app-toggle button')!;
  const click = async (button: HTMLElement) => {
    button.click();
    await fixture.whenStable();
  };
  const open = (id: string) => click(card(id).querySelector<HTMLElement>('button.main')!);
  const names = () =>
    [...el.querySelectorAll('.cards > app-module-card')].map((item) => item.querySelector('.name')!.textContent);

  it('las tarjetas y la vista previa siguen el orden recomendado cuando nadie guardó otro (T99)', async () => {
    const recommended = [
      'Panel Principal', 'Punto de Venta', 'Órdenes', 'Productos', 'Clientes', 'Inventario', 'Despacho', 'Finanzas',
      'Apps', 'Marketing', 'Zona Fit', 'Manufactura', 'Hotelería', 'Operaciones de Restaurante', 'Documentos', 'Flujos',
      'Reportes', 'Analíticas', 'Ayuda', 'Configuración',
    ];
    await setup({ preview: true, order: resolvePanelOrder(null, null) });
    expect(names()).toEqual(recommended);
    expect([...el.querySelectorAll('.preview li')].map((item) => item.textContent!.trim())).toEqual(recommended);
  });

  it('empieza con todas las tarjetas cerradas y cuenta los submódulos encendidos', async () => {
    await setup({ value: { orders_layaway: false } });
    expect(el.querySelectorAll('.children').length).toBe(0);
    expect(card('orders').querySelector('.pill')!.textContent).toBe('8 de 9');
    expect(card('dashboard').querySelector('.pill')).toBeNull();
  });

  it('sin orden que guardar no hay agarre; con orden, también en Panel Principal y Configuración', async () => {
    await setup();
    expect(el.querySelector('.grip')).toBeNull();
    fixture.componentRef.setInput('order', resolvePanelOrder(null, null));
    await fixture.whenStable();
    expect(card('dashboard').querySelector('.grip')).not.toBeNull();
    expect(card('settings').querySelector('.grip')).not.toBeNull();
    fixture.componentRef.setInput('readOnly', true);
    await fixture.whenStable();
    expect(el.querySelector('.grip')).toBeNull();
  });

  it('apagar un módulo apaga sus submódulos y encenderlo los enciende todos', async () => {
    await setup({ value: { orders_layaway: false } });
    await click(toggleOf('orders'));
    expect(emitted[0]).toEqual(jasmine.objectContaining({ orders: false, orders_sales: false, payments: false }));
    expect(emitted[0]['products']).toBeTrue();
    await click(toggleOf('orders'));
    expect(emitted[1]).toEqual(jasmine.objectContaining({ orders: true, orders_sales: true, orders_layaway: true }));
    expect(card('orders').querySelector('.pill')!.textContent).toBe('9 de 9');
  });

  it('lo apagado por la industria o la tienda se ve bloqueado y no se guarda', async () => {
    await setup({
      value: { orders_contracts: true },
      hiddenByIndustry: ['orders_contracts'],
      hiddenByStore: ['orders_layaway'],
    });
    await open('orders');
    expect(card('orders-orders_contracts').textContent).toContain('Industria');
    expect(card('orders-orders_layaway').textContent).toContain('Tienda');
    expect(toggleOf('orders-orders_contracts').disabled).toBeTrue();
    await click(toggleOf('orders'));
    await click(toggleOf('orders'));
    for (const next of emitted) {
      expect('orders_contracts' in next).toBeFalse();
      expect('orders_layaway' in next).toBeFalse();
    }
  });

  it('encender un submódulo de un módulo apagado enciende solo ese', async () => {
    await setup({ value: { orders: false } });
    await open('orders');
    await click(toggleOf('orders-payments'));
    expect(emitted[0]).toEqual(jasmine.objectContaining({ orders: true, payments: true, orders_sales: false }));
  });

  it('sin su último submódulo, el módulo de la tienda también se apaga', async () => {
    await setup();
    await open('memberships');
    for (const key of ['memberships_access', 'memberships_members']) await click(toggleOf(`memberships-${key}`));
    expect(emitted.at(-1)!['memberships']).toBeTrue();
    await click(toggleOf('memberships-memberships_plans'));
    expect(emitted.at(-1)!['memberships']).toBeFalse();
  });

  it('Finanzas se enciende y apaga por lo que tiene adentro, sin tocar Configuración', async () => {
    await setup({ preview: true });
    const inPreview = () => [...el.querySelectorAll('.preview li')].some((item) => item.textContent!.includes('Finanzas'));
    expect(inPreview()).toBeTrue();
    await click(toggleOf('finance'));
    expect(emitted[0]).toEqual(jasmine.objectContaining({ expenses: false, payroll: false, payroll_runs: false, settings: true }));
    expect(card('finance').querySelector('.pill')!.textContent).toMatch(/^0 de /);
    expect(inPreview()).toBeFalse();

    // Al volver a abrir sigue apagada, y se enciende con un solo toque.
    const saved = fixture.componentInstance.value();
    TestBed.resetTestingModule();
    await setup({ preview: true, value: saved });
    expect(toggleOf('finance').getAttribute('aria-pressed')).toBe('false');
    await click(toggleOf('finance'));
    expect(emitted[0]).toEqual(jasmine.objectContaining({ expenses: true, payroll: true, payroll_runs: true }));
    expect(inPreview()).toBeTrue();
  });

  it('un submódulo que depende de otro lo dice y no tiene interruptor propio', async () => {
    await setup();
    await open('orders');
    expect(card('orders-orders_payment_requests').textContent).toContain('Va con «Agenda»');
    expect(card('orders-orders_payment_requests').querySelector('app-toggle')).toBeNull();
  });

  it('sin «Configuración», «Cajas» se ve apagada, lo explica y vuelve sola', async () => {
    await setup({ preview: true });
    await open('finance');
    const box = () => card('finance-settings_cash_registers');
    expect(box().textContent).not.toContain('Va con');
    const [before, total] = card('finance').querySelector('.pill')!.textContent!.split(' de ').map(Number);

    await click(toggleOf('settings'));
    expect(box().textContent).toContain('Va con «Configuración»');
    expect(box().querySelector('app-toggle')).toBeNull();
    expect(card('finance').querySelector('.pill')!.textContent).toBe(`${before - 2} de ${total}`);
    // Su propia llave no se toca.
    expect(emitted.at(-1)!['settings_cash_registers']).toBeTrue();

    await click(toggleOf('settings'));
    expect(box().querySelector('app-toggle button')!.getAttribute('aria-pressed')).toBe('true');
    expect(card('finance').querySelector('.pill')!.textContent).toBe(`${before} de ${total}`);
  });

  it('con solo «Cajas» encendida y sin «Configuración», Finanzas sale de la vista previa', async () => {
    await setup({ preview: true });
    const finance = panelModulesTree('STORE_ADMIN').find((node) => node.key === 'finance')!;
    const off = Object.fromEntries(keysInside(finance).map((key) => [key, false]));
    const inPreview = () => [...el.querySelectorAll('.preview li')].some((item) => item.textContent!.includes('Finanzas'));
    fixture.componentRef.setInput('value', { ...off, settings_cash_registers: true });
    await fixture.whenStable();
    expect(inPreview()).toBeTrue();
    fixture.componentRef.setInput('value', { ...off, settings_cash_registers: true, settings: false });
    await fixture.whenStable();
    expect(inPreview()).toBeFalse();
  });

  it('lo que vive dentro de un submódulo conserva su interruptor', async () => {
    await setup();
    await open('finance');
    await click(card('finance-payroll').querySelector<HTMLElement>('.sections-button')!);
    const section = [...card('finance-payroll').querySelectorAll<HTMLElement>('.section')].find((item) =>
      item.textContent?.includes('Novedades'),
    )!;
    await click(section);
    expect(emitted[0]).toEqual(jasmine.objectContaining({ payroll: true, payroll_novelties: false, payroll_runs: true }));
  });

  it('ordena con el mouse o el dedo, y con el teclado lo dice en voz alta', async () => {
    await setup({ order: resolvePanelOrder(null, null) });
    const announce = spyOn(TestBed.inject(LiveAnnouncer), 'announce').and.resolveTo();
    const orders: { module: string | null; keys: string[] }[] = [];
    fixture.componentInstance.orderChange.subscribe((change) => {
      orders.push(change);
      const order = fixture.componentInstance.order()!;
      fixture.componentRef.setInput(
        'order',
        change.module === null
          ? { ...order, modules: change.keys }
          : { ...order, submodules: { ...order.submodules, [change.module]: change.keys } },
      );
    });

    const list = fixture.debugElement.query(By.directive(CdkDropList));
    const from = names().indexOf('Productos');
    list.triggerEventHandler('cdkDropListDropped', { previousIndex: from, currentIndex: 0 } as CdkDragDrop<unknown>);
    await fixture.whenStable();
    expect(names()[0]).toBe('Productos');
    expect(orders[0].module).toBeNull();
    expect(orders[0].keys.length).toBe(PANEL_CATALOG_WITH_APPS.length);

    const press = async (id: string, key: string) => {
      card(id).querySelector('.grip')!.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }));
      await fixture.whenStable();
    };
    await press('products', 'ArrowDown');
    expect(names().slice(0, 2)).toEqual(['Panel Principal', 'Productos']);
    expect(announce).toHaveBeenCalledWith(`Productos, posición 2 de ${names().length}`);
    await press('settings', 'Home');
    expect(names()[0]).toBe('Configuración');

    await open('orders');
    await press('orders-payments', 'ArrowUp');
    expect(orders.at(-1)!.module).toBe('orders');
    expect(orders.at(-1)!.keys.slice(0, 2)).toEqual(['payments', 'orders_sales']);
  });

  it('mover una tarjeta se anuncia sin dejar texto a la vista ni correr la página', async () => {
    await setup({ order: resolvePanelOrder(null, null) });
    const announcer = TestBed.inject(LiveAnnouncer);
    const live = document.querySelector<HTMLElement>('.cdk-live-announcer-element')!;
    const height = document.documentElement.scrollHeight;
    const list = fixture.debugElement.query(By.directive(CdkDropList));
    const announced = spyOn(announcer, 'announce').and.callThrough();
    list.triggerEventHandler('cdkDropListDropped', { previousIndex: 1, currentIndex: 0 } as CdkDragDrop<unknown>);
    await announced.calls.mostRecent().returnValue;

    expect(live.textContent).toBe(`Punto de Venta, posición 1 de ${names().length}`);
    expect(live.getAttribute('aria-live')).toBe('polite');
    // Hidden from sight only: `display` or `visibility` would silence the screen reader.
    const style = getComputedStyle(live);
    expect([style.display, style.visibility]).toEqual(['block', 'visible']);
    expect([style.position, style.overflow, style.clip]).toEqual(['absolute', 'hidden', 'rect(0px, 0px, 0px, 0px)']);
    expect([live.offsetWidth, live.offsetHeight]).toEqual([1, 1]);
    expect(document.documentElement.scrollHeight).toBe(height);
  });

  it('las organizaciones usan las mismas tarjetas', async () => {
    await setup({ appType: 'ORG_ADMIN', value: { stores: false } });
    expect(names().length).toBe(APP_MODULES.ORG_ADMIN.length);
    expect(toggleOf('stores').getAttribute('aria-pressed')).toBe('false');
    await click(toggleOf('settings'));
    expect(emitted[0]).toEqual(jasmine.objectContaining({ stores: false, settings: false, settings_operations: false }));
  });

  it('la vista previa sigue lo encendido y el orden', async () => {
    await setup({ preview: true, value: { pos: false } });
    const menu = () => [...el.querySelectorAll('.preview li')].map((item) => item.textContent!.trim());
    expect(menu()).not.toContain('Punto de Venta');
    await click(toggleOf('pos'));
    expect(menu().slice(0, 2)).toEqual(['Panel Principal', 'Punto de Venta']);
  });
});

describe('panelModulesTree', () => {
  it('ningún módulo sigue encendido después de apagarlo', () => {
    for (const apps of [true, false]) {
      const stillOn = panelModulesTree('STORE_ADMIN', apps).filter((node) => {
        const next = switchPanelNode({}, [node], false, { isGated: () => false, closeEmptyModule: true });
        return isNodeOn(node, (key) => next[key] !== false);
      });
      expect(stillOn.map((node) => node.key)).toEqual([]);
    }
  });

  const flat = (nodes: readonly PanelModuleNode[]): PanelModuleNode[] =>
    nodes.flatMap((node) => [node, ...flat(node.children)]);

  it('ningún módulo se queda sin interruptor ni tiene dos', () => {
    const keys = panelModulesTree('STORE_ADMIN').flatMap(keysInside);
    expect(new Set(keys).size).toBe(keys.length);
    const expected = APP_MODULES.STORE_ADMIN.flatMap((module) => [module, ...(module.children ?? [])])
      .filter((module) => !module.retired)
      .map((module) => module.key);
    expect(expected.filter((key) => !keys.includes(key))).toEqual([]);
  });

  it('Fidelidad solo tiene interruptor si Vendix la ofrece a la tienda; lo demás no cambia (QUI-1492)', () => {
    for (const apps of [true, false]) {
      const keys = (loyalty: boolean) => panelModulesTree('STORE_ADMIN', apps, loyalty).flatMap(keysInside);
      expect(keys(true)).toContain('marketing_loyalty');
      expect(keys(false)).toEqual(keys(true).filter((key) => key !== 'marketing_loyalty'));
    }
  });

  it('con Apps apagado, «Tienda en línea» vuelve a ser una sola tarjeta', () => {
    const ecommerce = (apps: boolean) => panelModulesTree('STORE_ADMIN', apps).find((node) => node.key === 'ecommerce')!;
    expect(ecommerce(false).owns).toEqual(['ecommerce']);
    expect(ecommerce(false).children).toEqual([]);
    expect(ecommerce(true).children.map((child) => child.key)).toEqual(['apps', 'ecommerce', 'customers_crm']);
    expect(flat(panelModulesTree('OTRO'))).toEqual([]);
  });
});

describe('searchPanelCards', () => {
  const entry = (label: string, children: PanelCard[] = [], description = ''): PanelCard => ({
    key: label, label, description, on: true, hasSwitch: true, locked: false, children,
  });
  const cards = [
    entry('Órdenes', [entry('Cotizaciones'), entry('Pagos')], 'Ventas, pagos y cotizaciones'),
    entry('Productos', [entry('Lista')]),
  ];

  it('«cotizaciones» abre el módulo que la contiene, aunque su descripción también la nombre', () => {
    const [match, ...others] = searchPanelCards(cards, 'cotizaciones');
    expect(others).toEqual([]);
    expect(match.open).toBeTrue();
    expect(match.card.children.map((child) => child.label)).toEqual(['Cotizaciones']);
    // La píldora habla del módulo entero, no de lo encontrado.
    expect(panelCardCount(match.whole)).toBe('2 de 2');
  });

  it('no distingue tildes ni mayúsculas, y por nombre muestra todo lo de adentro', () => {
    const [match] = searchPanelCards(cards, 'ORDENES');
    expect(match.open).toBeFalse();
    expect(match.card.children.length).toBe(2);
    expect(searchPanelCards(cards, 'xyz')).toEqual([]);
    expect(searchPanelCards(cards, ' ').length).toBe(2);
  });
});
