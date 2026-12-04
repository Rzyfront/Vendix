import { NETWORK_ERROR_MESSAGE } from './api-error-handler';
import { ERROR_MESSAGES } from './error-messages';
import { toApiErrorView } from './api-error-view';

describe('toApiErrorView (FQ2 · RQ2.9)', () => {
  it('un 409 con código da el texto del código y su acción', () => {
    const view = toApiErrorView(
      {
        status: 409,
        error: {
          error_code: 'TAX_CATEGORY_IN_USE_001',
          details: { suggested_action: { label: 'Ver productos', route: '/admin/products' } },
        },
      },
      'No se pudo eliminar',
    );
    expect(view.message).toBe(ERROR_MESSAGES['TAX_CATEGORY_IN_USE_001']);
    expect(view.suggestedAction).toEqual({ label: 'Ver productos', route: '/admin/products' });
    expect(view.requestId).toBeNull();
  });

  it('sin nada presentable usa el texto fijo de la pantalla', () => {
    expect(toApiErrorView({ status: 400, error: { message: 'Bad Request' } }, 'No se pudo').message).toBe(
      'No se pudo',
    );
  });

  it('un 500 trae el número de soporte; un 4xx no', () => {
    const body = { error_code: 'SYS_INTERNAL_001', request_id: 'req-5' };
    expect(toApiErrorView({ status: 500, error: body }, 'x').requestId).toBe('req-5');
    expect(toApiErrorView({ status: 409, error: body }, 'x').requestId).toBeNull();
  });

  it('estado 0 dice que no hay conexión', () => {
    expect(toApiErrorView({ status: 0, error: new ProgressEvent('error') }, 'x').message).toBe(
      NETWORK_ERROR_MESSAGE,
    );
  });

  it('expone la lista missing de FISCAL_PROCESS_NOT_READY', () => {
    const view = toApiErrorView(
      {
        status: 422,
        error: {
          error_code: 'FISCAL_PROCESS_NOT_READY',
          details: { missing: [{ message: 'Falta el NIT.', action_route: '/admin/settings/fiscal' }] },
        },
      },
      'x',
    );
    expect(view.missing.length).toBe(1);
  });
});
