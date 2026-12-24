import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { WompiService, WompiSubMethod } from '../../services/wompi.service';
import { PaymentWompiFieldsComponent } from './payment-wompi-fields.component';

/** QUI-1287 — escribe en el formulario real: el cobrador depende de `slice`. */
describe('PaymentWompiFieldsComponent', () => {
  let fixture: ComponentFixture<PaymentWompiFieldsComponent>;
  let component: PaymentWompiFieldsComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentWompiFieldsComponent],
      providers: [
        {
          provide: WompiService,
          useValue: {
            getPseFinancialInstitutions: () =>
              of([
                { financial_institution_code: '1007', financial_institution_name: 'Bancolombia' },
                { financial_institution_code: '1051', financial_institution_name: 'Davivienda' },
              ]),
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(PaymentWompiFieldsComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  function pick(sub: WompiSubMethod): void {
    component.selectSub(sub);
    fixture.detectChanges();
  }

  function fill(selector: string, value: string): void {
    const field = fixture.nativeElement.querySelector(selector) as
      | HTMLInputElement
      | HTMLSelectElement;
    field.value = value;
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input'));
    fixture.detectChanges();
  }

  it('Nequi: acepta el número al completar 10 dígitos y lo rechaza con 9 u 11', () => {
    pick(WompiSubMethod.NEQUI);
    expect(component.slice()).toBeNull();

    fill('input[type="tel"]', '300123456');
    expect(component.slice()).toBeNull();

    fill('input[type="tel"]', '3001234567');
    expect(component.slice()).toEqual({
      subMethod: WompiSubMethod.NEQUI,
      payload: { type: 'NEQUI', phone_number: '3001234567' },
    });

    fill('input[type="tel"]', '30012345678');
    expect(component.slice()).toBeNull();
  });

  it('PSE: queda listo al poner documento y luego banco, y se bloquea si se borra uno', () => {
    pick(WompiSubMethod.PSE);
    fill('input[formControlName="userLegalId"]', '1020304050');
    expect(component.slice()).toBeNull();

    fill('select[formControlName="financialInstitutionCode"]', '1051');
    expect(component.slice()?.subMethod).toBe(WompiSubMethod.PSE);
    expect(component.slice()?.payload).toEqual({
      type: 'PSE',
      user_type: 0,
      user_legal_id_type: 'CC',
      user_legal_id: '1020304050',
      financial_institution_code: '1051',
      payment_description: 'Pago Vendix',
    });

    fill('input[formControlName="userLegalId"]', '');
    expect(component.slice()).toBeNull();
  });

  it('Bancolombia no pide datos; volver a los medios deja el pago incompleto', () => {
    pick(WompiSubMethod.BANCOLOMBIA_TRANSFER);
    expect(component.slice()?.subMethod).toBe(WompiSubMethod.BANCOLOMBIA_TRANSFER);

    component.backToMethods();
    expect(component.slice()).toBeNull();
  });
});
