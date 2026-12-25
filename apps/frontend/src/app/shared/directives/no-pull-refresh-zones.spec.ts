import { provideZonelessChangeDetection, Type } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { AforoQrScannerComponent } from '../../private/modules/store/memberships/access/components/aforo-qr-scanner/aforo-qr-scanner.component';
import { TemplateBasePdfEditorComponent } from '../../private/modules/store/documents/pages/templates-editor/template-base-pdf-editor.component';
import { ImageSourceModalComponent } from '../components/image-source-modal/image-source-modal.component';
import { MapViewComponent } from '../components/map-view/map-view.component';
import { ToastService } from '../components/toast/toast.service';
import { ImageUploadService } from '../services/image-upload.service';
import { photoFile } from '../utils/testing-photo';

/** Lo que se mueve con el dedo sin scroll propio no recarga la página al bajarlo. */
describe('Zonas que se mueven con el dedo: sin «jalar para refrescar»', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ImageUploadService, useValue: {} },
        { provide: ToastService, useValue: {} },
      ],
    });
  });

  function open<T>(type: Type<T>, inputs: Record<string, unknown> = {}): ComponentFixture<T> {
    const fixture = TestBed.createComponent(type);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    return fixture;
  }
  const marked = (fixture: ComponentFixture<unknown>, selector: string): boolean => {
    fixture.detectChanges();
    const zone = fixture.nativeElement.querySelector(selector) as HTMLElement;
    const result = zone.hasAttribute('data-no-pull-refresh');
    fixture.destroy();
    return result;
  };

  it('el mapa de una ruta', () => {
    expect(marked(open(MapViewComponent), '.mv-map')).toBeTrue();
  });

  it('los recuadros del PDF base', () => {
    const box = { page: 1, x: 10, y: 10, width: 100, height: 20 };
    const fixture = open(TemplateBasePdfEditorComponent, {
      body: { fields: [{ ...box, value: 'NIT' }], signature_slots: [] },
      pages: [{ image: 'data:,', width_pt: 600, height_pt: 800 }],
    });
    expect(marked(fixture, '[data-testid="field-box"]')).toBeTrue();
  });

  it('el marco para recortar una foto', async () => {
    const fixture = open(ImageSourceModalComponent, { isOpen: true });
    const file = await photoFile(60, 40);
    await fixture.componentInstance.onFileSelect({ target: { files: [file], value: '' } } as unknown as Event);
    expect(marked(fixture, '.crop-checkerboard')).toBeTrue();
  });

  for (const mode of ['floating', 'fullscreen'] as const) {
    it(`el escáner de aforo en modo ${mode}: ${mode === 'floating' ? 'sí' : 'no'} se mueve`, () => {
      localStorage.removeItem('vendix:aforo-qr-scanner:view');
      const fixture = open(AforoQrScannerComponent, { isOpen: true, defaultMode: mode });
      // Sin cámara en la prueba.
      spyOn(fixture.componentInstance as unknown as { start: () => Promise<void> }, 'start').and.resolveTo();
      expect(marked(fixture, '.scanner-overlay')).toBe(mode === 'floating');
    });
  }
});
