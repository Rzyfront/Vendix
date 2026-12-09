import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DialogService } from '../../../../../../../shared/components/dialog/dialog.service';
import { MmToPxService } from '../../../../../../../shared/services/print/mm-to-px.service';
import { PrintGatewayClientService } from '../../../../../../../shared/services/print/print-gateway-client.service';
import type { PrintTemplate } from '../../../../../../../core/models/print-formats.model';
import { PrintFormatsFacade } from '../../services/print-formats.facade';
import { PrintLibraryModalComponent } from './print-library-modal.component';

function template(overrides: Partial<PrintTemplate>): PrintTemplate {
  return {
    id: 1,
    name: 'Plantilla',
    format_type: 'pos_sale_ticket',
    definition: { paper: { width_mm: 80 }, sections: [] },
    is_system: false,
    is_shared: false,
    store_id: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  } as unknown as PrintTemplate;
}

describe('PrintLibraryModalComponent (r9 H20)', () => {
  const templates = signal<PrintTemplate[]>([]);
  let fixture: ComponentFixture<PrintLibraryModalComponent>;

  async function setup(list: PrintTemplate[]): Promise<void> {
    templates.set(list);
    await TestBed.configureTestingModule({
      imports: [PrintLibraryModalComponent],
      providers: [
        {
          provide: PrintFormatsFacade,
          useValue: {
            libraryTemplates: templates,
            libraryLoading: () => false,
            libraryError: () => null,
            editorFormatType: () => 'pos_sale_ticket',
            selectedFormatDetail: () => null,
            isDirty: () => false,
            isSaving: () => false,
          },
        },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(false) } },
        { provide: PrintGatewayClientService, useValue: {} },
        { provide: MmToPxService, useValue: { mmToPx: (mm: number) => mm } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(PrintLibraryModalComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  afterEach(() => fixture?.destroy());

  it('rotula cada plantilla por su dueño: Vendix, esta tienda u organización', async () => {
    await setup([
      template({ id: 1, name: 'De fábrica', is_system: true }),
      template({ id: 2, name: 'De la tienda', store_id: 5 }),
      template({ id: 3, name: 'De la org', store_id: null }),
    ]);
    const text = document.body.textContent ?? '';
    expect(text).toContain('Plantilla de Vendix');
    expect(text).toContain('Plantilla de esta tienda');
    expect(text).toContain('Plantilla de la organización');
    expect(text).toContain('Elige una plantilla de Vendix, de tu tienda o de tu organización');
  });
});
