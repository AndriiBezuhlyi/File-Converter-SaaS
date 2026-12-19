import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AUTH_CONFIG, type AuthConfig } from './auth-config.js';
import { AuthError, AuthErrorFilter } from './auth-error.js';
import { authenticatedProxyBoundary } from './authenticated-proxy.js';
import {
  NOTIFICATION_CONFIG,
  type NotificationConfig,
} from '../notifications/notification-config.js';

export function configureAuthApi(app: NestExpressApplication) {
  const config = app.get<AuthConfig>(AUTH_CONFIG);
  const authenticated = config.AUTH_PROXY_MODE === 'authenticated-vercel';
  app.set('flux authenticated proxy', authenticated);
  app.set(
    'trust proxy',
    !authenticated && config.AUTH_TRUSTED_PROXIES.length ? config.AUTH_TRUSTED_PROXIES : false,
  );
  if (authenticated) {
    if (!app.get<NotificationConfig>(NOTIFICATION_CONFIG).APP_ORIGIN.startsWith('https://'))
      throw new Error('Authenticated proxy requires an HTTPS application origin.');
    app.use(authenticatedProxyBoundary(config.FLUX_PROXY_SECRET!));
  }
  app.useGlobalFilters(new AuthErrorFilter());
  const defaultExceptionFactory = new ValidationPipe().createExceptionFactory();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      validationError: { target: false, value: false },
      exceptionFactory: (errors) =>
        errors.every((error) =>
          Object.keys(error.constraints ?? {}).every(
            (constraint) => constraint === 'commonPassword',
          ),
        ) && errors.some((error) => error.constraints?.commonPassword)
          ? new AuthError(
              400,
              'PASSWORD_POLICY_REJECTED',
              'Use 10–128 Unicode code points and avoid common or predictable passwords.',
            )
          : defaultExceptionFactory(errors),
    }),
  );
}
