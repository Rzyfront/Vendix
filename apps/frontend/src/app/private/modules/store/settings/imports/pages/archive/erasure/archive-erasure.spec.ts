import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting, type TestRequest } from '@angular/common/http/testing';
import type { Type } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { environment } from '../../../../../../../../../environments/environment';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import { importReviewProviders } from '../../run/review/review.testing';
import { ImportArchiveAttachmentsComponent } from './archive-attachments.component';
import type { ImportPersonImpact } from './archive-erasure.api';
import { ImportArchivePersonModalComponent } from './archive-person-modal.component';

const BASE = `${environment.apiUrl}/store/imports/archive`;
const LIST = `${BASE}/7/attachments`;

const impact = (over: Partial<ImportPersonImpact> = {}): ImportPersonImpact => ({
  rows: 0, by_index: 0, by_content: 0, same_invoice: 0, mentions: 0, same_name: 0, attachments: 0, attachment_ids: [], kept: [], originals: 0,
  original_ids: [], unread_original_ids: [], sets: [], same_figure: [], same_number: [], called: [], unfinished: [], names: [], doubtful: [], codes: [], about: [], blocked: [], next: null, unseen: { open: 0, failed: 0, unread: 0, unlinked: 0, reviewing: 0 }, ...over,
});

/**
 * Como dueño de una tienda, en «Datos del sistema anterior», quiero guardar los
 * PDF de mis facturas viejas y borrar los datos de una persona que me lo pide,
 * leyendo antes qué se va a borrar.
 */
describe('Adjuntos y borrado del archivo (u6-14, §18.2)', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<unknown>;

  const render = <T>(component: Type<T>, inputs: Record<string, unknown> = {}): T => {
    TestBed.configureTestingModule({
      imports: [component],
      providers: [provideHttpClient(), provideHttpClientTesting(), ...importReviewProviders(() => []), { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) }],
    });
    http = TestBed.inject(HttpTestingController);
    const created = TestBed.createComponent(component);
    for (const [name, value] of Object.entries(inputs)) created.componentRef.setInput(name, value);
    fixture = created;
    fixture.detectChanges();
    return created.componentInstance;
  };
  const painted = async (): Promise<void> => {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
  };
  const el = (): HTMLElement => fixture.nativeElement;
  const text = (): string => el().textContent!.replace(/\s+/g, ' ').trim();
  const button = (name: string): HTMLButtonElement | undefined =>
    Array.from(el().querySelectorAll('button')).find((b) => b.textContent!.trim() === name || b.getAttribute('aria-label') === name);
  const type = async (value: string): Promise<void> => {
    // A field of a form listens one step after it is painted.
    await painted();
    const input = el().querySelector<HTMLInputElement>('input:not([type="checkbox"])')!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await painted();
  };
  const give = async (request: TestRequest, data: unknown, meta?: unknown): Promise<void> => {
    request.flush({ success: true, data, meta });
    await painted();
  };
  const preview = (): TestRequest => http.expectOne(`${BASE}/erasure/preview`);
  const erasure = (): TestRequest => http.expectOne(`${BASE}/erasure`);

  afterEach(() => http.verify());

  describe('Documentos adjuntos', () => {
    const zip = new File(['zip'], 'facturas.zip');
    const none = { next_cursor: null, total: 0, unlinked: 0 };

    it('sube el ZIP directo, dice cuántos quedaron unidos y muestra los que no', async () => {
      const component = render(ImportArchiveAttachmentsComponent, { archiveId: 7, name: 'Ventas', canAdd: true });
      await give(http.expectOne((r) => r.url === LIST && r.params.get('unlinked') === 'true'), [], none);
      component.add(zip);
      const asked = http.expectOne(`${LIST}/upload`);
      expect(asked.request.body).toEqual({ file_name: 'facturas.zip', size_bytes: 3 });
      await give(asked, { upload_id: 'u-1', upload_url: 'https://s3.test/zip', headers: { 'Content-Type': 'application/zip', 'Content-Length': '3', 'x-amz-server-side-encryption': 'AES256' } });
      const put = http.expectOne('https://s3.test/zip');
      expect(put.request.headers.keys()).toEqual(['Content-Type', 'x-amz-server-side-encryption']);
      put.flush('');
      await painted();
      expect(text()).toContain('Revisando y guardando los documentos');
      const save = http.expectOne((r) => r.url === LIST && r.method === 'POST');
      expect(save.request.body).toEqual({ upload_id: 'u-1' });
      await give(save, { saved: 201, linked: 200, unlinked: 1, repeated: 0, skipped: [{ file_name: 'leeme.txt', reason: 'not_pdf_or_image' }] });
      await give(http.expectOne((r) => r.url === LIST && r.method === 'GET'), [{ id: 5, file_name: 'contrato.pdf', document_number: null, size_bytes: 9 }], { next_cursor: null, total: 201, unlinked: 1 });
      expect(text()).toContain('200 documentos quedaron unidos a su registro. 1 quedó sin vincular.');
      expect(text()).toContain('leeme.txt');
      expect(text()).toContain('Documentos sin vincular');
      expect(button('Descargar contrato.pdf')).toBeDefined();
    });

    it('lo que rechaza el servidor se lee tal cual y se puede volver a intentar', async () => {
      const component = render(ImportArchiveAttachmentsComponent, { archiveId: 7, canAdd: true });
      await give(http.expectOne((r) => r.url === LIST), [], none);
      component.add(new File(['x'], 'respaldo.bak'));
      await painted();
      expect(text()).toContain('Sube los documentos en un solo archivo ZIP');
      component.add(zip);
      http.expectOne(`${LIST}/upload`).flush({ success: false, error_code: 'X', message: 'Todavía estamos guardando estos datos.' }, { status: 409, statusText: 'x' });
      await painted();
      expect(text()).toContain('Todavía estamos guardando estos datos.');
      expect(component.working()).toBeFalse();
    });

    it('una fila sin documentos no dice nada', async () => {
      render(ImportArchiveAttachmentsComponent, { archiveId: 7, row: 12 });
      await give(http.expectOne((r) => r.url === LIST && r.params.get('row') === '12'), [], { ...none, total: 5 });
      expect(text()).toBe('');
    });
  });

  describe('Borrar datos de una persona', () => {
    const look = async (seen: ImportPersonImpact, more?: ImportPersonImpact): Promise<ImportArchivePersonModalComponent> => {
      const component = render(ImportArchivePersonModalComponent);
      await type('52.123.456');
      button('Buscar sus datos')!.click();
      const request = preview();
      expect(request.request.body).toEqual({ document: '52.123.456' });
      await give(request, seen);
      if (more) {
        const named = preview();
        expect(named.request.body).toEqual({ document: '52.123.456', names: seen.names });
        await give(named, more);
      }
      return component;
    };

    it('avisa antes qué se borra, pide ELIMINAR y sigue hasta la última parte', async () => {
      const component = await look(impact({ rows: 3, by_index: 2, by_content: 1, originals: 1, attachments: 1, names: ['Laura Gómez'] }), impact({ rows: 3 }));
      expect(text()).toContain('3 filas de esta persona');
      expect(text()).toContain('2 por su documento, 1 más dentro del contenido');
      expect(text()).toContain('1 archivo original completo, porque no se puede editar');
      expect(el().querySelector('input[type="checkbox"]')).toBeNull();

      await type('borrar');
      button('Borrar sus datos')!.click();
      await painted();
      expect(text()).toContain('Escribe ELIMINAR tal como aparece');

      await type('ELIMINAR');
      button('Borrar sus datos')!.click();
      const first = erasure();
      expect(first.request.body).toEqual({ document: '52.123.456', typed_confirmation: 'ELIMINAR' });
      await give(first, impact({ rows: 2, next: 40, unseen: null }));
      const second = erasure();
      expect(second.request.body).toEqual({ document: '52.123.456', typed_confirmation: 'ELIMINAR', after: 40 });
      await give(second, impact({ rows: 1 }));
      expect(text()).toContain('Borramos 3 filas de esta persona');
      let closed: boolean | undefined;
      component.closed.subscribe((erased) => (closed = erased));
      button('Cerrar')?.click();
      expect(component.document()).toBe('');
      expect(closed).toBeTrue();
    });

    it('las filas con el mismo nombre y sin documento solo van si se marcan', async () => {
      await look(impact({ rows: 1, by_index: 1, names: ['Laura Gómez'] }), impact({ rows: 3, same_name: 2 }));
      expect(text()).toContain('Borrar también 2 filas con el mismo nombre y sin documento');
      el().querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
      await give(preview(), impact({ rows: 3, by_index: 1, same_name: 2 }));
      await type('ELIMINAR');
      button('Borrar sus datos')!.click();
      const request = erasure();
      expect(request.request.body).toEqual({ document: '52.123.456', typed_confirmation: 'ELIMINAR', names: ['Laura Gómez'] });
      await give(request, impact({ rows: 3 }));
    });

    it('sin datos no deja borrar, y dice dónde nadie pudo mirar', async () => {
      await look(impact({ unseen: { open: 1, failed: 0, unread: 0, unlinked: 2, reviewing: 1 } }));
      expect(text()).toContain('No encontramos datos con ese documento.');
      expect(text()).toContain('1 importación todavía se está guardando');
      expect(text()).toContain('1 importación sin confirmar puede traer a esta persona');
      expect(text()).toContain('Documentos sin vincular');
      expect(button('Borrar sus datos')).toBeUndefined();
    });

    it('lo que todavía no se puede tocar no se da por borrado', async () => {
      const waiting = impact({ blocked: [{ archive_id: 7, label: 'Ventas', import_number: 9, rows: 2, mentions: 0 }] });
      await look(impact({ rows: 1, by_index: 1 }));
      await type('ELIMINAR');
      button('Borrar sus datos')!.click();
      await give(erasure(), waiting);
      expect(text()).toContain('Todavía quedan datos por borrar');
      expect(text()).toContain('Repite la solicitud más tarde');
      expect(text()).not.toContain('Borramos');
    });

    it('antes de borrar dice en qué datos está, y lo que no se va a tocar', async () => {
      const set = { archive_id: 7, label: 'Ventas', import_number: 9, rows: 1, mentions: 2 };
      await look(impact({
        rows: 1, by_index: 1, mentions: 2, originals: 1, original_ids: [4], unread_original_ids: [4], sets: [set],
        same_figure: [{ ...set, label: 'Productos', rows: 3, mentions: 0, names: [], unnamed: 0, unnamed_rows: [] }],
        kept: [{ id: 5, archive_id: 7, label: 'Ventas', import_number: 9, file_name: 'CE-7.pdf' }],
      }));
      expect(el().querySelector('[data-testid="person-sets"]')!.textContent).toContain('Ventas (importación #9): 1 fila y 2 donde solo se quitan sus datos');
      expect(text()).toContain('código o número de comprobante en 3 filas de: Productos (importación #9)');
      expect(text()).toContain('CE-7.pdf en Ventas (importación #9)');
      expect(text()).toContain('Alguno no se pudo leer completo');
    });

    it('siempre dice de quién son las filas y con qué código la llamaba el otro sistema', async () => {
      await look(impact({ rows: 2, by_index: 2, names: ['Pedro Ruiz'], codes: ['CLI-1045'] }), impact({ rows: 2 }));
      expect(el().querySelector('[data-testid="person-names"]')!.textContent).toContain('Esas filas son de: Pedro Ruiz');
      expect(text()).toContain('con el código CLI-1045');
    });

    it('las filas en duda se avisan, y su nombre solo va si se marca', async () => {
      const doubt = { archive_id: 7, label: 'Contactos', import_number: 9, rows: 1, mentions: 0, names: ['Laura Gómez'], unnamed: 0, unnamed_rows: [] };
      await look(impact({ doubtful: [doubt] }));
      expect(text()).toContain('No encontramos filas que sean con seguridad de esta persona.');
      expect(text()).toContain('No sabemos si 1 fila es de esta persona, en: Contactos (importación #9)');
      expect(button('Borrar sus datos')).toBeUndefined();
      const box = el().querySelector<HTMLInputElement>('[data-testid="person-doubts"] input')!;
      expect(box.checked).toBeFalse();
      box.click();
      const count = preview();
      expect(count.request.body).toEqual({ document: '52.123.456', names: ['Laura Gómez'] });
      await give(count, impact({ rows: 1, same_name: 1, originals: 1, original_ids: [4] }));
      expect(text()).toContain('1 fila de esta persona');
      expect(text()).toContain('1 por el nombre que confirmaste');
      expect(text()).toContain('1 archivo original completo');
      expect(text()).not.toContain('No sabemos si');
      await type('ELIMINAR');
      button('Borrar sus datos')!.click();
      const request = erasure();
      expect(request.request.body).toEqual({ document: '52.123.456', typed_confirmation: 'ELIMINAR', names: ['Laura Gómez'] });
      await give(request, impact({ rows: 1, same_name: 1 }));
      expect(text()).toContain('Borramos 1 fila de esta persona');
    });

    it('el nombre de una fila con su número como código también se ofrece', async () => {
      const component = await look(impact({ same_figure: [{ archive_id: 7, label: 'Saldos', import_number: 9, rows: 1, mentions: 0, names: ['Laura Gomez'], unnamed: 0, unnamed_rows: [] }] }));
      expect(text()).toContain('No encontramos filas que sean con seguridad de esta persona.');
      expect(component.doubts()).toEqual(['Laura Gomez']);
    });

    it('las filas con su documento y sin nombre se confirman por conjunto, diciendo cuáles son', async () => {
      const set = { archive_id: 7, label: 'Movimientos', import_number: 9, rows: 2, mentions: 0, names: [], unnamed: 2, unnamed_rows: [2, 5] };
      await look(impact({ doubtful: [set, { ...set, archive_id: null, unnamed: 0, unnamed_rows: [] }] }));
      const boxes = el().querySelectorAll<HTMLInputElement>('[data-testid="person-unnamed"] input');
      expect(boxes.length).toBe(1);
      expect(el().querySelector('[data-testid="person-unnamed"]')!.textContent).toContain('Movimientos (importación #9): 2 filas tienen ese mismo número y ningún nombre (filas 2, 5). Son de esta persona');
      boxes[0].click();
      const count = preview();
      expect(count.request.body).toEqual({ document: '52.123.456', sets: [7] });
      await give(count, impact({ rows: 2, by_content: 2 }));
      await type('ELIMINAR');
      button('Borrar sus datos')!.click();
      const request = erasure();
      expect(request.request.body).toEqual({ document: '52.123.456', typed_confirmation: 'ELIMINAR', sets: [7] });
      await give(request, impact({ rows: 2 }));
      expect(text()).toContain('Borramos 2 filas de esta persona');
    });

    it('avisa dónde más está su nombre y qué otra hoja trae filas de sus facturas', async () => {
      const set = { archive_id: 8, label: 'Ventas', import_number: 9, rows: 3, mentions: 0 };
      await look(impact({ rows: 1, by_index: 1, names: ['Laura Gómez'], same_number: [{ ...set, label: 'Detalle' }] }), impact({ rows: 1, called: [set] }));
      expect(text()).toContain('Sus facturas también tienen filas en: Detalle (importación #9)');
      expect(text()).toContain('Su nombre también aparece, sin su documento, en 3 filas de: Ventas (importación #9)');
    });

    it('un nombre en duda que ya es de ella no se pregunta dos veces', async () => {
      const doubt = { archive_id: 7, label: 'Contactos', import_number: 9, rows: 1, mentions: 0, names: ['GOMEZ LAURA', 'Marta Díaz'], unnamed: 0, unnamed_rows: [] };
      const component = await look(impact({ rows: 1, by_index: 1, names: ['Laura Gómez'], doubtful: [doubt] }), impact({ rows: 2, same_name: 1 }));
      expect(component.doubts()).toEqual(['Marta Díaz']);
    });

    it('al marcar a quien atendió dice cuánto se quita, y al desmarcarlo vuelve a lo de antes', async () => {
      const doubt = { archive_id: 7, label: 'Ventas', import_number: 9, rows: 2, mentions: 2, names: ['Pedro Ruiz', 'Laura'], unnamed: 0, unnamed_rows: [] };
      const component = await look(impact({ mentions: 2, doubtful: [doubt] }));
      const boxes = () => el().querySelectorAll<HTMLInputElement>('[data-testid="person-doubts"] input');
      expect(component.doubts()).toEqual(['Pedro Ruiz', 'Laura']);
      boxes()[0].click();
      const old = preview();
      boxes()[1].click();
      expect(old.cancelled).toBeTrue();
      const both = preview();
      expect(both.request.body).toEqual({ document: '52.123.456', names: ['Pedro Ruiz', 'Laura'] });
      await painted();
      expect(button('Borrar sus datos')!.disabled).toBeTrue();
      await give(both, impact({ rows: 1, same_name: 1, mentions: 1 }));
      expect(text()).toContain('1 fila de esta persona');
      boxes()[0].click();
      await give(preview(), impact({ mentions: 2 }));
      expect(text()).not.toContain('fila de esta persona');
      boxes()[1].click();
      await painted();
      expect(text()).toContain('No sabemos si 2 filas son de esta persona');
      expect(component.planned()).toBeNull();
    });

    it('si no se pudo contar, el nombre queda sin marcar', async () => {
      const component = await look(impact({ doubtful: [{ archive_id: 7, label: 'Ventas', import_number: 9, rows: 1, mentions: 0, names: ['Laura'], unnamed: 0, unnamed_rows: [] }] }));
      el().querySelector<HTMLInputElement>('[data-testid="person-doubts"] input')!.click();
      preview().flush(null, { status: 500, statusText: 'x' });
      await painted();
      expect(text()).toContain('No pudimos terminar; intenta de nuevo');
      expect(component.confirmed()).toEqual([]);
      expect(button('Borrar sus datos')).toBeUndefined();
    });

    it('con un borrado que se cortó no dice que no hay nada, y deja terminarlo', async () => {
      await look(impact({ unfinished: [{ archive_id: 7, label: 'Ventas', import_number: 9, rows: 0, mentions: 0 }] }));
      expect(text()).not.toContain('No encontramos datos');
      expect(text()).toContain('Un borrado anterior se cortó');
      await type('eliminar');
      button('Borrar sus datos')!.click();
      await give(erasure(), impact());
      expect(text()).toContain('Borramos sus datos');
      expect(text()).toContain('hace menos de 7 días');
    });

    it('el mismo original y el mismo documento en dos partes se cuentan una vez', async () => {
      const component = render(ImportArchivePersonModalComponent);
      await type('52.123.456');
      button('Buscar sus datos')!.click();
      const file = { id: 5, archive_id: 7, label: 'Ventas', import_number: 9, file_name: 'FV-1.pdf' };
      await give(preview(), impact({ rows: 1, original_ids: [4], originals: 1, attachment_ids: [], kept: [file], next: 7, unseen: null }));
      await give(preview(), impact({ rows: 1, original_ids: [4], originals: 1, attachment_ids: [5], attachments: 1 }));
      expect(component.seen()).toEqual(jasmine.objectContaining({ rows: 2, originals: 1, attachments: 1, kept: [] }));
    });

    it('si se corta, lo dice y se puede repetir', async () => {
      await look(impact({ rows: 1, by_index: 1 }));
      await type('ELIMINAR');
      button('Borrar sus datos')!.click();
      erasure().flush(null, { status: 500, statusText: 'x' });
      await painted();
      expect(text()).toContain('No pudimos terminar; intenta de nuevo');
      button('Borrar sus datos')!.click();
      await give(erasure(), impact({ rows: 1 }));
      expect(text()).toContain('Borramos 1 fila de esta persona');
    });

    it('al marcar «mismo nombre» recalcula el impacto y si falla lo vuelve a desmarcar (M9)', async () => {
      const component = await look(
        impact({ rows: 1, by_index: 1, names: ['Laura Gómez'] }),
        impact({ rows: 3, same_name: 2 }),
      );
      component.onAlsoSame(true);
      const req = preview();
      expect(req.request.body).toEqual({ document: '52.123.456', names: ['Laura Gómez'] });
      await give(req, impact({ rows: 3, by_index: 1, same_name: 2 }));
      expect(component.planned()?.rows).toBe(3);

      component.onAlsoSame(false);
      await painted();
      expect(component.planned()).toBeNull();

      component.onAlsoSame(true);
      preview().flush(null, { status: 500, statusText: 'x' });
      await painted();
      expect(component.alsoSame()).toBeFalse();
      expect(component.planned()).toBeNull();
    });
  });
});
