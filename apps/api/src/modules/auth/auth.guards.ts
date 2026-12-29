import {
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AppConfig } from '@xau/config';
import type { AppRequest, RequestUser } from '../../common/http.js';
import { APP_CONFIG } from '../../common/tokens.js';
import { AuthService } from './auth.service.js';

const PUBLIC = 'xau:public';
const ROLES = 'xau:roles';
export const Public = () => SetMetadata(PUBLIC, true);
export const Roles = (...roles: RequestUser['role'][]) => SetMetadata(ROLES, roles);

// __Host- pins the cookie to this exact host, but browsers only accept it over https.
export const sessionCookie = (config: AppConfig): string =>
  config.secureCookies ? '__Host-xau_session' : 'xau_session';

/** CSRF defence alongside SameSite=Strict: state changes must come from the dashboard origin. */
@Injectable()
export class OriginGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AppRequest>();
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
    if (req.header('origin') === this.config.webOrigin) return true;
    throw new ForbiddenException({ code: 'ORIGIN_REFUSED', message: 'Request origin is refused' });
  }
}

/** Every route needs a session unless marked @Public, so forgetting a decorator fails closed. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) return true;

    const req = context.switchToHttp().getRequest<AppRequest>();
    const token: unknown = req.cookies?.[sessionCookie(this.config)];
    const user = typeof token === 'string' ? await this.auth.authenticate(token) : null;
    if (!user) throw new UnauthorizedException('Sign in to continue');
    req.user = user;

    const roles = this.reflector.getAllAndOverride<RequestUser['role'][]>(ROLES, targets);
    if (roles && !roles.includes(user.role))
      throw new ForbiddenException('Your role does not permit this');
    return true;
  }
}
