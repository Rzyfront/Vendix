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

/** QUI-898 — el detalle del ticket muestra la nota de la mesa en el bloque «Mesa». */
describe('KdsTicketDetailModalComponent — nota informal de la mesa', () => {
  const ticket = (tableId: number | null, tableNote: string | null): KitchenTicket =>
    ({
      id: 1,
      store_id: 10,
      order_id: 2,
      table_id: tableId,
      status: 'pending',
      fired_at: '2026-12-04T13:00:00Z',
      order: { order_number: 'POS-0002', notes: null, table_note: tableNote },
      items: [],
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
          useValue: { recipeChanged$: new Subject(), getById: () => of(null), getByProduct: () => of(null) },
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
    TestBed.resetTestingModule();
    document.querySelectorAll('[data-testid="table-note-pill"]').forEach((n) => n.remove());
  });

  it('con mesa: la píldora vive en el bloque «Mesa»', () => {
    const root = render(ticket(7, 'Sin afán, sobremesa larga'));
    const pill = root.querySelector('[data-testid="table-note-pill"]');
    expect(pill?.getAttribute('aria-label')).toBe('Nota de la mesa: Sin afán, sobremesa larga');
    expect(pill?.closest('div')?.parentElement?.textContent).toContain('Mesa');
  });

  it('sin nota: no hay píldora', () => {
    const root = render(ticket(7, null));
    expect(root.querySelector('[data-testid="table-note-pill"]')).toBeNull();
  });
});
