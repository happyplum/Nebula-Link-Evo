import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { isLoopbackHost } from '../agent-tasks/capabilities.js';

export class LocalAdminGuard {
  private readonly token = randomBytes(32).toString('base64url');
  private readonly trustedOrigins: ReadonlySet<string>;

  constructor(origins: readonly string[] = []) {
    this.trustedOrigins = new Set(origins.filter((origin) => origin !== '*').map(normalizeOrigin));
  }

  session(request: FastifyRequest): { token: string } {
    this.assertOrigin(request);
    return { token: this.token };
  }

  assertRead(request: FastifyRequest): void {
    this.assertOrigin(request);
  }

  assertWrite(request: FastifyRequest): void {
    this.assertOrigin(request);
    const supplied = request.headers['x-nebula-admin-token'];
    if (typeof supplied !== 'string' || !constantTimeEqual(supplied, this.token)) {
      throw new LocalAdminError(403, '管理会话已失效，请重新载入管理页面');
    }
  }

  private assertOrigin(request: FastifyRequest): void {
    const host = request.headers.host;
    const origin = request.headers.origin;
    if (!host || !isLoopbackHost(hostnameFromHost(host))) {
      throw new LocalAdminError(403, '管理接口仅接受本机同源请求');
    }

    if (typeof origin === 'string') {
      const parsedOrigin = parseUrl(origin);
      if (!parsedOrigin) throw new LocalAdminError(403, '管理接口请求来源无效');
      this.assertTrustedOrigin(parsedOrigin, host);
      return;
    }

    const fetchSite = request.headers['sec-fetch-site'];
    const referer = request.headers.referer;
    if (fetchSite !== 'same-origin' || typeof referer !== 'string') {
      throw new LocalAdminError(403, '管理接口请求缺少可信同源信息');
    }
    const parsedReferer = parseUrl(referer);
    if (!parsedReferer) throw new LocalAdminError(403, '管理接口请求来源无效');
    this.assertTrustedOrigin(parsedReferer, host);
  }

  private assertTrustedOrigin(origin: URL, host: string): void {
    const requestedOrigin = origin.origin.toLowerCase();
    if (
      origin.host.toLowerCase() !== host.toLowerCase() &&
      !this.trustedOrigins.has(requestedOrigin)
    ) {
      throw new LocalAdminError(403, '管理接口仅接受本机同源请求');
    }

    if (!isLoopbackHost(origin.hostname.replace(/^\[|\]$/gu, ''))) {
      throw new LocalAdminError(403, '管理接口仅接受本机同源请求');
    }
  }
}

function normalizeOrigin(origin: string): string {
  try {
    return new URL(origin).origin.toLowerCase();
  } catch {
    return '';
  }
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export class LocalAdminError extends Error {
  constructor(
    readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = 'LocalAdminError';
  }
}

function hostnameFromHost(host: string): string {
  try {
    return new URL(`http://${host}`).hostname.replace(/^\[|\]$/gu, '');
  } catch {
    return '';
  }
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}
