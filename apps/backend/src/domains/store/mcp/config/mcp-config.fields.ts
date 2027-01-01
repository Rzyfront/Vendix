import type { Type } from '@nestjs/common';
import { defaultMetadataStorage } from 'class-transformer/cjs/storage';
import { getMetadataStorage } from 'class-validator';

export const SI_NO = 'sí o no (true/false)';

export interface DatoDescrito {
  tipo?: string;
  opciones?: unknown[];
  obligatorio: boolean;
  /** Qué lleva cada renglón de la lista, o el objeto. */
  lleva?: Record<string, DatoDescrito>;
}

/** Lo que la ruta acepta en ese dato, leído de sus propias validaciones. */
export function describeField(
  dto: Type<unknown>,
  path: string,
  depth = 2,
): DatoDescrito | null {
  const [key, ...rest] = path.split('.');
  const rules = getMetadataStorage()
    .getTargetValidationMetadatas(dto, '', false, false)
    .filter(({ propertyName }) => propertyName === key);
  if (!rules.length) return null;
  const names = rules.map((rule) => String(rule.name ?? rule.type));
  const optional = names.some((name) => /conditional|isOptional/i.test(name));
  if (rest.length) {
    const inner = nestedType(dto, key);
    // Los módulos llegan en un objeto abierto: cuáles hay lo dice la ficha.
    if (!inner && !typeOf(names, false)) return { tipo: SI_NO, obligatorio: false };
    const field = inner && describeField(inner, rest.join('.'), depth);
    return field && { ...field, obligatorio: field.obligatorio && !optional };
  }
  const options = rules
    .filter((rule) => /^is(In|Enum)$/.test(String(rule.name)))
    .map((rule) => optionsOf(rule.constraints?.[0]))[0];
  return {
    tipo: typeOf(names, rules.some((rule) => rule.each)),
    ...(options?.length ? { opciones: options } : {}),
    obligatorio: !optional,
    ...rowsOf(dto, key, depth),
  };
}

/** Una tienda nueva no tiene renglones de ejemplo: se dice qué lleva cada uno. */
function rowsOf(dto: Type<unknown>, key: string, depth: number) {
  const inner = depth > 0 ? nestedType(dto, key) : null;
  if (!inner) return {};
  const fields = fieldNames(inner).map((name) => [
    name,
    describeField(inner, name, depth - 1),
  ]);
  return fields.length ? { lleva: Object.fromEntries(fields) } : {};
}

/** Los que no pueden faltar. */
export function requiredFields(dto: Type<unknown>): string[] {
  const names = new Set(
    getMetadataStorage()
      .getTargetValidationMetadatas(dto, '', false, false)
      .map(({ propertyName }) => propertyName),
  );
  return [...names].filter((name) => describeField(dto, name)?.obligatorio);
}

/** Los obligatorios que no van en el envío, también dentro de un grupo. */
export function missingFields(dto: Type<unknown>, body: unknown, prefix = ''): string[] {
  const sent = (body ?? {}) as Record<string, unknown>;
  return fieldNames(dto).flatMap((name) => {
    const value = sent[name];
    if (value === undefined || value === null) {
      return describeField(dto, name, 0)?.obligatorio ? [prefix + name] : [];
    }
    const inner = nestedType(dto, name);
    return inner && !Array.isArray(value) && typeof value === 'object'
      ? missingFields(inner, value, `${prefix}${name}.`)
      : [];
  });
}

/**
 * Lo que la ruta pone sola cuando no viaja. En una edición heredada
 * (`PartialType`) eso reinicia un dato que nadie pidió cambiar.
 */
export function defaultedFields(dto: Type<unknown>): string[] {
  return Object.entries(new dto() as object)
    .filter(([, value]) => value !== undefined)
    .map(([name]) => name);
}

/** Todos los que recibe, en el primer nivel. */
export function fieldNames(dto: Type<unknown>): string[] {
  return [
    ...new Set(
      getMetadataStorage()
        .getTargetValidationMetadatas(dto, '', false, false)
        .map(({ propertyName }) => propertyName),
    ),
  ];
}

const SIMPLES = new Set<unknown>([Object, Array, String, Number, Boolean, Date]);

function nestedType(dto: Type<unknown>, key: string): Type<unknown> | null {
  const declared = defaultMetadataStorage.findTypeMetadata(dto, key);
  const type: unknown =
    declared?.typeFunction() ??
    Reflect.getMetadata('design:type', dto.prototype, key);
  return typeof type === 'function' && !SIMPLES.has(type)
    ? (type as Type<unknown>)
    : null;
}

function optionsOf(allowed: unknown): unknown[] {
  const resolved = typeof allowed === 'function' ? allowed() : allowed;
  if (Array.isArray(resolved)) return resolved;
  if (typeof resolved !== 'object' || resolved === null) return [];
  return Object.entries(resolved)
    .filter(([name]) => !/^\d+$/.test(name))
    .map(([, value]) => value);
}

function typeOf(names: string[], each: boolean): string | undefined {
  const has = (pattern: RegExp) => names.some((name) => pattern.test(name));
  if (each || has(/^(isArray|array)/)) return 'lista';
  if (has(/^isBoolean$/)) return SI_NO;
  if (has(/^isInt$/)) return 'número entero';
  if (has(/^(isNumber|isDecimal|isPositive|min|max)$/)) return 'número';
  if (has(/^isDate/)) return 'fecha';
  if (has(/^(nestedValidation|isObject)$/)) return 'objeto';
  if (has(/^(isString|isEmail|isUrl|matches|maxLength|minLength|isLength)$/)) {
    return 'texto';
  }
  return undefined;
}
