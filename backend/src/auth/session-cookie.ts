/**
 * 办公端登录会话 Cookie（评审 P1-12：令牌不再放在浏览器 localStorage，页面脚本读不到）：
 *  - 网页前端每个请求带请求头 `X-Nuon-Client: web`；带此头的密码登录 / 锁屏解锁由服务端写入 HttpOnly Cookie，响应体不再返回令牌。
 *  - Cookie：HttpOnly、SameSite=Strict、Path=/api、有效期 = 令牌有效期；经 HTTPS 访问时加 Secure（COOKIE_SECURE 可强制开/关）。
 *  - 防跨站请求伪造：用 Cookie 认证的写请求（非 GET/HEAD/OPTIONS）必须带 `X-Nuon-Client: web`——
 *    跨站页面无法附加自定义请求头（跨域默认不开放），SameSite=Strict 之外再加一道。
 *  - 工牌登录（工位终端操作员）与其他接口客户端（脚本、中间件、端到端测试）照旧使用 `Authorization: Bearer <令牌>`；
 *    请求带了 Authorization 头时只认该头，不回退到 Cookie（避免操作员令牌失效时被记到终端账号名下）。
 */
import type { Request, Response } from 'express';
import { config } from '../config';

export const SESSION_COOKIE = 'nuon_session';
export const CLIENT_HEADER = 'x-nuon-client';
export const COOKIE_PATH = '/api';

/** 请求来自本系统网页前端（带 X-Nuon-Client: web） */
export const isWebClient = (req: Pick<Request, 'headers'>) => String(req.headers[CLIENT_HEADER] ?? '').trim().toLowerCase() === 'web';

/** 不改变数据的请求方法（不做防伪造检查） */
export const isSafeMethod = (method: string | undefined) => ['GET', 'HEAD', 'OPTIONS'].includes((method || '').toUpperCase());

/** 从 Cookie 请求头读取指定 Cookie（不依赖 cookie-parser） */
export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(i + 1).trim()) || null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Cookie 是否加 Secure：COOKIE_SECURE=1 始终加、=0 不加；未设置时按本次请求是否经 HTTPS（含反向代理传来的 X-Forwarded-Proto） */
export function cookieSecure(req: Pick<Request, 'headers' | 'secure'>): boolean {
  const v = config.cookieSecure;
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  return !!req.secure || proto === 'https';
}

const baseOptions = (req: Request) => ({ httpOnly: true, sameSite: 'strict' as const, secure: cookieSecure(req), path: COOKIE_PATH });

export function setSessionCookie(req: Request, res: Response, token: string) {
  res.cookie(SESSION_COOKIE, token, { ...baseOptions(req), maxAge: config.tokenExpireMinutes * 60_000 });
}

export function clearSessionCookie(req: Request, res: Response) {
  res.clearCookie(SESSION_COOKIE, baseOptions(req));
}
