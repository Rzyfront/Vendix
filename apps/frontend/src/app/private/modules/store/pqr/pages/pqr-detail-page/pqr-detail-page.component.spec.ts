import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { PqrDetailPageComponent } from './pqr-detail-page.component';
import { PqrAdminService } from '../../services/pqr-admin.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

describe('PqrDetailPageComponent — QUI-1271', () => {
  it('al editar pide el mismo mínimo que el servidor y distingue la respuesta de Vendix', async () => {
    const detail = {
      id: 5,
      ticket_number: 'PQRS-6-00005',
      title: 'Cobro doble',
      description: 'Doce letras!',
      status: 'NEW',
      pqr_type: 'CLAIM',
      requester_email: 'equipo@tienda.co',
      comments: [
        {
          id: 1,
          author_id: 9,
          author_type: 'platform_admin',
          author_name: 'Soporte',
          content: 'Lo revisamos',
          is_internal: false,
        },
      ],
      status_history: [],
    };
    await TestBed.configureTestingModule({
      imports: [PqrDetailPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: PqrAdminService,
          useValue: { getById: () => of({ success: true, data: detail }) },
        },
        { provide: AuthFacade, useValue: { userId: () => 1 } },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ id: '5' }),
              queryParamMap: convertToParamMap({}),
            },
          },
        },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(PqrDetailPageComponent);
    const component = fixture.componentInstance;
    const host = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await fixture.whenStable();

    expect(host.textContent).toContain('Respuesta de Vendix');
    expect(host.textContent).not.toContain('platform_admin');

    component.openEditModal();
    fixture.detectChanges();
    expect(component.canSubmitEdit()).toBeFalse();
    expect(host.textContent).toContain('Mínimo 20 caracteres');

    component.editDescription.set('12345678901234567890');
    fixture.detectChanges();
    expect(component.canSubmitEdit()).toBeTrue();
    expect(host.textContent).not.toContain('Mínimo 20 caracteres');
  });
});
