import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import express from 'express';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { PrismaService } from './common/prisma.service';
import { config } from './config';
import { isProduction, productionConfigProblems, startupWarnings } from './startup-check';

async function main() {
  const log = new Logger('Nuon');
  // 上线防呆：生产环境配置不安全（弱/公开的 SECRET_KEY、CORS_ORIGINS=*、测试清库接口、示例数据库密码）时拒绝启动
  const problems = isProduction() ? productionConfigProblems() : [];
  if (problems.length) {
    problems.forEach((p) => log.error(p));
    log.error('生产环境配置不安全，后端已停止启动。请修改 .env 后重新启动（docker compose up -d）。');
    process.exit(1);
  }
  const app = configureApp(await NestFactory.create(AppModule, { logger: ['error', 'warn', 'log'] }));
  for (const w of await startupWarnings(app.get(PrismaService))) log.warn(w);

  const doc = new DocumentBuilder().setTitle(config.appName).setDescription('光疗医疗器械代工 ERP/MES/WMS/QMS 接口').setVersion('1.0').addBearerAuth().build();
  SwaggerModule.setup('api/docs', app, () => SwaggerModule.createDocument(app, doc));

  // 可选：直接托管前端构建产物（生产推荐由 Nginx 托管）
  const dist = resolve(process.env.FRONTEND_DIST || join(__dirname, '..', '..', 'frontend', 'dist'));
  if (existsSync(join(dist, 'index.html'))) {
    const http = app.getHttpAdapter().getInstance();
    http.use(express.static(dist, { index: false }));
    http.get(/^\/(?!api\/).*/, (_req: express.Request, res: express.Response) => res.sendFile(join(dist, 'index.html')));
  }
  await app.listen(config.port, '0.0.0.0');
  log.log(`${config.appName} 已启动：http://localhost:${config.port}/api/docs`);
}
main();
