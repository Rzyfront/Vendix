/**
 * Hotfix envío tarifa fija (2026-12-10): el domicilio necesita el punto del
 * comprador solo si algún método de entrega no-recogida cobra por distancia.
 * Un `requires_location` ausente (respuesta vieja) cuenta como «sí»: conserva
 * la conducta previa. Tienda mixta (fijo + distancia) también pide el punto.
 *
 * Regla única para la tienda en línea (opciones de entrega) y el POS (métodos
 * de envío, vía {@link posMethodsRequireLocation}).
 */
export function homeDeliveryRequiresLocation(
  options: ReadonlyArray<{ delivery_type?: string | null; requires_location?: boolean | null }>,
): boolean {
  const home = options.filter((o) => o.delivery_type !== 'pickup');
  if (home.length === 0) return true;
  return home.some((o) => o.requires_location !== false);
}

/**
 * La misma regla sobre los métodos de envío del POS: un método pide punto
 * salvo `distance_pricing_enabled === false` (dato ausente = conducta previa).
 */
export function posMethodsRequireLocation(
  methods: ReadonlyArray<{ type: string; distance_pricing_enabled?: boolean | null }>,
): boolean {
  return homeDeliveryRequiresLocation(
    methods.map((m) => ({
      delivery_type: m.type === 'pickup' ? 'pickup' : 'home_delivery',
      requires_location: m.distance_pricing_enabled !== false,
    })),
  );
}
