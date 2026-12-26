import type { BackfillOptions } from '../../common/public-images/public-image-backfill';

const positive = (name: string, value: string): number => {
  if (!/^\d+$/.test(value) || Number(value) <= 0) {
    throw new Error(`--${name} debe ser un número mayor que cero.`);
  }
  return Number(value);
};

/** Hay que decir para qué tiendas es: nunca se convierte todo por omisión. */
export function parsePublicImagesArgs(argv: string[]): BackfillOptions {
  const options: BackfillOptions = { store_ids: null, run: false, pause_ms: 50 };
  let scope = false;
  for (const arg of argv) {
    const [, name, value = ''] = /^--([a-z-]+)(?:=(.*))?$/.exec(arg) ?? [];
    if (name === 'run' && !value) options.run = true;
    else if (name === 'all' && !value && !scope) scope = true;
    else if (name === 'stores' && !scope) {
      options.store_ids = value.split(',').map((id) => positive('stores', id.trim()));
      scope = true;
    } else if (name === 'limit') options.limit = positive(name, value);
    else if (name === 'sample') options.sample = positive(name, value);
    else if (name === 'pause-ms') options.pause_ms = value === '0' ? 0 : positive(name, value);
    else throw new Error(`Opción no válida: ${arg}`);
  }
  if (!scope) throw new Error('Indica --stores=94,34 o --all.');
  if (options.run && options.sample) throw new Error('--sample solo sirve en la simulación.');
  return options;
}
