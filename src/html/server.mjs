// Local static file server for the generated HTML reports.
// The DSH sidebar's file view renders .html as source (Document Preview); its
// browser tab accepts HTTP(S) including loopback, so this tiny server lets the
// same files render as a real page inside the sidebar:
//   sidebar_open { target: "http://127.0.0.1:5862/latest-stash.html" }
// Read-only, bind loopback only, no third-party modules.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadConfig } from '../config.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8'
};

const state = { server: null, port: null, root: null, starting: null };

export function reportsDir(cfg = loadConfig()) {
  return path.join(cfg.pipelineRoot, 'reports');
}

export function reportsServerUrl() {
  if (!state.server || !state.port) return null;
  return 'http://127.0.0.1:' + state.port + '/';
}

function send(res, status, body, type) {
  res.writeHead(status, { 'content-type': type || 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  if (body != null) res.end(body);
  else res.end();
}

function createHandler(root) {
  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, 'method not allowed');
      return;
    }
    let pathname = '/';
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    } catch {
      send(res, 400, 'bad request');
      return;
    }
    if (pathname === '/' || pathname === '') {
      const candidates = ['latest-stash.html', 'latest.html'];
      for (const name of candidates) {
        if (fs.existsSync(path.join(root, name))) {
          res.writeHead(302, { location: '/' + name, 'cache-control': 'no-store' });
          res.end();
          return;
        }
      }
      send(res, 404, 'No report generated yet. Run: node src/index.mjs --render-stash');
      return;
    }
    const relative = pathname.replace(/^\/+/, '');
    const file = path.resolve(root, relative);
    if (file !== root && !file.startsWith(root + path.sep)) {
      send(res, 403, 'forbidden');
      return;
    }
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      send(res, 404, 'not found: ' + relative);
      return;
    }
    if (!stat.isFile()) {
      send(res, 404, 'not found: ' + relative);
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': 'no-store'
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(file).pipe(res);
  };
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

export async function ensureReportsServer(cfg = loadConfig(), { port } = {}) {
  const root = path.resolve(reportsDir(cfg));
  fs.mkdirSync(root, { recursive: true });
  if (state.server && state.port && state.root === root) {
    return { url: reportsServerUrl(), port: state.port, root, reused: true };
  }
  if (state.starting) return state.starting;
  state.starting = (async () => {
    const server = http.createServer(createHandler(root));
    server.unref();
    const wanted = Number(port || cfg.htmlServerPort || 5862);
    let used = null;
    const candidates = [];
    if (Number.isFinite(wanted) && wanted > 0) {
      for (let offset = 0; offset < 10; offset += 1) candidates.push(wanted + offset);
    }
    candidates.push(0);
    let lastError = null;
    for (const candidate of candidates) {
      try {
        used = await listen(server, candidate);
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (used == null) {
      throw new Error('could not listen on loopback: ' + (lastError && lastError.message ? lastError.message : 'unknown error'));
    }
    state.server = server;
    state.port = used;
    state.root = root;
    state.starting = null;
    return { url: 'http://127.0.0.1:' + used + '/', port: used, root, reused: false };
  })();
  try {
    return await state.starting;
  } catch (error) {
    state.starting = null;
    throw error;
  }
}

export function stopReportsServer() {
  if (state.server) {
    try {
      state.server.close();
    } catch {
      // ignore
    }
  }
  state.server = null;
  state.port = null;
  state.root = null;
}
