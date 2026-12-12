import crypto from 'crypto';
import express from 'express';
import { env } from '../env';
import { parseCookies } from '../auth';

/**
 * 双提交 Cookie 令牌：用于浏览器发送 `Origin: null`（隐私扩展、衍生浏览器、
 * 沙箱 iframe）时仍能通过 CSRF 校验。跨站页面读不到该 Cookie，因此无法伪造。
 */
const CSRF_COOKIE = 'ocs_csrf';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function cookieHeader(token: string): string {
	const attrs = [`${CSRF_COOKIE}=${token}`, 'Path=/', 'SameSite=Strict', 'Max-Age=604800'];
	if (env.cookieSecure) attrs.push('Secure');
	return attrs.join('; ');
}

export function ensureCsrfToken(req: express.Request, res: express.Response): string {
	const existing = parseCookies(req.headers.cookie)[CSRF_COOKIE];
	if (existing && TOKEN_PATTERN.test(existing)) return existing;
	const token = crypto.randomBytes(24).toString('base64url');
	res.append('Set-Cookie', cookieHeader(token));
	return token;
}

export function csrfTokenMatches(req: express.Request, candidate: unknown): boolean {
	const token = typeof candidate === 'string' ? candidate : '';
	if (!TOKEN_PATTERN.test(token)) return false;
	const cookie = parseCookies(req.headers.cookie)[CSRF_COOKIE];
	if (!cookie || !TOKEN_PATTERN.test(cookie)) return false;
	if (token.length !== cookie.length) return false;
	return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(cookie));
}
