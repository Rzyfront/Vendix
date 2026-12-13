import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of } from 'rxjs';

import { StoreConfigurationModalComponent } from './store-configuration-modal.component';
import { OrganizationStoreSettingsService } from '../../services/organization-store-settings.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../shared/components/index';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';

describe('StoreConfigurationModalComponent · goToStoreNotifications', () => {
  let dialog: { confirm: jasmine.Spy };

  beforeEach(() => {
    dialog = { confirm: jasmine.createSpy('confirm').and.returnValue(Promise.resolve(true)) };
    TestBed.configureTestingModule({
      imports: [StoreConfigurationModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: OrganizationStoreSettingsService,
          useValue: {
            getStoreSettings: () => of({ data: {} }),
            updateStoreSettings: () => of({ data: {} }),
            resetStoreSettings: () => of({ data: {} }),
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: { currencyCode: signal('COP') },
        },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']),
        },
        { provide: DialogService, useValue: dialog },
      ],
    });
  });

  it('keeps hasUnsavedChanges and active tab until the parent invokes onConfirmed', async () => {
    const fixture = TestBed.createComponent(StoreConfigurationModalComponent);
    const cmp = fixture.componentInstance;
    cmp.activeTabId.set('notifications');
    cmp.hasUnsavedChanges.set(true);

    let confirmCallback: (() => void) | undefined;
    cmp.openStoreNotifications.subscribe((cb) => (confirmCallback = cb));

    await cmp.goToStoreNotifications();

    // Parent has not confirmed the environment switch yet (e.g., user cancelled it):
    // unsaved state and tab stay intact so Save stays enabled and closing still warns.
    expect(confirmCallback).toBeDefined();
    expect(cmp.hasUnsavedChanges()).toBe(true);
    expect(cmp.activeTabId()).toBe('notifications');

    // Once the parent confirms the environment switch, state resets cleanly.
    confirmCallback!();
    expect(cmp.hasUnsavedChanges()).toBe(false);
    expect(cmp.activeTabId()).toBe('general');
    expect(cmp.lastSaved()).toBeNull();
  });
});
