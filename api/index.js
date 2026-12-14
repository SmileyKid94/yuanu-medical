'use strict';
/*
 * Vercel Serverless Function 入口：
 *  - 将 vercel.json 重写过来的 /api/* 请求委托给 server.cjs 的 handleAPI（单一业务逻辑来源）
 *  - 屏蔽后端源码/配置/文档路径（?__blocked=1）返回 404，对齐 server.cjs 的静态白名单安全策略
 */
const fs = require('fs');
const path = require('path');
const { handleAPI, initStore, sendJSON, fail } = require('../server.cjs');

const ROOT = path.join(__dirname, '..');

async function sendNotFound(res) {
  try {
    const data = await fs.promises.readFile(path.join(ROOT, '404.html'));
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

function resolveApiPath(req) {
  const u = new URL(req.url || '/', 'http://localhost');
  if (u.searchParams.get('__blocked') === '1') {
    return { blocked: true, urlPath: null };
  }
  const rewritten = u.searchParams.get('__path');
  if (rewritten !== null) {
    const clean = rewritten.replace(/^\/+/, '');
    if (!clean || clean === 'index' || clean === 'index.js') {
      return { blocked: false, urlPath: '/api/index' };
    }
    return { blocked: false, urlPath: '/api/' + clean };
  }
  if (u.pathname.startsWith('/api/')) {
    return { blocked: false, urlPath: u.pathname };
  }
  return { blocked: true, urlPath: null };
}

module.exports = async function handler(req, res) {
  const { blocked, urlPath } = resolveApiPath(req);
  if (blocked) {
    await sendNotFound(res);
    return;
  }
  try {
    await initStore();
    await handleAPI(req, res, urlPath);
  } catch (e) {
    console.error('[vercel-api] unexpected error:', e);
    if (!res.headersSent) {
      const hint = String(e && e.message || '')
        .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted]')
        .slice(0, 180);
      const code = /^[A-Za-z0-9_]{2,40}$/.test(String(e && e.code || '')) ? String(e.code) : 'internal_error';
      sendJSON(res, 500, fail(hint || 'Internal server error', code));
    }
  }
};
