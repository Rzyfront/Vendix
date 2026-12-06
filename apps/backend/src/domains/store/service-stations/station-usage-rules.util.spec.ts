import { resolveStationUsageRules, stationNeedsProvider } from './station-usage-rules.util';

describe('station usage rules (QUI-1167)', () => {
  it('no regresión: una estación sin marcas exige servicio y, con personal, proveedor', () => {
    const rules = resolveStationUsageRules({}, { hasActiveProviders: true });
    expect(rules).toEqual({ service_required: true, provider_required: true, has_active_providers: true });
    expect(stationNeedsProvider(rules, null)).toBe(true);
    expect(stationNeedsProvider(rules, { booking_mode: 'free_booking' })).toBe(true);
  });

  it('una estación sin personal nunca pide proveedor (regla previa)', () => {
    const rules = resolveStationUsageRules({}, { hasActiveProviders: false });
    expect(rules.provider_required).toBe(false);
    expect(stationNeedsProvider(rules, { booking_mode: 'provider_required' })).toBe(false);
  });

  it('service_optional deja usar la estación sin servicio', () => {
    expect(resolveStationUsageRules({ service_optional: true }, { hasActiveProviders: false }).service_required).toBe(false);
  });

  it('una estación sin servicios vinculados no exige servicio; con servicios y sin marca sí (no regresión)', () => {
    expect(resolveStationUsageRules({}, { hasActiveProviders: false, hasServices: false }).service_required).toBe(false);
    expect(resolveStationUsageRules({}, { hasActiveProviders: false, hasServices: true }).service_required).toBe(true);
  });

  it('provider_optional deja usarla sin proveedor, salvo que el servicio elegido lo exija', () => {
    const rules = resolveStationUsageRules({ provider_optional: true }, { hasActiveProviders: true });
    expect(rules.provider_required).toBe(false);
    expect(stationNeedsProvider(rules, null)).toBe(false);
    expect(stationNeedsProvider(rules, { booking_mode: 'free_booking' })).toBe(false);
    expect(stationNeedsProvider(rules, { booking_mode: 'provider_required' })).toBe(true);
  });
});
