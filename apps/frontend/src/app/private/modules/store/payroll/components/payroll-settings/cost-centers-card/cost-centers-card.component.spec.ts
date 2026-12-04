import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { CostCentersCardComponent } from './cost-centers-card.component';
import { PayrollService } from '../../../services/payroll.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { CostCenter } from '../../../interfaces/payroll.interface';

/**
 * FV6 fix1 (P-FV6.1 = A): la tienda administra sus centros de costo en
 * Nómina > Configuración. Se ven por nombre y código (nunca el id), se crean
 * y editan, y no se puede desactivar uno con empleados activos.
 */
const CENTERS: CostCenter[] = [
  {
    id: 11,
    code: 'ADM',
    name: 'Administrativo',
    kind: 'administrative',
    kind_label: 'Administrativo',
    puc_group: '51 · Gastos de administración',
    is_active: true,
    active_employees: 2,
  },
  {
    id: 14,
    code: 'BOD',
    name: 'Bodega',
    kind: 'operational',
    kind_label: 'Operativo',
    puc_group: '72 · Costo de producción',
    is_active: true,
    active_employees: 0,
  },
];

describe('FV6 fix1 · tarjeta de centros de costo', () => {
  let payroll: jasmine.SpyObj<PayrollService>;
  let toast: jasmine.SpyObj<ToastService>;

  beforeEach(() => {
    payroll = jasmine.createSpyObj<PayrollService>('PayrollService', [
      'getCostCenters',
      'createCostCenter',
      'updateCostCenter',
    ]);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    payroll.getCostCenters.and.returnValue(of({ success: true, data: CENTERS } as any));
    payroll.createCostCenter.and.returnValue(of({ success: true, data: CENTERS[1] } as any));
    payroll.updateCostCenter.and.returnValue(of({ success: true, data: CENTERS[1] } as any));
    TestBed.configureTestingModule({
      imports: [CostCentersCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PayrollService, useValue: payroll },
        { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => String(v), loadCurrency: () => undefined } },
      ],
    });
  });

  it('lista los centros (también inactivos) por código y nombre, sin ids', async () => {
    const fixture = TestBed.createComponent(CostCentersCardComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(payroll.getCostCenters).toHaveBeenCalledWith(true);
    const el = fixture.nativeElement as HTMLElement;
    const rows = el.querySelectorAll('[data-testid="cost-center-row"]');
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('ADM');
    expect(rows[0].textContent).toContain('Administrativo');
    expect(rows[0].textContent).toContain('2 empleados activos');
    expect(el.textContent).not.toMatch(/\b(11|14)\b/);
    expect(el.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it('crea un centro con código en mayúsculas, nombre y grupo', () => {
    const fixture = TestBed.createComponent(CostCentersCardComponent);
    fixture.detectChanges();
    const card = fixture.componentInstance;
    card.openCreate();
    expect(card.canSave()).toBeFalse();
    card.form.setValue({ code: 'bod2', name: ' Bodega norte ', kind: 'operational' });
    expect(card.canSave()).toBeTrue();
    card.save();
    expect(payroll.createCostCenter).toHaveBeenCalledWith({
      code: 'BOD2',
      name: 'Bodega norte',
      kind: 'operational',
    });
    expect(toast.success).toHaveBeenCalledWith('Centro de costo creado');
    expect(card.modalOpen()).toBeFalse();
    expect(payroll.getCostCenters).toHaveBeenCalledTimes(2);
  });

  it('edita el centro elegido por su id interno sin mostrarlo', () => {
    const fixture = TestBed.createComponent(CostCentersCardComponent);
    fixture.detectChanges();
    const card = fixture.componentInstance;
    card.openEdit(CENTERS[1]);
    card.form.controls.name.setValue('Bodega central');
    card.save();
    expect(payroll.updateCostCenter).toHaveBeenCalledWith(14, {
      code: 'BOD',
      name: 'Bodega central',
      kind: 'operational',
    });
    expect(toast.success).toHaveBeenCalledWith('Centro de costo actualizado');
  });

  it('no desactiva un centro con empleados activos; sí uno sin ellos', () => {
    const fixture = TestBed.createComponent(CostCentersCardComponent);
    fixture.detectChanges();
    const card = fixture.componentInstance;
    card.toggleActive(CENTERS[0]);
    expect(payroll.updateCostCenter).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
    card.toggleActive(CENTERS[1]);
    expect(payroll.updateCostCenter).toHaveBeenCalledWith(14, { is_active: false });
  });
});
