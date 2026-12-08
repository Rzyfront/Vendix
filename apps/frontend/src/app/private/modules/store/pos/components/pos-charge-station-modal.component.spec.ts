import { of } from 'rxjs';
import { signal } from '@angular/core';
import { PosChargeStationModalComponent, stationProviderOptions } from './pos-charge-station-modal.component';
import type {
  ProviderAvailability,
  ServiceStation,
} from '../../reservations/components/service-stations/service-stations.service';

describe('stationProviderOptions (POS open station, responsible picker)', () => {
  const station = {
    id: 12,
    name: 'Cava Nova 11',
    providers: [
      { provider_id: 11, provider: { is_active: true, display_name: 'Andrés Meza' } },
      { provider_id: 12, provider: { is_active: true, display_name: 'Laura Gil' } },
      { provider_id: 13, provider: { is_active: false, display_name: 'Inactivo' } },
    ],
  } as unknown as ServiceStation;

  it('disables whoever is out of schedule now and shows the reason', () => {
    const availability: ProviderAvailability[] = [
      { provider_id: 11, display_name: 'Andrés Meza', status: 'off_schedule', detail: 'Fuera de su horario en este momento' },
      { provider_id: 12, display_name: 'Laura Gil', status: 'available', detail: null },
    ];

    expect(stationProviderOptions(station, availability)).toEqual([
      {
        value: 11,
        label: 'Andrés Meza (Fuera de su horario en este momento)',
        disabled: true,
        description: 'Fuera de su horario en este momento',
      },
      { value: 12, label: 'Laura Gil' },
    ]);
  });

  it('keeps the active staff list as is when the availability is unknown (query failed)', () => {
    expect(stationProviderOptions(station, null)).toEqual([
      { value: 11, label: 'Andrés Meza' },
      { value: 12, label: 'Laura Gil' },
    ]);
  });
});

// QUI-1195 — the open payload carries the deposit collected with the reusable payment modal.
describe('PosChargeStationModalComponent — anticipo al abrir una estación (QUI-1195)', () => {
  const station = { id: 12, name: 'Cava Nova 11', deposit_policy: 'required', deposit_amount: 20000 };
  const deposit = {
    amount: 25000,
    method: 'bank_transfer',
    store_payment_method_id: 3,
    bank_account_id: 8,
    request_id: 'req-open-1',
  };

  const makeModal = (customer: { id: number; name: string } | null = { id: 5, name: 'Ana' }) => {
    const openSession = jasmine.createSpy('openSession').and.returnValue(of({ id: 901 }));
    const modal = Object.assign(Object.create(PosChargeStationModalComponent.prototype), {
      selectedStation: () => station,
      canOpen: () => true,
      customer: signal(customer),
      deposit: signal<unknown>(null),
      depositMinimum: signal<number | null>(20000),
      depositQuoteFailed: signal(false),
      depositModalOpen: signal(true),
      planId: () => null,
      variantId: () => null,
      showProviderPicker: () => false,
      providerId: () => null,
      intakeForm: () => ({ entries: () => [] }),
      submitting: signal(false),
      integration: { openSession },
      toastService: { success: jasmine.createSpy('success'), error: jasmine.createSpy('error'), warning: jasmine.createSpy('warning') },
      opened: { emit: jasmine.createSpy('opened') },
      isOpenChange: { emit: jasmine.createSpy('isOpenChange') },
      destroyRef: { onDestroy: () => {} },
    });
    return { modal, openSession };
  };

  it('sends the confirmed deposit, with its bank account, in the open payload', () => {
    const { modal, openSession } = makeModal();
    modal.onDepositConfirmed(deposit);
    expect(modal.depositModalOpen()).toBeFalse();
    modal.onOpen();
    const payload = openSession.calls.mostRecent().args[0];
    expect(payload.deposit).toEqual(deposit);
    expect(payload.deposit.bank_account_id).toBe(8);
    expect(payload.customer_id).toBe(5);
  });

  it('opens without deposit when none was registered', () => {
    const { modal, openSession } = makeModal();
    modal.onOpen();
    expect('deposit' in openSession.calls.mostRecent().args[0]).toBeFalse();
  });

  it('asks to identify the customer before collecting the deposit', () => {
    const { modal } = makeModal(null);
    modal.depositModalOpen.set(false);
    modal.openDepositModal();
    expect(modal.depositModalOpen()).toBeFalse();
    expect(modal.toastService.warning).toHaveBeenCalledWith('Identifica al cliente para recibir el anticipo.');
  });

  it('without a loaded quote the deposit modal does not open and the retry message shows', () => {
    const { modal } = makeModal();
    modal.depositModalOpen.set(false);
    modal.depositMinimum.set(null);
    modal.depositQuoteFailed.set(true);
    modal.openDepositModal();
    expect(modal.depositModalOpen()).toBeFalse();
    expect(modal.toastService.warning).toHaveBeenCalledWith('No se pudo consultar el anticipo de la estación. Intenta de nuevo.');
  });

  it('retryDepositQuote asks for the quote again', () => {
    const { modal } = makeModal();
    modal.quoteNonce = signal(0);
    modal.retryDepositQuote();
    expect(modal.quoteNonce()).toBe(1);
  });
});
