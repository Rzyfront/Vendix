import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { ResponseModule } from '@common/responses/response.module';
import { EmailModule } from '../../../email/email.module';
import { LoginLockoutService } from '../../auth/services/login-lockout.service';
import { AdminPasswordUnlockService } from '../../auth/services/admin-password-unlock.service';
// import { AuditModule } from '../../superadmin/audit/audit.module';

@Module({
  imports: [PrismaModule, ResponseModule, EmailModule],
  controllers: [UsersController],
  providers: [UsersService, LoginLockoutService, AdminPasswordUnlockService],
})
export class UsersModule {}
