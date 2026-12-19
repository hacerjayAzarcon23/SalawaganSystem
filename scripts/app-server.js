'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { handler, validateConfiguration } = require('../netlify/functions/api');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), geolocation=(), microphone=()',
    'Strict-Transport-Security': 'max-age=31536000',
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body is too large.'), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendApiError(res, error) {
  const statusCode = error.statusCode || 500;
  if (statusCode >= 500) console.error('Application server request failed:', error);
  res.writeHead(statusCode, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify({ error: statusCode === 413 ? error.message : 'The API request could not be completed.' }));
}

function serveStatic(req, res, pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, securityHeaders());
    res.end('Bad request');
    return;
  }
  const relativePath = decodedPath === '/' ? '/index.html' : decodedPath;
  const filePath = path.resolve(PUBLIC_DIR, `.${relativePath}`);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    res.writeHead(403, securityHeaders());
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(error.code === 'ENOENT' ? 404 : 500, securityHeaders());
      res.end(error.code === 'ENOENT' ? 'Not found' : 'Server error');
      if (error.code !== 'ENOENT') console.error('Static file read failed:', error);
      return;
    }
    res.writeHead(200, {
      ...securityHeaders(),
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || 'localhost';
    const protocol = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const url = new URL(req.url, `${protocol}://${host}`);
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { ...securityHeaders(), Allow: 'GET, HEAD' });
        res.end('Method not allowed');
        return;
      }
      return serveStatic(req, res, url.pathname);
    }

    const body = await readBody(req);
    const response = await handler({
      httpMethod: req.method,
      rawUrl: url.href,
      path: url.pathname,
      headers: req.headers,
      body: body || undefined,
    });
    res.writeHead(response.statusCode, { ...securityHeaders(), ...response.headers });
    res.end(response.body || '');
  } catch (error) {
    sendApiError(res, error);
  }
});

if (require.main === module) {
  validateConfiguration();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Barangay Salawagan Document Services listening on port ${PORT}`);
  });
}

module.exports = { server };
