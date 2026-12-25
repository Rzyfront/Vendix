import { Module, MiddlewareConsumer, RequestMethod } from '@nestjs/common';
import { IntendedPlanService } from './services/intended-plan.service';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModuleOptions } from '@nestjs/jwt';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { EnvironmentSwitchService } from './environment-switch.service';
import { StreamTicketService } from './stream-ticket.service';
import { ConcurrentSessionsService } from './services/concurrent-sessions.service';
import { LoginLockoutService } from './services/login-lockout.service';
import { GeoIpService } from '@common/geoip/geoip.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { PrismaModule } from '../../prisma/prisma.module';
import { EmailModule } from '../../email/email.module';
import { OrganizationsModule } from '../organization/organizations/organizations.module';
// import { AuditModule } from '../superadmin/audit/audit.module';
import { OnboardingModule } from '../organization/onboarding/onboarding.module';
import { ResponseModule } from '@common/responses/response.module';
import { LegalAcceptancesModule } from './legal-acceptances/legal-acceptances.module';
import { CustomersModule } from '../store/customers/customers.module';
import { TemplateFlowsModule } from '../store/template-flows/template-flows.module';
import {
  RateLimitMiddleware,
  LoginRateLimitMiddleware,
  RefreshRateLimitMiddleware,
  SessionValidationMiddleware,
} from '@common/middleware';
import { TOKEN_DEFAULTS } from './constants/token.constants';

@Module({
  imports: [
    ConfigModule,
    PrismaModule,
    EmailModule,
    OrganizationsModule,
    CustomersModule,
    // QUI-1196: the customer welcome goes through the customer flow sender.
    TemplateFlowsModule,
    // AuditModule, // Removed to use global CommonAuditModule
    OnboardingModule,
    LegalAcceptancesModule,
    ResponseModule,
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: async (configService: ConfigService) => {
        const secret = configService.get<string>('JWT_SECRET');
        const isProduction =
          configService.get<string>('NODE_ENV') === 'production';

        // In production, require a proper secret
        if (
          isProduction &&
          (!secret || secret === 'your-super-secret-jwt-key')
        ) {
          throw new Error(
            'JWT_SECRET must be configured with a secure value in production',
          );
        }

        return {
          secret: secret || 'your-super-secret-jwt-key',
          signOptions: {
            expiresIn: (configService.get<string>('JWT_EXPIRES_IN') ||
              TOKEN_DEFAULTS.ACCESS_TOKEN_EXPIRY) as any,
          },
        };
      },
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    EnvironmentSwitchService,
    StreamTicketService,
    ConcurrentSessionsService,
    LoginLockoutService,
    GeoIpService,
    IntendedPlanService,
    JwtStrategy,
  ],
  exports: [AuthService, StreamTicketService, JwtStrategy, PassportModule],
})
export class AuthModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(SessionValidationMiddleware)
      .forRoutes({ path: 'auth/refresh', method: RequestMethod.POST });

    consumer
      .apply(LoginRateLimitMiddleware)
      .forRoutes({ path: 'auth/login', method: RequestMethod.POST });

    consumer
      .apply(RefreshRateLimitMiddleware)
      .forRoutes({ path: 'auth/refresh', method: RequestMethod.POST });

    consumer
      .apply(RateLimitMiddleware)
      .forRoutes(
        { path: 'auth/register-owner', method: RequestMethod.POST },
        { path: 'auth/register-customer', method: RequestMethod.POST },
        { path: 'auth/register-staff', method: RequestMethod.POST },
        { path: 'auth/forgot-password', method: RequestMethod.POST },
        { path: 'auth/reset-password', method: RequestMethod.POST },
        { path: 'auth/forgot-customer-password', method: RequestMethod.POST },
        { path: 'auth/reset-customer-password', method: RequestMethod.POST },
      );
  }
}
