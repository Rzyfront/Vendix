import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting, type TestRequest } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';

import { environment } from '../../../../../../environments/environment';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { ResponsiveDataViewComponent } from '../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { TrashConfirmModalComponent } from './trash-confirm-modal.component';
import { TrashPageComponent, type TrashRow } from './trash-page.component';
import type { TrashItem } from './trash.api';

const URL = `${environment.apiUrl}/store/trash`;
const item = (over: Partial<TrashItem> = {}): TrashItem => ({
  type: 'products',
  type_label: 'Producto',
  id: 7,
  name: 'Camiseta',
  detail: 'CAM-1',
  deleted_at: '2026-12-01T15:00:00.000Z',
  deleted_by: 'Ana Ruiz',
  blocked_reason: null,
  ...over,
});
const BLOCKED = item({ id: 8, name: 'Gorra', deleted_by: null, blocked_reason: 'No se puede eliminar porque tiene ventas.' });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Como dueño de una tienda, en Configuración › Datos › Papelera de reciclaje,
 * quiero ver lo borrado y eliminarlo para siempre (QUI-1530).
 */
describe('Papelera de reciclaje', () => {
  let fixture: ComponentFixture<TrashPageComponent>;
  let http: HttpTestingController;
  let toast: jasmine.SpyObj<ToastService>;
  let permissions: string[];

  const page = () => fixture.componentInstance;
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const modal = () => fixture.debugElement.query(By.directive(TrashConfirmModalComponent))?.componentInstance as
    | TrashConfirmModalComponent
    | undefined;
  const listRequest = (): TestRequest => http.expectOne((req) => req.method === 'GET' && req.url === URL);
  const answer = async (items: TrashItem[]) => {
    listRequest().flush({
      data: { items, total: items.length, types: items.length ? [{ type: 'products', label: 'Producto', count: items.length, always_kept: false }] : [] },
    });
    await fixture.whenStable();
  };
  const open = async (items: TrashItem[]) => {
    fixture = TestBed.createComponent(TrashPageComponent);
    await fixture.whenStable();
    await answer(items);
  };

  beforeEach(() => {
    permissions = ['store:trash:read', 'store:trash:delete'];
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: { currencyFormatStyle: () => 'dot_comma' } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (name: string) => permissions.includes(name) },
        },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('muestra qué se borró, quién y cuándo, y explica lo que no se puede eliminar sin ofrecer el botón', async () => {
    await open([item(), BLOCKED]);
    const rows = fixture.debugElement.query(By.directive(ResponsiveDataViewComponent)).componentInstance.data() as TrashRow[];
    expect(rows.map(({ name, who }) => [name, who])).toEqual([['Camiseta', 'Ana Ruiz'], ['Gorra', 'Sin registro']]);
    expect(rows[0].when).toContain('2026');
    expect(text()).toContain('No se puede eliminar porque tiene ventas.');
    const [remove] = page().actions;
    expect(remove.show!(rows[0])).toBeTrue();
    expect(remove.show!(rows[1])).toBeFalse();
  });

  it('busca y filtra por tipo desde la primera página', async () => {
    await open([item()]);
    page().onPage(2);
    await answer([item()]);
    page().onSearch(' gorra ');
    expect(listRequest().request.params.get('search')).toBe('gorra');
    page().onFilter({ type: 'products' });
    const { params } = listRequest().request;
    expect([params.get('type'), params.get('page')]).toEqual(['products', '1']);
  });

  it('elimina uno solo después de escribir ELIMINAR', async () => {
    await open([item()]);
    page().actions[0].action(page().rows()[0]);
    await fixture.whenStable();
    expect(text()).toContain('no se puede deshacer');
    modal()!.confirm();
    http.expectNone((req) => req.method === 'DELETE');

    modal()!.typed.set('eliminar');
    modal()!.confirm();
    const request = http.expectOne(`${URL}/products/7`);
    expect(request.request.method).toBe('DELETE');
    expect(request.request.body).toEqual({ confirmation: 'ELIMINAR' });
    request.flush({ data: null });
    await settle();
    await answer([]);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(modal()).toBeUndefined();
    expect(text()).toContain('La papelera está vacía');
  });

  it('vacía por partes, repasa lo que quedó y dice cuánto se eliminó y se conservó', async () => {
    await open([item(), BLOCKED]);
    expect(page().barActions().map((action) => action.label)).toEqual(['Vaciar papelera']);
    page().onBarAction('empty');
    await fixture.whenStable();
    modal()!.typed.set('ELIMINAR');
    modal()!.confirm();
    const step = async (cursor: string | undefined, data: { deleted: number; kept: number; failed: number; next: string | null }) => {
      const request = http.expectOne(`${URL}/empty`);
      expect(request.request.body.confirmation).toBe('ELIMINAR');
      expect(request.request.body.cursor).toBe(cursor);
      request.flush({ data });
      await settle();
    };
    await step(undefined, { deleted: 2, kept: 0, failed: 0, next: 'products:9' });
    await step('products:9', { deleted: 1, kept: 2, failed: 0, next: null });
    await step(undefined, { deleted: 1, kept: 1, failed: 0, next: null });
    await step(undefined, { deleted: 0, kept: 1, failed: 0, next: null });
    await answer([BLOCKED]);
    expect(toast.success).toHaveBeenCalledOnceWith('Se eliminó para siempre: 4 elementos. Se conservó: 1 elemento.');
  });

  it('antes de vaciar dice cuánto hay de cada tipo, aunque haya un filtro, y que lo archivado no vuelve', async () => {
    await open([item()]);
    page().onFilter({ type: 'products' });
    listRequest().flush({
      data: {
        items: [item()],
        total: 1,
        types: [
          { type: 'products', label: 'Producto', count: 1, always_kept: false },
          { type: 'crm_pipelines', label: 'Embudo de ventas', count: 2, always_kept: false },
          { type: 'media', label: 'Foto o video', count: 5, always_kept: true },
        ],
      },
    });
    await fixture.whenStable();
    page().onBarAction('empty');
    await fixture.whenStable();
    const lines = [...(fixture.nativeElement as HTMLElement).querySelectorAll('#trash-confirm-text li')];
    expect(lines.map((line) => line.textContent?.trim())).toEqual(['Producto (1)', 'Embudo de ventas (2)']);
    expect(text()).toContain('hasta 3 elementos');
    expect(text()).toContain('las fotos y videos de la galería también');
    expect(text()).toContain('ya no se podrá restaurar');
  });

  it('no ofrece vaciar cuando solo queda lo que se conserva', async () => {
    await open([BLOCKED]);
    expect(page().barActions()).toEqual([]);
    page().onFilter({ type: 'media' });
    listRequest().flush({
      data: { items: [], total: 0, types: [{ type: 'media', label: 'Foto o video', count: 30, always_kept: true }] },
    });
    await fixture.whenStable();
    expect(page().barActions()).toEqual([]);
  });

  it('si algo falla al vaciar, dice cuánto se eliminó y cuánto falta, sin decir que está en uso', async () => {
    await open([item(), BLOCKED]);
    void page().empty();
    for (const deleted of [2, 0]) {
      http.expectOne(`${URL}/empty`).flush({ data: { deleted, kept: 1, failed: 1, next: null } });
      await settle();
    }
    await answer([BLOCKED]);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledOnceWith(
      'Se eliminó para siempre: 2 elementos. Se conservó: 1 elemento. No se pudo eliminar: 1 elemento. Inténtalo de nuevo.',
    );
  });

  it('si el servidor lo rechaza, explica el motivo y vuelve a cargar la lista', async () => {
    await open([item()]);
    void page().deleteOne(item());
    http.expectOne(`${URL}/products/7`).flush(
      { error_code: 'TRASH_ITEM_IN_USE', message: 'No se puede eliminar porque tiene ventas.' },
      { status: 409, statusText: 'Conflict' },
    );
    await settle();
    await answer([BLOCKED]);
    expect(toast.error).toHaveBeenCalledOnceWith('No se puede eliminar porque tiene ventas.');
  });

  it('sin permiso para eliminar solo se puede mirar', async () => {
    permissions = ['store:trash:read'];
    await open([item()]);
    expect(page().actions[0].show!(page().rows()[0])).toBeFalse();
    expect(page().barActions()).toEqual([]);
  });

  it('si el servidor responde 403 muestra falta de permiso en vez de error de conexión', async () => {
    fixture = TestBed.createComponent(TrashPageComponent);
    await fixture.whenStable();
    listRequest().flush({ message: 'Forbidden' }, { status: 403, statusText: 'Forbidden' });
    await fixture.whenStable();
    expect(text()).toContain('No tienes permiso para ver la papelera');
    expect(text()).not.toContain('Revisa tu conexión');
  });
});
