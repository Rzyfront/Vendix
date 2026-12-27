import { PaymentsModule } from './payments.module';

jest.mock('../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

/** Los medios que se cobran en el mostrador; sin procesador el cobro falla. */
describe('PaymentsModule · procesadores de mostrador', () => {
  it.each(['cash', 'card', 'bank_transfer', 'voucher'])(
    '%s se puede cobrar',
    (type) => {
      const registerProcessor = jest.fn();
      PaymentsModule.prototype.onModuleInit.call({
        paymentGateway: { registerProcessor },
        toolRegistry: { registerMany: jest.fn() },
        voucherProcessor: {},
      });
      expect(registerProcessor.mock.calls.map(([name]) => name)).toContain(type);
    },
  );
});
