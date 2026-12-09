import { registerDecorator, ValidationOptions } from 'class-validator';

/**
 * Caps the size of a JSON value (an object or an array of texts) by the
 * length of its serialization. Per-field `@MaxLength` and `@ArrayMaxSize`
 * bound each piece; this bounds the whole, so a request cannot multiply the
 * per-piece limit by the item count (QUI-1199 r7 H1, H12).
 */
export function MaxSerializedLength(limit: number, validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'maxSerializedLength',
      target: object.constructor,
      propertyName,
      constraints: [limit],
      options: validationOptions,
      validator: {
        validate(value: unknown): boolean {
          if (value === undefined || value === null) return true;
          try {
            return JSON.stringify(value).length <= limit;
          } catch {
            return false;
          }
        },
        defaultMessage(): string {
          return `${propertyName} es demasiado grande: el máximo es ${limit.toLocaleString('es-CO')} caracteres.`;
        },
      },
    });
  };
}
