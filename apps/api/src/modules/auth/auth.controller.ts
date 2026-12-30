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
import { MfaService } from './mfa.service.js';

/** The password, and the authenticator code if two-step sign-in is on. */
export const proof = {
  password: z.string().min(1).max(256),
  code: z.string().trim().max(40).optional(),
};
const proofSchema = z.strictObject(proof);
const enableSchema = z.strictObject({ code: z.string().trim().min(1).max(40) });
const loginSchema = z.strictObject({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  ...proof,
});
const Sensitive = () => Throttle({ default: { limit: 10, ttl: 60_000 } });

export class ProofDto {
  @ApiProperty({ type: String, maxLength: 256 }) password!: string;
  @ApiProperty({ type: String, required: false, description: 'If two-step sign-in is on' })
  code?: string;
}
export class LoginDto extends ProofDto {
  @ApiProperty({ type: String, format: 'email', maxLength: 254 }) email!: string;
}
export class MfaDto {
  @ApiProperty({ type: Boolean }) enabled!: boolean;
  @ApiProperty({ type: 'integer' }) recoveryCodesLeft!: number;
}
export class MfaSetupDto {
  @ApiProperty({ type: String, description: 'To type in by hand' }) secret!: string;
  @ApiProperty({ type: String, description: 'To show as a QR code' }) uri!: string;
}
export class MfaCodeDto {
  @ApiProperty({ type: String }) code!: string;
}
export class RecoveryCodesDto {
  @ApiProperty({ type: [String], description: 'Shown once; each works once' })
  recoveryCodes!: string[];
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
    @Inject(MfaService) private readonly mfa: MfaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Public()
  @Sensitive()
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
    const { email, ...given } = parseInput(loginSchema, body);
    const session = await this.auth.login(email, given, req.correlationId);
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

  @Get('mfa')
  @ApiResponse({ status: 200, type: MfaDto })
  @ApiResponse({ status: 401, type: ErrorDto })
  mfaStatus(@Req() req: AppRequest): Promise<MfaDto> {
    return this.mfa.status(req.user!.id);
  }

  @Post('mfa/setup')
  @HttpCode(200)
  @Sensitive()
  @ApiBody({ type: ProofDto })
  @ApiResponse({ status: 200, type: MfaSetupDto })
  @ApiResponse({ status: 403, type: ErrorDto })
  @ApiResponse({ status: 409, type: ErrorDto })
  async mfaSetup(@Body() body: unknown, @Req() req: AppRequest): Promise<MfaSetupDto> {
    await this.auth.confirm(req.user!, parseInput(proofSchema, body), req.correlationId);
    return this.mfa.setup(req.user!);
  }

  @Post('mfa/enable')
  @HttpCode(200)
  @Sensitive()
  @ApiBody({ type: MfaCodeDto })
  @ApiResponse({ status: 200, type: RecoveryCodesDto })
  @ApiResponse({ status: 403, type: ErrorDto })
  @ApiResponse({ status: 409, type: ErrorDto })
  @ApiResponse({ status: 429, type: ErrorDto })
  async mfaEnable(@Body() body: unknown, @Req() req: AppRequest): Promise<RecoveryCodesDto> {
    const { code } = parseInput(enableSchema, body);
    return { recoveryCodes: await this.mfa.enable(req.user!, code, req.correlationId) };
  }

  @Post('mfa/disable')
  @HttpCode(204)
  @Sensitive()
  @ApiBody({ type: ProofDto })
  @ApiResponse({ status: 204 })
  @ApiResponse({ status: 403, type: ErrorDto })
  @ApiResponse({ status: 429, type: ErrorDto })
  async mfaDisable(@Body() body: unknown, @Req() req: AppRequest): Promise<void> {
    await this.auth.confirm(req.user!, parseInput(proofSchema, body), req.correlationId, true);
    await this.mfa.disable(req.user!.id, req.correlationId);
  }

  private cookieOptions(): CookieOptions {
    return { httpOnly: true, sameSite: 'strict', secure: this.config.secureCookies, path: '/' };
  }
}
