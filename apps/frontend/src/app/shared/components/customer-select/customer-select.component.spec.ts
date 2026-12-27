import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { CustomersService } from '../../../private/modules/store/customers/services/customers.service';
import { ToastService } from '../toast/toast.service';
import { CustomerSelectComponent, toCustomerSelectOption } from './customer-select.component';

describe('CustomerSelectComponent — cliente elegido (QUI-1445)', () => {
  async function render(customer: Parameters<typeof toCustomerSelectOption>[0]): Promise<HTMLElement> {
    await TestBed.configureTestingModule({
      imports: [CustomerSelectComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CustomersService, useValue: {} },
        { provide: ToastService, useValue: {} },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(CustomerSelectComponent);
    fixture.componentRef.setInput('allowCreate', false);
    fixture.componentRef.setInput('showProfileLink', true);
    fixture.componentRef.setInput('selected', toCustomerSelectOption(customer));
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  it('muestra nombre, inicial, teléfono y el enlace a la ficha', async () => {
    const el = await render({ id: 5421, first_name: 'Ana', last_name: 'Díaz', phone: '3000000000' });
    expect(el.textContent).toContain('Ana Díaz');
    expect(el.textContent).toContain('3000000000');
    expect(el.querySelector('.rounded-full')?.textContent?.trim()).toBe('A');
    const link = el.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/admin/customers/5421');
    expect(link?.textContent).toContain('Ver ficha');
  });

  it('sin nombre ni contacto dice «Cliente sin nombre», ofrece completarlo y no muestra el número', async () => {
    const el = await render({ id: 5421, first_name: '', last_name: '' });
    expect(el.textContent).toContain('Cliente sin nombre');
    expect(el.textContent).toContain('Completar datos');
    expect(el.textContent).not.toContain('5421');
    expect(el.textContent).not.toContain('?');
  });
});
