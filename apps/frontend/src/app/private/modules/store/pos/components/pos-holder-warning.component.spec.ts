import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { PosHolderWarningComponent } from './pos-holder-warning.component';
import { DianConfigApiService } from '../../../../../shared/services/dian';
import { CustomersService } from '../../customers/services/customers.service';
import { InvoicingService } from '../../invoicing/services/invoicing.service';

/** QUI-1255 — el mismo cliente editado en el checkout re-ejecuta holderCheck. */
describe('PosHolderWarningComponent — revisión del mismo cliente', () => {
  let holderCheck: jasmine.Spy;

  const render = async (isLive: boolean, data: object = { holder_issue: null }) => {
    holderCheck = jasmine.createSpy('holderCheck').and.returnValue(of({ data }));
    TestBed.configureTestingModule({
      imports: [PosHolderWarningComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DianConfigApiService, useValue: { getDianEmissionStatus: () => of({ data: { is_live: isLive } }) } },
        { provide: InvoicingService, useValue: { holderCheck } },
        { provide: CustomersService, useValue: {} },
      ],
    });
    const fixture = TestBed.createComponent(PosHolderWarningComponent);
    fixture.componentRef.setInput('customerId', 5);
    fixture.componentRef.setInput('revision', 1000);
    await fixture.whenStable();
    return fixture;
  };

  it('con emisión viva, cambiar revision con el mismo cliente vuelve a llamar holderCheck', async () => {
    const fixture = await render(true);
    expect(holderCheck).toHaveBeenCalledTimes(1);
    expect(holderCheck).toHaveBeenCalledWith(5);

    fixture.componentRef.setInput('revision', 2000);
    await fixture.whenStable();

    expect(holderCheck).toHaveBeenCalledTimes(2);
    expect(holderCheck.calls.mostRecent().args).toEqual([5]);
  });

  it('sin cambio de revision no hay llamada extra', async () => {
    const fixture = await render(true);
    fixture.componentRef.setInput('revision', 1000);
    await fixture.whenStable();
    expect(holderCheck).toHaveBeenCalledTimes(1);
  });

  it('con is_live false no se llama aunque cambie revision', async () => {
    const fixture = await render(false);
    fixture.componentRef.setInput('revision', 2000);
    await fixture.whenStable();
    expect(holderCheck).not.toHaveBeenCalled();
  });

  it('en celular ocupa su propio espacio: solo flota desde escritorio (QUI-1492)', async () => {
    const fixture = await render(true, {
      holder: { name: 'Ana' },
      holder_issue: { code: 'X', missing_fields: [], message: 'Le falta el documento.' },
      cf_overridable: true,
    });
    const card = (fixture.nativeElement as HTMLElement).querySelector('[role="status"]')!;
    expect(card.textContent).toContain('Le falta el documento.');
    expect(card.classList).not.toContain('fixed');
    expect(card.classList).toContain('lg:fixed');
  });
});
