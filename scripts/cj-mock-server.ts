import { createServer } from 'node:http';
import { CjMock } from '../test/support/cj-mock';

/**
 * `npm run cj:mock`: a local stand-in for the CJdropshipping API, for demos
 * without a CJ account. Point the integration's base URL at it
 * (http://host.docker.internal:4010/api2.0/v1 from Docker) and use the API key
 * "mock-key". Data is invented and kept in memory. Listens for local use only.
 */
const port = Number(process.env.CJ_MOCK_PORT ?? 4010);
const mock = new CjMock({ apiKey: 'mock-key', prefix: 'DEMO', imageBase: `http://localhost:${port}/img` });
const COLORS = ['#345995', '#b5651d', '#3a7d44', '#a23b72', '#5c5c8a'];

createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${port}`);
  if (url.pathname.startsWith('/img/')) {
    const name = decodeURIComponent(url.pathname.slice(5)).replace(/\.svg$/, '').replace(/[<>&"]/g, '');
    const color = COLORS[[...name].reduce((n, c) => n + c.charCodeAt(0), 0) % COLORS.length];
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Access-Control-Allow-Origin': '*' });
    res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800"><rect width="800" height="800" fill="${color}"/><g fill="#fff" font-family="sans-serif" text-anchor="middle"><text x="400" y="380" font-size="52">${name}</text><text x="400" y="460" font-size="34">MOCK CJ PRODUCT</text></g></svg>`);
    return;
  }
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    const token = req.headers['cj-access-token'];
    // Demo controls: move an order on, or change US stock, as CJ would.
    if (url.pathname === '/demo/ship') {
      for (const o of mock.orders.values()) if (o.status === 'PENDING') Object.assign(o, { status: 'SHIPPED', track: `94001${Date.now()}` });
      res.end('shipped');
      return;
    }
    if (url.pathname === '/demo/stock') {
      for (const p of mock.products) for (const v of p.variants) if (v.us) v.us = Number(url.searchParams.get('units') ?? 5);
      res.end('stock set');
      return;
    }
    const path = url.pathname.replace('/api2.0/v1/', '');
    const answer = mock.handle(req.method ?? 'GET', path, url.searchParams, text ? JSON.parse(text) : undefined, typeof token === 'string' ? token : null);
    if (answer === 'timeout') return;
    console.log(`${req.method} ${path} ${answer.status}`);
    res.writeHead(answer.status, { 'Content-Type': 'application/json' });
    res.end(answer.raw ?? JSON.stringify(answer.json));
  });
}).listen(port, '127.0.0.1', () => console.log(`CJ mock on http://localhost:${port}/api2.0/v1 (API key: mock-key)`));
