import { Transform } from 'class-transformer';

/**
 * Coerces a boolean query-string parameter (`?flag=true|false`) from its RAW
 * value. Use it instead of `@Type(() => Boolean)` on every `@Query()` DTO field.
 *
 * Why the raw value: the global `ValidationPipe` (`main.ts`) runs with
 * `transformOptions.enableImplicitConversion: true`, so class-transformer
 * coerces the field through its `design:type` BEFORE any `@Transform` runs.
 * For a `boolean` field that is `Boolean('false') === true`: a filter sent as
 * `false` arrives inverted. `@Type(() => Boolean)` does the same coercion, and
 * a `@Transform(({ value }) => ...)` already receives the coerced boolean.
 * Only `obj[key]` still holds the string the client sent (QUI-742).
 *
 * - `'true'` / `true`   → `true`
 * - `'false'` / `false` → `false`
 * - absent, `null`, `''` → `undefined` (no filter; a property initializer keeps
 *   its default when the parameter is absent)
 * - anything else passes through untouched so the companion `@IsBoolean()`
 *   rejects it with a 400 instead of guessing.
 *
 * Testing trap: a bare `plainToInstance(Dto, { flag: 'false' })` has no
 * implicit conversion and passes green with the broken code. Specs must build
 * the `ValidationPipe` with the same `transformOptions` as `main.ts`.
 */
export function QueryBoolean(): PropertyDecorator {
  return Transform(
    ({ obj, key }: { obj: Record<string, unknown>; key: string }) => {
      const raw = obj?.[key];
      if (raw === undefined || raw === null || raw === '') return undefined;
      if (raw === true || raw === 'true') return true;
      if (raw === false || raw === 'false') return false;
      return raw;
    },
    { toClassOnly: true },
  );
}
