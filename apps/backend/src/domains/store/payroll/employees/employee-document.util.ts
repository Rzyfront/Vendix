/**
 * Number of a document to compare it: the form keeps «1.234.567» as the person
 * wrote it and a file brings «1234567». Only what separates thousands goes: a
 * hyphen may set off a verification digit, and without it it would be the
 * number of somebody else.
 */
export const employeeDocumentNumber = (value: unknown): string =>
  String(value ?? '').toLowerCase().replace(/[\s.,]/g, '');

/** The same for `regexp_replace(lower(x), …, '', 'g')` in Postgres. */
export const EMPLOYEE_DOCUMENT_SEPARATORS = '[[:space:].,]';
