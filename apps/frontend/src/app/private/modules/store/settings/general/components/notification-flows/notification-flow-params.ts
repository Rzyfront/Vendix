import type { NotificationFlowParam } from './notification-flows.interface';

/**
 * Error shown under a notice parameter, or null when the value can be saved.
 * Same rule the API applies: whole numbers unless the parameter is `decimal`,
 * always within its range.
 */
export function notificationFlowParamError(
  param: Pick<NotificationFlowParam, 'type' | 'min' | 'max'>,
  value: number,
): string | null {
  const decimal = param.type === 'decimal';
  const valid =
    (decimal ? Number.isFinite(value) : Number.isInteger(value)) &&
    value >= param.min &&
    value <= param.max;
  return valid
    ? null
    : `Debe ser un número${decimal ? '' : ' entero'} entre ${param.min} y ${param.max}.`;
}
