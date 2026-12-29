const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PORT = process.env.PORT || 3000;
const NISSY_PATH = process.env.NISSY_PATH || path.join(__dirname, 'nissy');
const TIMEOUT = 30 * 60 * 1000; // 30 minutes

// Only allow safe cube notation characters
const SAFE_INPUT = /^[A-Za-z0-9' ()\-\[\]]*$/;


function sanitize(input) {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!SAFE_INPUT.test(trimmed)) {
    throw new Error('Invalid characters in input');
  }
  return trimmed;
}

function filterWarnings(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const filtered = [];
  let inWarning = false;
  for (const line of lines) {
    if (line.startsWith('--- Warning ---')) { inWarning = true; continue; }
    if (line.startsWith('---------------')) { inWarning = false; continue; }
    if (inWarning) continue;
    if (line.startsWith('Cannot load ')) continue;
    if (line.startsWith('Step is final')) continue;
    if (line.match(/^generating.*threads?/i)) continue;
    filtered.push(line);
  }
  return filtered.join('\n').trim();
}

// Solves in progress that the page may ask to stop: id chosen by the page -> stop function
const running = new Map();
const SOLVE_ID = /^[a-f0-9]{32}$/;

// Stops the solver when the visitor leaves or presses Stop, so that
// abandoned searches do not keep running until the timeout.
// Cloud Run does not tell us that a visitor left, so there the page calls /api/stop.
function runNissy(args, res, id) {
  return new Promise((resolve, reject) => {
    const child = execFile(NISSY_PATH, args, { timeout: TIMEOUT }, (err, stdout, stderr) => {
      // Always check stdout first — nissy may exit non-zero due to
      // missing optional tables but still produce valid output
      const out = filterWarnings(stdout || '');
      if (out) {
        resolve(out);
        return;
      }
      if (err) {
        if (err.killed) {
          reject(new Error('Process timed out'));
        } else {
          const msg = filterWarnings(stderr || err.message);
          reject(new Error(msg || 'No solution found'));
        }
        return;
      }
      resolve('');
    });
    const stop = () => {
      if (res.writableFinished || child.exitCode !== null) return;
      console.log('Solve stopped: visitor left or pressed Stop');
      child.kill('SIGKILL');
    };
    if (res.destroyed) stop();
    else {
      res.once('close', stop);
      if (id) running.set(id, stop);
      child.once('close', () => {
        res.removeListener('close', stop);
        if (id && running.get(id) === stop) running.delete(id);
      });
    }
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => data += chunk);
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function setCORS(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJSON(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function handleAPI(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const route = url.pathname;

  try {
    if (route === '/api/steps' && req.method === 'GET') {
      const output = await runNissy(['steps'], res);
      const SKIP = new Set(['light']);
      const steps = output.split('\n')
        .map(line => {
          const match = line.match(/^(\S+)\s+(.+)$/);
          if (match && !SKIP.has(match[1])) return { id: match[1], description: match[2].trim() };
          return null;
        })
        .filter(Boolean);
      sendJSON(res, 200, { steps });
      return;
    }

    if (req.method !== 'POST') {
      sendJSON(res, 405, { error: 'Method not allowed' });
      return;
    }

    const body = await readBody(req);

    if (route === '/api/stop') {
      const stop = running.get(body.id);
      if (stop) stop();
      sendJSON(res, 200, { stopped: !!stop });
      return;
    }

    if (route === '/api/solve') {
      const step = sanitize(body.step);
      const scramble = sanitize(body.scramble);
      if (!step || !scramble) {
        sendJSON(res, 400, { error: 'step and scramble are required' });
        return;
      }
      const args = ['solve', step];
      if (body.options) {
        const opts = sanitize(body.options);
        if (opts) args.push(...opts.split(/\s+/));
      }
      args.push(scramble);
      const id = SOLVE_ID.test(body.id) ? body.id : undefined;
      const output = await runNissy(args, res, id);
      sendJSON(res, 200, { result: output });
      return;
    }

    if (route === '/api/scramble') {
      const args = ['scramble'];
      if (body.type) args.push(sanitize(body.type));
      if (body.count) args.push('-n', String(parseInt(body.count, 10) || 1));
      const output = await runNissy(args, res);
      sendJSON(res, 200, { result: output });
      return;
    }

    if (route === '/api/invert') {
      const scramble = sanitize(body.scramble);
      if (!scramble) { sendJSON(res, 400, { error: 'scramble is required' }); return; }
      const output = await runNissy(['invert', scramble], res);
      sendJSON(res, 200, { result: output });
      return;
    }

    if (route === '/api/print') {
      const scramble = sanitize(body.scramble);
      if (!scramble) { sendJSON(res, 400, { error: 'scramble is required' }); return; }
      const output = await runNissy(['print', scramble], res);
      sendJSON(res, 200, { result: output });
      return;
    }

    if (route === '/api/cleanup') {
      const scramble = sanitize(body.scramble);
      if (!scramble) { sendJSON(res, 400, { error: 'scramble is required' }); return; }
      const output = await runNissy(['cleanup', scramble], res);
      sendJSON(res, 200, { result: output });
      return;
    }

    if (route === '/api/unniss') {
      const scramble = sanitize(body.scramble);
      if (!scramble) { sendJSON(res, 400, { error: 'scramble is required' }); return; }
      const output = await runNissy(['unniss', scramble], res);
      sendJSON(res, 200, { result: output });
      return;
    }

    sendJSON(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJSON(res, 500, { error: err.message });
  }
}

const MIME = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
};

const server = http.createServer(async (req, res) => {
  if (req.url.startsWith('/api/')) {
    setCORS(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    return handleAPI(req, res);
  }

  // Serve static files
  let filePath = req.url === '/' ? '/index.html' : req.url;
  filePath = path.join(__dirname, 'public', path.normalize(filePath));

  // Prevent directory traversal
  if (!filePath.startsWith(path.join(__dirname, 'public'))) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  const ext = path.extname(filePath);
  const contentType = MIME[ext] || 'text/plain';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
});

// STEP 1: Start HTTP server FIRST so Fly.io health checks pass immediately
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Nissy Web running at http://0.0.0.0:${PORT}`);
  console.log(`Using executable: ${NISSY_PATH}`);
});

// Tables are pre-generated on the persistent volume.
// The nxopt31 table (for optimal/light steps) requires >8GB RAM to generate
// and is excluded. All other tables are present.
