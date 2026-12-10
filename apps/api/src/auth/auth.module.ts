import { Global, Module } from '@nestjs/common';
import { AuthController } from './auth.controller.js';
import { GoogleOAuthService } from './google-oauth.service.js';
import { SessionGuard } from './session.guard.js';
import { SessionService } from './session.service.js';
import { SPOTIFY_AUTH_FETCH, SpotifyOAuthService } from './spotify-oauth.service.js';
import { UsersService } from './users.service.js';

@Global()
@Module({
  controllers: [AuthController],
  providers: [
    SessionService,
    SessionGuard,
    GoogleOAuthService,
    UsersService,
    SpotifyOAuthService,
    { provide: SPOTIFY_AUTH_FETCH, useValue: fetch },
  ],
  exports: [SessionService, SessionGuard, UsersService, SpotifyOAuthService],
})
export class AuthModule {}
