import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components';
import { ImportLauncher } from '../../../../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  IMPORT_HISTORY_URL,
  iconOf,
  importButton,
  importEntryProviders,
  importNotice,
  launchTargets,
  runningLine,
  settle,
} from '../../../../../../shared/testing/import-entry.testing';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmSegment, SegmentCustomer, SegmentCustomersPage } from '../shared/crm-segments.interface';
import { SegmentMembersModalComponent } from './segment-members-modal.component';

const segment = (is_dynamic: boolean) => ({ id: 7, name: 'VIP', is_dynamic }) as CrmSegment;

describe('SegmentMembersModalComponent — «Agregar clientes» (QUI-1289)', () => {
  let fixture: ComponentFixture<SegmentMembersModalComponent>;

  const open = async (value: CrmSegment, canManage: boolean) => {
    const api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['segmentCustomers']);
    api.segmentCustomers.and.returnValue(of({ data: [], total: 0, segmentTotal: 0, outside: null, page: 1, totalPages: 1 }));
    await TestBed.configureTestingModule({
      imports: [SegmentMembersModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CrmSegmentsService, useValue: api },
        { provide: AuthFacade, useValue: { userPermissions: signal<string[]>([]) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(SegmentMembersModalComponent);
    fixture.componentRef.setInput('segment', value);
    fixture.componentRef.setInput('canManage', canManage);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  const addButton = () =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Agregar clientes'),
    );

  it('shows «Agregar clientes» on a manual segment for whoever manages segments', async () => {
    await open(segment(false), true);
    expect(addButton()).toBeTruthy();
  });

  it('hides it on an automatic segment and explains why', async () => {
    await open(segment(true), true);
    expect(addButton()).toBeUndefined();
    const note = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="dynamic-add-note"]');
    expect(note?.textContent).toContain('se arma solo con sus reglas');
  });

  it('hides it without permission to manage segments', async () => {
    await open(segment(false), false);
    expect(addButton()).toBeUndefined();
  });
});

/**
 * Como encargado de clientes, en los clientes de un segmento manual, quiero
 * traerlos con el importador o con la plantilla de siempre, sin confundirlas.
 */
describe('SegmentMembersModalComponent · Importar y Carga con plantilla (u5-19)', () => {
  const MANAGE = 'store:crm_segments:manage';
  let fixture: ComponentFixture<SegmentMembersModalComponent>;
  let restore: () => void = () => undefined;

  async function render(permissions = [IMPORTS_USE, MANAGE], dynamic = false): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [SegmentMembersModalComponent],
      providers: [
        ...importEntryProviders(permissions),
        {
          provide: CrmSegmentsService,
          useValue: { segmentCustomers: () => of({ data: [], total: 0, segmentTotal: 0, outside: null, page: 1, totalPages: 1 }) },
        },
      ],
    });
    fixture = TestBed.createComponent(SegmentMembersModalComponent);
    fixture.componentRef.setInput('segment', segment(dynamic));
    fixture.componentRef.setInput('canManage', true);
    fixture.componentRef.setInput('isOpen', true);
    await settle(fixture);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  const buttons = (root: HTMLElement) => Array.from(root.querySelectorAll('button'));
  const templateButton = (root: HTMLElement) =>
    buttons(root).find((button) => button.textContent!.includes('Carga con plantilla'));

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    restore();
    localStorage.clear();
  });

  it('hoy no hay «Importar» ni aviso; el archivo de siempre se llama «Carga con plantilla»', async () => {
    const root = await render();
    expect(importButton(root)).toBeNull();
    expect(iconOf(templateButton(root)!)).toBe('file-spreadsheet');
    expect(importNotice(root)).toBeNull();
  });

  it('al encenderse, «Importar» queda a la izquierda de «Carga con plantilla»', async () => {
    restore = launchTargets(['crm_segment_members']);
    const root = await render();
    const all = buttons(root);
    expect(all.indexOf(templateButton(root)!) - all.indexOf(importButton(root)!)).toBe(1);
    expect(importNotice(root)).not.toBeNull();
    expect(runningLine(root)).toBeNull();
    TestBed.inject(HttpTestingController).expectNone((r) => r.url === IMPORT_HISTORY_URL);
  });

  it('sin poder usar el importador queda solo la carga de siempre', async () => {
    restore = launchTargets(['crm_segment_members']);
    const root = await render([MANAGE]);
    expect(importButton(root)).toBeNull();
    expect(templateButton(root)).toBeDefined();
    expect(importNotice(root)).toBeNull();
  });

  it('un segmento automático no ofrece ninguna de las dos', async () => {
    restore = launchTargets(['crm_segment_members']);
    const root = await render(undefined, true);
    expect(importButton(root)).toBeNull();
    expect(templateButton(root)).toBeUndefined();
    expect(importNotice(root)).toBeNull();
  });

  it('«Carga con plantilla» abre el archivo de siempre; «Importar» cierra la ventana y abre el importador', async () => {
    restore = launchTargets(['crm_segment_members']);
    const root = await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    const pick = spyOn(root.querySelector<HTMLInputElement>('input[type="file"]')!, 'click');
    templateButton(root)!.click();
    expect(pick).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    importButton(root)!.click();
    expect(open).toHaveBeenCalledOnceWith({ target: 'crm_segment_members' });
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });
});

/**
 * Como dueño de una tienda, quiero buscar un cliente dentro de un segmento,
 * para confirmar rápido si quedó incluido.
 */
describe('SegmentMembersModalComponent · buscar en el segmento (QUI-1481)', () => {
  let fixture: ComponentFixture<SegmentMembersModalComponent>;
  let api: jasmine.SpyObj<CrmSegmentsService>;
  let changed: jasmine.Spy;

  const customer = (id: number, first_name: string, via?: SegmentCustomer['via']): SegmentCustomer => ({
    id,
    first_name,
    last_name: 'Gil',
    email: `${id}@shop.co`,
    phone: null,
    orders_count: 0,
    total_spent: '0',
    last_order_at: null,
    via,
  });
  const page = (value: Partial<SegmentCustomersPage>): SegmentCustomersPage => ({
    data: [],
    total: 0,
    segmentTotal: 5000,
    outside: null,
    page: 1,
    totalPages: 1,
    ...value,
  });
  const full = page({
    data: [customer(1, 'Ana', 'rule'), customer(2, 'Beto', 'manual'), customer(3, 'Caro', 'both')],
    total: 5000,
    totalPages: 200,
  });
  const root = () => fixture.nativeElement as HTMLElement;
  const text = (testId: string) =>
    root().querySelector(`[data-testid="${testId}"]`)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const button = (label: string) =>
    Array.from(root().querySelectorAll('button')).find((b) => b.textContent?.includes(label));

  const search = async (term: string) => {
    fixture.componentInstance.onSearch(term);
    await settle(fixture);
  };

  const open = async (is_dynamic: boolean, canManage = true) => {
    api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['segmentCustomers', 'addSegmentMembers']);
    api.segmentCustomers.and.returnValue(of(full));
    TestBed.configureTestingModule({
      imports: [SegmentMembersModalComponent],
      providers: [
        ...importEntryProviders([]),
        { provide: CrmSegmentsService, useValue: api },
      ],
    });
    fixture = TestBed.createComponent(SegmentMembersModalComponent);
    fixture.componentRef.setInput('segment', segment(is_dynamic));
    fixture.componentRef.setInput('canManage', canManage);
    fixture.componentRef.setInput('isOpen', true);
    changed = jasmine.createSpy('changed');
    fixture.componentInstance.changed.subscribe(changed);
    await settle(fixture);
    await settle(fixture);
  };

  it('dice cómo entró cada cliente', async () => {
    await open(true);
    const rows = Array.from(root().querySelectorAll('li')).map((li) => li.textContent ?? '');
    expect(rows[0]).toContain('Por condición');
    expect(rows[1]).toContain('Agregado a mano');
    expect(rows[2]).toContain('Por condición y a mano');
  });

  it('busca en el servidor, deja quieto el total y al borrar vuelve la lista completa', async () => {
    await open(true);
    expect(text('segment-total')).toBe('5000 clientes en el segmento');

    api.segmentCustomers.and.returnValue(of(page({ data: [customer(9, 'Zoe', 'rule')], total: 1 })));
    await search('  zoe ');
    expect(api.segmentCustomers).toHaveBeenCalledWith(7, { page: 1, limit: 25, search: 'zoe' });
    expect(text('segment-total')).toBe('5000 clientes en el segmento · 1 coincide con «zoe»');
    expect(root().querySelectorAll('li').length).toBe(1);

    api.segmentCustomers.and.returnValue(of(full));
    await search('');
    expect(api.segmentCustomers.calls.mostRecent().args[1]).toEqual({ page: 1, limit: 25 });
    expect(text('segment-total')).toBe('5000 clientes en el segmento');
    expect(root().querySelectorAll('li').length).toBe(3);
  });

  it('una respuesta vieja no pisa la búsqueda actual', async () => {
    await open(true);
    const slow = new Subject<SegmentCustomersPage>();
    api.segmentCustomers.and.returnValue(slow);
    await search('z');
    api.segmentCustomers.and.returnValue(of(page({ data: [customer(9, 'Zoe', 'rule')], total: 1 })));
    await search('zoe');
    slow.next(full);
    slow.complete();
    await settle(fixture);
    expect(root().querySelectorAll('li').length).toBe(1);
  });

  it('dice claro que nadie de la tienda coincide', async () => {
    await open(false);
    api.segmentCustomers.and.returnValue(of(page({ outside: { total: 0, customers: [] } })));
    await search('nadie');
    expect(text('search-empty')).toBe('Ningún cliente de tu tienda coincide con «nadie».');
  });

  it('en un segmento manual permite agregar a quien está en la tienda pero no en el segmento', async () => {
    await open(false);
    api.segmentCustomers.and.returnValue(of(page({ outside: { total: 1, customers: [customer(20, 'Lucía')] } })));
    await search('lucia');
    expect(text('search-empty')).toContain('existe en tu tienda, pero no está en este segmento');

    api.addSegmentMembers.and.returnValue(of({ added: 1, already: 0, not_found: [], total: 5001 }));
    api.segmentCustomers.and.returnValue(
      of(page({ data: [customer(20, 'Lucía', 'manual')], total: 1, segmentTotal: 5001 })),
    );
    button('Agregar al segmento')!.click();
    await settle(fixture);
    expect(api.addSegmentMembers).toHaveBeenCalledOnceWith(7, [20]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(text('segment-total')).toContain('5001 clientes en el segmento · 1 coincide');
  });

  for (const [name, dynamic, manage] of [
    ['automático', true, true],
    ['manual sin permiso de segmentos', false, false],
  ] as const) {
    it(`en un segmento ${name} lo dice, sin ofrecer agregarlo`, async () => {
      await open(dynamic, manage);
      api.segmentCustomers.and.returnValue(of(page({ outside: { total: 1, customers: [customer(20, 'Lucía')] } })));
      await search('lucia');
      expect(text('search-empty')).toContain('no está en este segmento');
      expect(button('Agregar al segmento')).toBeUndefined();
    });
  }
});
