import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DialogService } from '../../../../../../../shared/components/dialog/dialog.service';
import { MmToPxService } from '../../../../../../../shared/services/print/mm-to-px.service';
import { PrintGatewayClientService } from '../../../../../../../shared/services/print/print-gateway-client.service';
import type { PrintTemplate } from '../../../../../../../core/models/print-formats.model';
import { PrintFormatsFacade } from '../../services/print-formats.facade';
import { PrintLibraryModalComponent } from './print-library-modal.component';

/**
 * QUI-1199 (r5 H8) · Como dueño de una tienda, en el editor de impresión
 * elijo «Usar otra plantilla»: veo tarjetas, un aviso si algo falla y una
 * confirmación (con el aviso de cambios sin guardar) antes de que cambie lo
 * que imprime la caja.
 */
describe('PrintLibraryModalComponent (QUI-1199 r5 H8)', () => {
  let fixture: ComponentFixture<PrintLibraryModalComponent>;
  let confirm: jasmine.Spy;
  let cloneTemplate: jasmine.Spy;
  const libraryTemplates = signal<PrintTemplate[]>([]);
  const libraryLoading = signal(false);
  const libraryError = signal<string | null>(null);
  const isDirty = signal(false);

  const template = (id: number, name: string): PrintTemplate =>
    ({
      id,
      format_type: 'quotation',
      name,
      description: 'Descripción',
      definition: { paper: { width_mm: 80 }, sections: [{}, {}], columns: [] },
      is_system: id === 1,
      is_shared: true,
      created_at: '',
      updated_at: '2026-12-01',
    }) as unknown as PrintTemplate;

  const root = () => fixture.nativeElement as HTMLElement;
  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  beforeEach(async () => {
    libraryTemplates.set([template(1, 'Clásica'), template(2, 'Compacta')]);
    libraryLoading.set(false);
    libraryError.set(null);
    isDirty.set(false);
    confirm = jasmine.createSpy('confirm').and.resolveTo(true);
    cloneTemplate = jasmine.createSpy('cloneTemplate').and.resolveTo(true);
    await TestBed.configureTestingModule({
      imports: [PrintLibraryModalComponent],
      providers: [
        { provide: DialogService, useValue: { confirm } },
        { provide: MmToPxService, useValue: { mmToPx: (mm: number) => mm * 3.78 } },
        { provide: PrintGatewayClientService, useValue: { previewFormat: () => new Promise(() => undefined) } },
        {
          provide: PrintFormatsFacade,
          useValue: {
            libraryTemplates,
            libraryLoading,
            libraryError,
            isDirty,
            isSaving: signal(false),
            selectedFormatDetail: signal({ name: 'Cotización' }),
            editorFormatType: signal('quotation'),
            cloneTemplate,
            loadLibraryTemplates: jasmine.createSpy('loadLibraryTemplates').and.resolveTo(),
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(PrintLibraryModalComponent);
    fixture.componentRef.setInput('isOpen', true);
    await settle();
  });

  const useButton = (id: number) =>
    root().ownerDocument.querySelector(`[data-testid="template-card-library-${id}"] app-button button`) as HTMLButtonElement;

  it('muestra una tarjeta por plantilla y pide confirmar con el texto del listado antes de aplicar', async () => {
    expect(root().ownerDocument.querySelector('[data-testid="template-card-library-2"]')).not.toBeNull();
    useButton(2).click();
    await settle();

    expect(confirm).toHaveBeenCalledWith(
      jasmine.objectContaining({
        message: jasmine.stringContaining('«Compacta» pasará a ser lo que la tienda imprime en Cotización.'),
      }),
    );
    expect(cloneTemplate).toHaveBeenCalledWith(2);
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });

  it('avisa si hay cambios sin guardar y, si se cancela, no aplica nada', async () => {
    isDirty.set(true);
    confirm.and.resolveTo(false);
    useButton(1).click();
    await settle();

    expect(confirm.calls.mostRecent().args[0].message).toContain('cambios sin guardar');
    expect(cloneTemplate).not.toHaveBeenCalled();
    expect(fixture.componentInstance.isOpen()).toBeTrue();
  });

  it('un segundo clic mientras se aplica no aplica dos veces', async () => {
    let finish!: (value: boolean) => void;
    cloneTemplate.and.returnValue(new Promise<boolean>((resolve) => (finish = resolve)));
    useButton(1).click();
    await settle();
    useButton(1).click();
    await settle();
    finish(true);
    await settle();

    expect(cloneTemplate).toHaveBeenCalledTimes(1);
  });

  it('muestra el error de carga con «Reintentar» y el estado vacío', async () => {
    libraryError.set('No se pudo cargar');
    await settle();
    expect(root().ownerDocument.body.textContent).toContain('No pudimos cargar las plantillas');

    libraryError.set(null);
    libraryTemplates.set([]);
    await settle();
    expect(root().ownerDocument.body.textContent).toContain('No hay otras plantillas para este formato');
  });
});
