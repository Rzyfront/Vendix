import {
  isDateString,
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';

const CALENDAR_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;

/**
 * Cross-field validator for date ranges: the decorated start date must not be
 * after the calendar day held in `endField` (QUI-1018). Same day on both ends
 * is a valid one-day range.
 *
 * Compares the `YYYY-MM-DD` prefix of both values, the same way
 * `resolveLocalDateRange` reads them, so an ISO datetime is judged by its
 * calendar day. Offsets are not reconciled: `…T01:00+05:00` and
 * `…T23:00-05:00` are judged by the day as written, not by the instant.
 * It only runs when both values are present; a missing or malformed value
 * (anything `@IsDateString` rejects, such as `2026-13-45`) is left to the
 * field's own validators, so it yields only the format message.
 */
export function IsNotAfterDate(
  endField: string,
  validationOptions?: ValidationOptions,
): PropertyDecorator {
  return (object: object, propertyName: string | symbol) => {
    registerDecorator({
      name: 'isNotAfterDate',
      target: object.constructor,
      propertyName: propertyName as string,
      constraints: [endField],
      options: validationOptions,
      validator: {
        validate(value: unknown, args: ValidationArguments): boolean {
          const [field] = args.constraints as [string];
          const end = (args.object as Record<string, unknown>)[field];
          if (typeof value !== 'string' || typeof end !== 'string') return true;
          if (!isDateString(value) || !isDateString(end)) return true;
          if (!CALENDAR_DATE_PREFIX.test(value) || !CALENDAR_DATE_PREFIX.test(end)) {
            return true;
          }
          return value.slice(0, 10) <= end.slice(0, 10);
        },
        defaultMessage(): string {
          return 'La fecha de inicio no puede ser posterior a la fecha de fin.';
        },
      },
    });
  };
}
