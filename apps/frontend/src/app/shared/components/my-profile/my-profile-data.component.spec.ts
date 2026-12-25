import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';

import { AuthService } from '../../../core/services/auth.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { CountryService } from '../../../services/country.service';
import { ImageUploadService } from '../../services/image-upload.service';
import { ToastService } from '../toast/toast.service';
import { MyProfileDataComponent } from './my-profile-data.component';

describe('QUI-1394 · «Mis datos» de Mi perfil', () => {
  it('la dirección sigue aunque el usuario de la sesión, que no la trae, llegue después', () => {
    const user$ = new Subject<object>();
    TestBed.configureTestingModule({
      imports: [MyProfileDataComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthService, useValue: { getToken: () => null, getProfile: () => of({}) } },
        { provide: AuthFacade, useValue: { user$ } },
        { provide: CountryService, useValue: { getCountries: () => [] } },
        { provide: ToastService, useValue: {} },
        { provide: ImageUploadService, useValue: {} },
      ],
    }).overrideComponent(MyProfileDataComponent, { set: { imports: [], template: '' } });
    const page = TestBed.createComponent(MyProfileDataComponent).componentInstance;

    page.updateLocalUserInfo({ first_name: 'Ana', addresses: [{ address_line1: 'Calle 1', is_primary: true }] });
    user$.next({ first_name: 'Ana María' });
    expect(page.userInfo().first_name).toBe('Ana María');
    expect(page.addressInfo()?.address_line_1).toBe('Calle 1');

    page.updateLocalUserInfo({ first_name: 'Ana', addresses: [] });
    expect(page.addressInfo()).toBeNull();
  });
});
