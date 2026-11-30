import { Global, Module } from '@nestjs/common';
import { AuthController } from './auth.controller.js';
import { GoogleOAuthService } from './google-oauth.service.js';
import { SessionGuard } from './session.guard.js';
import { SessionService } from './session.service.js';
import { UsersService } from './users.service.js';

@Global()
@Module({
  controllers: [AuthController],
  providers: [SessionService, SessionGuard, GoogleOAuthService, UsersService],
  exports: [SessionService, SessionGuard, UsersService],
})
export class AuthModule {}
