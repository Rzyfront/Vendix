import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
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
import { CrmSegment } from '../shared/crm-segments.interface';
import { SegmentMembersModalComponent } from './segment-members-modal.component';

const segment = (is_dynamic: boolean) => ({ id: 7, name: 'VIP', is_dynamic }) as CrmSegment;

describe('SegmentMembersModalComponent — «Agregar clientes» (QUI-1289)', () => {
  let fixture: ComponentFixture<SegmentMembersModalComponent>;

  const open = async (value: CrmSegment, canManage: boolean) => {
    const api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['segmentCustomers']);
    api.segmentCustomers.and.returnValue(of({ data: [], total: 0, page: 1, totalPages: 1 }));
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
          useValue: { segmentCustomers: () => of({ data: [], total: 0, page: 1, totalPages: 1 }) },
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
