import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { RecipesService } from '../../../recipes/services/recipes.service';
import { UomService } from '../../../../inventory/services/uom.service';
import { KitchenTicketsService } from '../../services/kitchen-tickets.service';
import type { KitchenTicket } from '../../interfaces';
import { KdsTicketDetailModalComponent } from './kds-ticket-detail-modal.component';

/**
 * Regla de producto: en el detalle del ticket la nota de la orden vive dentro
 * del bloque «Orden» y la nota de cada producto se ve en su línea.
 */
describe('KdsTicketDetailModalComponent — notas siempre visibles', () => {
  const ticket = (orderNotes: string | null, itemNotes = 'Término medio'): KitchenTicket =>
    ({
      id: 1,
      store_id: 10,
      order_id: 2,
      status: 'pending',
      fired_at: '2026-12-03T13:00:00Z',
      order: { order_number: 'POS-0002', notes: orderNotes },
      items: [
        {
          id: 1,
          kitchen_ticket_id: 1,
          order_item_id: 10,
          product_id: 333,
          quantity: 1,
          status: 'pending',
          notes: itemNotes,
          product: { id: 333, name: 'Lomo' },
        },
      ],
    }) as unknown as KitchenTicket;

  function render(t: KitchenTicket): HTMLElement {
    TestBed.configureTestingModule({
      imports: [KdsTicketDetailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AuthFacade,
          useValue: { userPermissions: signal<string[]>([]), userRoles: signal<string[]>([]) },
        },
        {
          provide: RecipesService,
          useValue: {
            recipeChanged$: new Subject(),
            getById: () => of(null),
            getByProduct: () => of(null),
          },
        },
        { provide: KitchenTicketsService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: UomService, useValue: { getCatalog: () => of([]) } },
      ],
    });
    const fixture = TestBed.createComponent(KdsTicketDetailModalComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('ticket', t);
    fixture.detectChanges();
    // `app-modal` puede proyectar el contenido fuera del host.
    return document.body;
  }

  afterEach(() => {
    document.querySelectorAll('[data-testid="kds-detail-order-note"]').forEach((n) => n.remove());
    document.querySelectorAll('.kds-detail-nota').forEach((n) => n.remove());
  });

  it('pinta la nota de la orden dentro del bloque «Orden» y la nota del producto', () => {
    const root = render(ticket('  Alergia al maní  '));

    const note = root.querySelector('[data-testid="kds-detail-order-note"]');
    expect(note?.textContent).toContain('Nota de la orden');
    expect(note?.textContent).toContain('Alergia al maní');
    // Dentro del bloque «Orden» (la grilla de metadatos), no aparte.
    const block = note?.parentElement;
    expect(block?.classList.contains('grid')).toBeTrue();
    expect(block?.textContent).toContain('Orden');
    expect(block?.textContent).toContain('POS-0002');
    expect(root.querySelector('.kds-detail-nota-text')?.textContent).toContain('Término medio');
  });

  // Hotfix G — notas largas, sin espacios o con saltos dentro de su bloque.
  it('formato (hotfix G): la nota sin espacios no se sale de su bloque y los saltos se conservan', () => {
    const LONG = 'https://example.com/pedido/' + 'x'.repeat(300);
    const MULTI = 'Sin sal\nSalsa aparte\nBien cocido';
    const root = render(ticket(LONG, MULTI));

    const orderBlock = root.querySelector('[data-testid="kds-detail-order-note"]')!;
    const orderText = root.querySelector('[data-testid="kds-detail-order-note-text"]') as HTMLElement;
    expect(orderText.textContent).toBe(LONG);
    expect(orderText.classList).toContain('vx-note-text');
    expect(orderText.getBoundingClientRect().right).toBeLessThanOrEqual(
      orderBlock.getBoundingClientRect().right + 1,
    );

    const itemText = root.querySelector('.kds-detail-nota-text') as HTMLElement;
    const itemBlock = root.querySelector('.kds-detail-nota')!;
    expect(itemText.textContent).toContain(MULTI);
    expect(getComputedStyle(itemText).whiteSpace).toBe('pre-line');
    expect(getComputedStyle(itemText).overflowWrap).toBe('anywhere');
    expect(itemText.getBoundingClientRect().right).toBeLessThanOrEqual(
      itemBlock.getBoundingClientRect().right + 1,
    );
  });
});
