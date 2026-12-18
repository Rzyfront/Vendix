import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ToastService } from '../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { User } from '../interfaces/user.interface';
import { UsersService } from '../services/users.service';
import { UserEditModalComponent } from './user-edit-modal.component';

/**
 * QUI-1264 — como soporte de Vendix, quiero desbloquear a un cliente de una
 * tienda en línea aunque su cuenta no figure bloqueada en el panel.
 */
describe('UserEditModalComponent: desbloquear (QUI-1264)', () => {
  let fixture: ComponentFixture<UserEditModalComponent>;
  let users: jasmine.SpyObj<UsersService>;

  beforeEach(() => {
    users = jasmine.createSpyObj('UsersService', [
      'unlockUser',
      'checkUsernameAvailability',
    ]);
    users.unlockUser.and.returnValue(of({ id: 5 } as User));
    TestBed.configureTestingModule({
      imports: [UserEditModalComponent],
      providers: [
        { provide: UsersService, useValue: users },
        { provide: CurrencyFormatService, useValue: {} },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error']),
        },
      ],
    });
    fixture = TestBed.createComponent(UserEditModalComponent);
    fixture.componentRef.setInput('user', {
      id: 5,
      username: 'ana',
      locked_until: null,
    } as unknown as User);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
  });

  it('el botón funciona sin bloqueo del panel', () => {
    const title = Array.from(document.querySelectorAll('p')).find(
      (p) => p.textContent?.trim() === 'Desbloquear',
    )!;
    const row = title.parentElement!.parentElement!;
    const button = row.querySelector('button')!;

    expect(row.textContent).toContain('Sin bloqueo en el panel');
    expect(button.disabled).toBeFalse();
    button.click();
    expect(users.unlockUser).toHaveBeenCalledOnceWith(5);
  });
});
