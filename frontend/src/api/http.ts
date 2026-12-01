import axios, { AxiosError } from 'axios';
import { message } from 'antd';

export type Rec = Record<string, any>;
export interface Page<T = Rec> { items: T[]; total: number; page: number; page_size: number }

/** 旧版本把登录令牌存在 localStorage 的键名（现已改为 HttpOnly Cookie，启动时清除遗留值） */
export const LEGACY_TOKEN_KEY = 'nuon_token';

/**
 * 办公端接口：登录会话在服务端写入的 HttpOnly Cookie 中（页面脚本读不到令牌），浏览器同域请求自动携带。
 * 每个请求带 X-Nuon-Client: web：服务端据此下发 Cookie，并要求凭 Cookie 的写请求必须带此头（防跨站请求伪造）。
 */
export const http = axios.create({ baseURL: '/api', timeout: 60000, headers: { 'X-Nuon-Client': 'web' } });

http.interceptors.response.use(
  (r) => r,
  (err: AxiosError<any>) => {
    const status = err.response?.status;
    let detail = err.response?.data?.detail;
    if (Array.isArray(detail)) {
      // 参数校验错误（数组格式）
      detail = detail.map((d: any) => `${(d.loc || []).slice(1).join('.')}: ${d.msg}`).join('；');
    }
    if (status === 401 && !location.pathname.startsWith('/login') && !(err.config as any)?.noAuthRedirect) {
      location.href = `/login?redirect=${encodeURIComponent(location.pathname + location.search)}`;
    } else if (!(err.config as any)?.silent) {
      message.error(detail || err.message || '请求失败');
    }
    return Promise.reject(err);
  },
);

/** GET，返回 data */
export async function get<T = any>(url: string, params?: Rec, silent = false): Promise<T> {
  return (await http.get<T>(url, { params, silent } as any)).data;
}
export async function post<T = any>(url: string, body?: any, silent = false): Promise<T> {
  return (await http.post<T>(url, body, { silent } as any)).data;
}
export async function put<T = any>(url: string, body?: any): Promise<T> {
  return (await http.put<T>(url, body)).data;
}
export async function del<T = any>(url: string): Promise<T> {
  return (await http.delete<T>(url)).data;
}

/** 保存 Blob 为文件：链接挂到页面上再点击，延迟释放（立即释放会导致部分浏览器丢失文件名） */
export function saveBlob(blob: Blob, filename: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 2000);
}

/** 下载文件（带鉴权） */
export async function download(url: string, filename: string) {
  const r = await http.get(url, { responseType: 'blob' });
  saveBlob(r.data, filename);
}
