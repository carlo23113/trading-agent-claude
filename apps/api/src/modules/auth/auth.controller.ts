import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import { ApiBody, ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AppConfig } from '@xau/config';
import type { CookieOptions, Response } from 'express';
import { z } from 'zod';
import { ErrorDto, parseInput, type AppRequest } from '../../common/http.js';
import { APP_CONFIG } from '../../common/tokens.js';
import { Public, sessionCookie } from './auth.guards.js';
import { AuthService } from './auth.service.js';

const loginSchema = z.strictObject({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password: z.string().min(1).max(256),
});

export class LoginDto {
  @ApiProperty({ type: String, format: 'email', maxLength: 254 }) email!: string;
  @ApiProperty({ type: String, maxLength: 256 }) password!: string;
}
export class UserDto {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ type: String }) email!: string;
  @ApiProperty({ enum: ['OWNER', 'VIEWER', 'REVIEWER'] }) role!: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  @ApiBody({ type: LoginDto })
  @ApiResponse({ status: 200, type: UserDto })
  @ApiResponse({ status: 401, type: ErrorDto })
  @ApiResponse({ status: 422, type: ErrorDto })
  @ApiResponse({ status: 429, type: ErrorDto })
  async login(
    @Body() body: unknown,
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<UserDto> {
    const { email, password } = parseInput(loginSchema, body);
    const session = await this.auth.login(email, password, req.correlationId);
    res.cookie(sessionCookie(this.config), session.token, {
      ...this.cookieOptions(),
      expires: session.expiresAt,
    });
    return session.user;
  }

  @Post('logout')
  @HttpCode(204)
  @ApiResponse({ status: 204 })
  @ApiResponse({ status: 401, type: ErrorDto })
  async logout(@Req() req: AppRequest, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(req.user!, req.correlationId);
    res.clearCookie(sessionCookie(this.config), this.cookieOptions());
  }

  @Get('me')
  @ApiResponse({ status: 200, type: UserDto })
  @ApiResponse({ status: 401, type: ErrorDto })
  me(@Req() req: AppRequest): UserDto {
    const { id, email, role } = req.user!;
    return { id, email, role };
  }

  private cookieOptions(): CookieOptions {
    return { httpOnly: true, sameSite: 'strict', secure: this.config.secureCookies, path: '/' };
  }
}
