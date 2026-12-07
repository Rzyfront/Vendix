import { NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ManufacturingOrdersService } from '../../../services';
import { BatchDocumentViewerComponent } from './batch-document-viewer.component';

/** QUI-1011 — visor de la documentación del lote (imprimir / descargar el mismo PDF). */
describe('BatchDocumentViewerComponent', () => {
  let getBatchDocument: jasmine.Spy;

  const create = () => {
    const fixture = TestBed.createComponent(BatchDocumentViewerComponent);
    fixture.componentRef.setInput('orderId', 7);
    fixture.componentRef.setInput('orderNumber', 'OP-000007');
    fixture.detectChanges();
    return fixture;
  };

  beforeEach(() => {
    getBatchDocument = jasmine
      .createSpy('getBatchDocument')
      .and.returnValue(of(new Blob(['%PDF'], { type: 'application/pdf' })));
    TestBed.configureTestingModule({
      imports: [BatchDocumentViewerComponent],
      providers: [{ provide: ManufacturingOrdersService, useValue: { getBatchDocument } }],
    });
    TestBed.overrideComponent(BatchDocumentViewerComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
  });

  it('pide el PDF de la orden y lo deja listo para imprimir y descargar', () => {
    const fixture = create();
    const viewer = fixture.componentInstance;

    expect(getBatchDocument).toHaveBeenCalledOnceWith(7);
    expect(viewer.loading()).toBeFalse();
    expect(viewer.pdfUrl()).not.toBeNull();
    expect(viewer.error()).toBeNull();
  });

  it('si el documento no se puede generar muestra el motivo', () => {
    getBatchDocument.and.returnValue(throwError(() => 'Orden no encontrada'));

    const fixture = create();

    expect(fixture.componentInstance.pdfUrl()).toBeNull();
    expect(fixture.componentInstance.error()).toBe('Orden no encontrada');
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('[data-testid="batch-document-error"]')?.textContent?.trim()).toBe(
      'Orden no encontrada',
    );
  });

  it('descarga el PDF con el número de la orden en el nombre', () => {
    const fixture = create();
    const click = spyOn(HTMLAnchorElement.prototype, 'click');
    let name = '';
    click.and.callFake(function (this: HTMLAnchorElement) {
      name = this.download;
    });

    fixture.componentInstance.download();

    expect(click).toHaveBeenCalled();
    expect(name).toBe('documentacion-lote-OP-000007.pdf');
  });
});
