import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';

// Server-side only: this file is never bundled into the browser build.
// RapidAPI credentials live in .env (chmod 600, gitignored) and are read
// per request, so rotating the key is just editing .env — no restart.
function serverEnv() {
  const env = {};
  try {
    for (const line of fs.readFileSync(path.join(process.cwd(), '.env'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* .env missing: proxy reports not configured */ }
  return {
    key: process.env.RAPIDAPI_KEY || env.RAPIDAPI_KEY || '',
    host: process.env.RAPIDAPI_HOST || env.RAPIDAPI_HOST || '',
    endpoint: process.env.RAPIDAPI_ENDPOINT || env.RAPIDAPI_ENDPOINT || '',
  };
}

function findValue(value, keys, depth = 0) {
  if (!value || depth > 8 || typeof value !== 'object') return null;
  for (const key of keys) if (value[key] !== null && value[key] !== undefined && value[key] !== '') return value[key];
  for (const child of Object.values(value)) {
    if (typeof child !== 'object' || child === null) continue;
    const result = findValue(child, keys, depth + 1);
    if (result !== null) return result;
  }
  return null;
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { Accept: 'application/json', ...(options.headers || {}) } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function rapidApiUrl(endpoint, username) {
  const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`;
  const url = new URL(normalized.replace('{username}', encodeURIComponent(username)));
  if (url.pathname.includes('search')) {
    if (!url.searchParams.has('keywords')) url.searchParams.set('keywords', username);
  } else if (!url.searchParams.has('username') && !url.searchParams.has('unique_id')) {
    url.searchParams.set('username', username);
    url.searchParams.set('unique_id', username);
  }
  if (!url.searchParams.has('count')) url.searchParams.set('count', '1');
  return url.toString();
}

async function fetchRapidApiProfile(username) {
  const { key, host, endpoint } = serverEnv();
  if (!endpoint || !key || !host) throw new Error('RapidAPI proxy is not configured');
  const headers = { 'X-RapidAPI-Key': key, 'X-RapidAPI-Host': host };
  const data = await fetchJson(rapidApiUrl(endpoint, username), { headers });
  const region = findValue(data, ['region', 'regionCode', 'countryCode', 'country', 'region_code', 'country_code']);
  const userId = data?.data?.user_list?.[0]?.user?.id;
  const origin = new URL(rapidApiUrl(endpoint, username)).origin;
  if (userId) {
    try {
      const detail = await fetchJson(`${origin}/user/info?user_id=${encodeURIComponent(userId)}`, { headers });
      const detailUser = detail?.data?.user;
      if (detail?.code === 0 && detailUser) {
        const mergedUser = { ...detailUser, ...detail.data.stats, region: detailUser.region ?? region };
        if (!mergedUser.signature) {
          try {
            const wm = await fetchJson(`https://www.tikwm.com/api/user/info?unique_id=${encodeURIComponent(username)}`);
            const wmUser = wm?.data?.user;
            if (wm?.code === 0 && wmUser?.signature) {
              mergedUser.signature = wmUser.signature;
              return { data: { ...detail, data: { ...detail.data, user: mergedUser } }, region: mergedUser.region, source: 'RapidAPI search + user/info + TikWM (bio)' };
            }
          } catch { /* Bio stays hidden; TikWM may be unreachable. */ }
        }
        return { data: { ...detail, data: { ...detail.data, user: mergedUser } }, region: mergedUser.region, source: 'RapidAPI search + user/info' };
      }
    } catch { /* Fall through to search data. */ }
  }
  return { data, region, source: 'RapidAPI TikTok Scraper (search)' };
}

// Simple per-IP cap so the public proxy cannot burn the RapidAPI quota.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > 30;
}

function profileProxy(req, res, next) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/api/profile') return next();
  const send = (status, body) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
  };
  const username = (url.searchParams.get('username') || '').replace(/^@/, '');
  if (!/^[a-zA-Z0-9_.]{1,30}$/.test(username)) return send(400, { error: 'invalid username' });
  if (rateLimited(req.socket.remoteAddress || 'unknown')) return send(429, { error: 'rate limited' });
  fetchRapidApiProfile(username)
    .then((result) => send(200, result))
    .catch((err) => send(502, { error: err.message }));
}

const rapidApiProxy = {
  name: 'rapidapi-proxy',
  configureServer(server) { server.middlewares.use(profileProxy); },
  configurePreviewServer(server) { server.middlewares.use(profileProxy); },
};

export default defineConfig({
  plugins: [react(), rapidApiProxy],
  preview: {
    host: true,
    allowedHosts: true,
  },
});
