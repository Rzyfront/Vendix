import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { PqrListPageComponent } from './pqr-list-page.component';
import { PqrAdminService } from '../../services/pqr-admin.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components';

describe('PqrListPageComponent — QUI-1271', () => {
  let fixture: ComponentFixture<PqrListPageComponent>;
  let component: PqrListPageComponent;
  let adminService: jasmine.SpyObj<PqrAdminService>;
  let router: jasmine.SpyObj<Router>;

  beforeEach(async () => {
    adminService = jasmine.createSpyObj<PqrAdminService>('PqrAdminService', [
      'list',
      'getStats',
      'create',
    ]);
    adminService.list.and.returnValue(
      of({
        success: true,
        data: [],
        meta: { total: 0, page: 1, limit: 20, pages: 1 },
      }),
    );
    adminService.getStats.and.returnValue(
      of({
        success: true,
        data: {
          total: 0,
          recent_24h: 0,
          by_status: {},
          by_type: {},
          by_priority: {},
        },
      }),
    );
    adminService.create.and.returnValue(
      of({
        success: true,
        data: {
          id: 42,
          ticket_number: 'PQRS-2-00001',
          message: 'Recibido',
        },
      }),
    );

    router = jasmine.createSpyObj<Router>('Router', ['navigate']);

    const authFacadeMock = {
      userEmail$: of('equipo@tienda.co'),
      userName$: of('Ana Pérez'),
    };

    await TestBed.configureTestingModule({
      imports: [PqrListPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PqrAdminService, useValue: adminService },
        { provide: AuthFacade, useValue: authFacadeMock },
        { provide: Router, useValue: router },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', [
            'info',
            'success',
            'error',
          ]),
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PqrListPageComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
  });

  it('requires at least 20 characters in description and shows remaining count before submitting', () => {
    component.openNewPqrModal();
    component.newPqrTitle.set('Problema con facturación');
    component.newPqrDescription.set('Doce letras!'); // 12 chars (between 10 and 19)
    fixture.detectChanges();

    expect(component.descriptionMinLength).toBe(20);
    expect(component.descriptionTrimLength()).toBe(12);
    expect(component.descriptionRemainingChars()).toBe(8);
    expect(component.canSubmitNewPqr()).toBeFalse();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.textContent).toContain('Mínimo 20 caracteres (faltan');
    expect(host.textContent).toContain('8)');
    const submitBtn = host.querySelector(
      'button[type="submit"]',
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBeTrue();

    // At 20 trimmed characters, form becomes submittable
    component.newPqrDescription.set('12345678901234567890');
    fixture.detectChanges();

    expect(component.descriptionRemainingChars()).toBe(0);
    expect(component.canSubmitNewPqr()).toBeTrue();
    expect(host.textContent).toContain('Mínimo 20 caracteres cumplido');
    expect(submitBtn.disabled).toBeFalse();
  });

  it('submits store PQR through PqrAdminService.create() (POST /store/support/pqr) without client tenant ids', () => {
    component.openNewPqrModal();
    component.newPqrType.set('CLAIM');
    component.newPqrTitle.set('Error al generar reporte');
    component.newPqrDescription.set(
      'Al exportar el reporte mensual la descarga responde con error.',
    );

    component.submitNewPqr();

    expect(adminService.create).toHaveBeenCalledTimes(1);
    const sentDto = adminService.create.calls.mostRecent().args[0];
    expect(sentDto.pqr_type).toBe('CLAIM');
    expect(sentDto.subject).toBe('Error al generar reporte');
    expect(sentDto.store_id).toBeUndefined();
    expect(sentDto.organization_id).toBeUndefined();
    expect(router.navigate).toHaveBeenCalledWith(['/admin/pqrs', 42]);
  });
});
