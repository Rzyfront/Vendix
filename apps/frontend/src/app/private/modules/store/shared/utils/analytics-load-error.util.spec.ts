import { HttpErrorResponse } from '@angular/common/http';
import { describeAnalyticsLoadError } from './analytics-load-error.util';

/**
 * QUI-1018: the toast of a failed analytics load says why when the API
 * rejected the query with a presentable Spanish reason, and never shows raw
 * class-validator English.
 */
describe('describeAnalyticsLoadError (QUI-1018)', () => {
  const FALLBACK = 'Error al cargar el resumen';
  const INVERTED_MESSAGE = 'La fecha de inicio no puede ser posterior a la fecha de fin.';

  const validationError = (validationErrors: unknown): HttpErrorResponse =>
    new HttpErrorResponse({
      status: 400,
      error: {
        success: false,
        error_code: 'SYS_VALIDATION_001',
        message: 'Validation failed',
        details: { validationErrors },
      },
    });

  it('shows the Spanish reason of a rejected range', () => {
    expect(describeAnalyticsLoadError(validationError([INVERTED_MESSAGE]), FALLBACK)).toEqual({
      message: INVERTED_MESSAGE,
      rejectedQuery: true,
    });
  });

  it('falls back to the generic text for developer-facing English reasons', () => {
    expect(
      describeAnalyticsLoadError(
        validationError(['date_preset must be one of the following values: today, custom']),
        FALLBACK,
      ),
    ).toEqual({ message: FALLBACK, rejectedQuery: true });
  });

  it('falls back when the validation error carries no reasons', () => {
    expect(describeAnalyticsLoadError(validationError(undefined), FALLBACK)).toEqual({
      message: FALLBACK,
      rejectedQuery: true,
    });
  });

  it('keeps the generic text for any other failure', () => {
    const serverError = new HttpErrorResponse({
      status: 500,
      error: { error_code: 'SYS_INTERNAL_001', message: 'Internal server error' },
    });
    expect(describeAnalyticsLoadError(serverError, FALLBACK)).toEqual({
      message: FALLBACK,
      rejectedQuery: false,
    });
  });
});
