import { SetMetadata } from '@nestjs/common';

export const INDUSTRY_MODULE_KEY = 'industry_module_key';

/**
 * Declares which panel module key (see `MODULE_INDUSTRIES`) a controller or
 * handler belongs to. Read by `IndustryModuleGuard`. With several keys, one that
 * the store industry allows is enough («Producción» serves both manufacturing
 * and restaurant stores); the first one names the module in the audit trail.
 */
export const IndustryModule = (key: string, ...alternatives: string[]) =>
  SetMetadata(
    INDUSTRY_MODULE_KEY,
    alternatives.length > 0 ? [key, ...alternatives] : key,
  );
