import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

/** `{ "items.0.quantity": ["quantity must be ..."] }` */
export type FieldErrors = Record<string, string[]>;

function collect(errors: ValidationError[], prefix: string, out: FieldErrors) {
  for (const e of errors) {
    const path = prefix ? `${prefix}.${e.property}` : e.property;
    if (e.constraints && Object.keys(e.constraints).length) {
      out[path] = [...(out[path] ?? []), ...Object.values(e.constraints)];
    }
    if (e.children?.length) collect(e.children, path, out);
  }
}

export function validationError(fields: FieldErrors): VendixHttpException {
  return new VendixHttpException(ErrorCodes.API_V1_VALIDATION, undefined, {
    fields,
  });
}

/**
 * Validates a `/v1` body with the same options as the global pipe (whitelist,
 * forbid unknown fields, implicit conversion) but answers 422
 * `API_V1_VALIDATION` with the errors by field, instead of the internal 400
 * with a list of strings. Controllers receive the raw body (`Object`
 * metatype), so the global pipe does not validate it first.
 */
export async function validateV1Body<T extends object>(
  cls: new () => T,
  body: unknown,
): Promise<T> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw validationError({ body: ['El cuerpo debe ser un objeto JSON.'] });
  }
  const instance = plainToInstance(cls, body, {
    enableImplicitConversion: true,
  });
  const errors = await validate(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (errors.length) {
    const fields: FieldErrors = {};
    collect(errors, '', fields);
    throw validationError(fields);
  }
  return instance;
}
