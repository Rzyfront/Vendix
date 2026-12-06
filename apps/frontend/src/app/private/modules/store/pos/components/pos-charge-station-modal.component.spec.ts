import { stationProviderOptions } from './pos-charge-station-modal.component';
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
