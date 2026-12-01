import { BadRequestException, type INestApplication, ValidationPipe } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { als } from './common/context';
import { config } from './config';
import { securityHeaders } from './security-headers';

/** 应用全局配置（main.ts 与端到端测试共用） */
export function configureApp(app: INestApplication) {
  app.setGlobalPrefix('api');
  // 安全响应头（X-Content-Type-Options / X-Frame-Options / Referrer-Policy / CSP 等），并隐藏 X-Powered-By
  app.getHttpAdapter().getInstance().disable?.('x-powered-by');
  app.use(securityHeaders);
  // 跨域：默认不开放（前端与接口同域，经 Nginx / Vite 代理）。配置具体地址时允许这些来源携带登录 Cookie；
  // `*` 只用于开发联调（任意来源，但不带 Cookie，生产环境启动自检会拒绝）
  if (config.corsOrigins.includes('*')) app.enableCors({ origin: true, credentials: false });
  else if (config.corsOrigins.length) app.enableCors({ origin: config.corsOrigins, credentials: true });
  // 每个请求一个上下文（当前用户、当前事务），供审计追踪使用
  app.use((_req: Request, _res: Response, next: NextFunction) => als.run({}, () => next()));
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      transformOptions: { enableImplicitConversion: false },
      exceptionFactory: (errors) =>
        new BadRequestException({
          detail: errors
            .flatMap(function flat(e): string[] {
              return [...Object.values(e.constraints ?? {}).map((m) => `${e.property}: ${m}`), ...(e.children ?? []).flatMap(flat)];
            })
            .join('；'),
        }),
    }),
  );
  return app;
}
