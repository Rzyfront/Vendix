import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { FirePreview } from '../../interfaces';
import { KitchenConfirmModalComponent } from './kitchen-confirm-modal.component';

/**
 * QUI-1000 — el modal «Verificar ticket para cocinar» lista las adiciones de
 * cada plato con cantidad y unidad: 0.5 kg y 1 kg se muestran; solo «×1» sin
 * unidad se omite.
 */
describe('KitchenConfirmModalComponent — adiciones (QUI-1000)', () => {
  const preview: FirePreview = {
    order_id: 100,
    items: [
      {
        order_item_id: 10,
        product_id: 1,
        product_name: 'Torta',
        quantity: 2,
        notes: null,
        has_active_recipe: false,
        components: [],
        addons: [
          { group_name: 'Cubierta', option_name: 'Ganache', quantity: 500, uom: 'g', note: null },
          { group_name: 'Frutas', option_name: 'Fresas', quantity: 0.5, uom: 'kg', note: null },
          { group_name: 'Salsas', option_name: 'Arequipe', quantity: 1, uom: 'kg', note: null },
          { group_name: 'Velas', option_name: 'Vela de número', quantity: 1, uom: null, note: 'Número 7' },
        ],
      } as any,
    ],
    skipped_item_ids: [],
  } as FirePreview;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [KitchenConfirmModalComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
  });

  it('addonQuantityLabel muestra fracciones y unidad; omite solo ×1 sin unidad', () => {
    const fixture = TestBed.createComponent(KitchenConfirmModalComponent);
    const c = fixture.componentInstance;
    expect(c.addonQuantityLabel({ group_name: '', option_name: '', quantity: 500, uom: 'g', note: null })).toBe('×500 g');
    expect(c.addonQuantityLabel({ group_name: '', option_name: '', quantity: 0.5, uom: 'kg', note: null })).toBe('×0.5 kg');
    expect(c.addonQuantityLabel({ group_name: '', option_name: '', quantity: 1, uom: 'kg', note: null })).toBe('×1 kg');
    expect(c.addonQuantityLabel({ group_name: '', option_name: '', quantity: 1, uom: null, note: null })).toBeNull();
    // Payload de un backend previo, sin `uom`.
    expect(c.addonQuantityLabel({ group_name: '', option_name: '', quantity: 3, note: null })).toBe('×3');
  });

  it('renderiza cada adición con su cantidad, unidad y nota', async () => {
    const fixture = TestBed.createComponent(KitchenConfirmModalComponent);
    fixture.componentRef.setInput('mode', 'cook');
    fixture.componentRef.setInput('preview', preview);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();

    const root: ParentNode = fixture.nativeElement.querySelector('[data-testid="fire-preview-addons"]')
      ? fixture.nativeElement
      : document.body;
    const list = root.querySelector('[data-testid="fire-preview-addons"]');
    expect(list).withContext('lista de adiciones').not.toBeNull();
    const rows = Array.from(list!.querySelectorAll('li')).map((li) =>
      (li.textContent ?? '').replace(/\s+/g, ' ').trim(),
    );
    expect(rows[0]).toContain('Ganache');
    expect(rows[0]).toContain('×500 g');
    expect(rows[1]).toContain('×0.5 kg');
    expect(rows[2]).toContain('×1 kg');
    expect(rows[3]).toContain('Vela de número');
    expect(rows[3]).not.toContain('×1');
    expect(rows[3]).toContain('Número 7');
  });
});
