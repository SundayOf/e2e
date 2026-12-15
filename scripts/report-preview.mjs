import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { extname, posix } from 'node:path';

const { yauzl } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
export const reportUploadLimit = 256 * 1024 ** 2;
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.zip': 'application/zip', '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.webm': 'video/webm' };
const policy = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' data: blob:; frame-src 'self' data: blob:; worker-src 'self' blob:; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors http://localhost:* http://127.0.0.1:*";

export function createReportPreview() {
  const reports = new Map();
  let listening;
  let bytes = 0;
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', policy);
    response.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const host = new URL(`http://${request.headers.host}`).hostname;
      if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) { response.writeHead(403); response.end(); return; }
      if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405); response.end(); return; }
      const match = new URL(request.url, 'http://localhost').pathname.match(/^\/reports\/([a-f0-9]{64})\/(.*)$/);
      const report = match && reports.get(match[1]);
      if (!report) { response.writeHead(404); response.end(); return; }
      const name = decodeURIComponent(match[2]);
      const entry = report.entries.get(report.prefix + (name || 'index.html'));
      if (!entry || entry.fileName.endsWith('/')) { response.writeHead(404); response.end(); return; }
      report.zip.openReadStream(entry, (error, stream) => {
        if (error) { response.writeHead(400); response.end(); return; }
        response.writeHead(200, { 'Content-Type': types[extname(name)] || 'application/octet-stream', 'Content-Length': entry.uncompressedSize });
        stream.on('error', () => response.destroy());
        response.on('close', () => stream.destroy());
        if (request.method === 'HEAD') { stream.destroy(); response.end(); }
        else stream.pipe(response);
      });
    } catch { if (!response.headersSent) response.writeHead(400); response.end(); }
  });
  const discard = id => {
    const report = reports.get(id);
    if (!report) return;
    reports.delete(id); bytes -= report.bytes; report.zip.close();
  };
  return {
    async add(buffer) {
      if (!buffer.length || buffer.length > reportUploadLimit) throw new Error('Размер ZIP отчёта должен быть не больше 256 МиБ.');
      const id = createHash('sha256').update(buffer).digest('hex');
      if (!reports.has(id)) {
        const zip = await new Promise((resolve, reject) => yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false, strictFileNames: true }, (error, zip) => error ? reject(new Error('Не удалось прочитать ZIP отчёта.')) : resolve(zip)));
        try {
          const entries = new Map(); let expanded = 0;
          await new Promise((resolve, reject) => {
            zip.on('error', reject); zip.on('end', resolve);
            zip.on('entry', entry => {
              const name = entry.fileName;
              expanded += entry.uncompressedSize;
              if (!name || /[\\:\0]/.test(name) || name.startsWith('/') || name.split('/').some(part => part === '.' || part === '..') || entries.has(name) ||
                  entry.generalPurposeBitFlag & 1 || (entry.externalFileAttributes >>> 16 & 0xf000) === 0xa000 || entries.size >= 20000 || expanded > 1024 ** 3) {
                reject(new Error('Небезопасный или слишком большой ZIP отчёта.')); return;
              }
              entries.set(name, entry); zip.readEntry();
            });
            zip.readEntry();
          });
          const indexes = [...entries.keys()].filter(name => name === 'index.html' || /^[^/]+\/index\.html$/.test(name));
          if (indexes.includes('index.html')) indexes.splice(0, indexes.length, 'index.html');
          if (indexes.length !== 1) throw new Error('В ZIP не найден единственный HTML-отчёт.');
          const index = entries.get(indexes[0]);
          if (index.uncompressedSize > 32 * 1024 ** 2) throw new Error('HTML-отчёт слишком большой.');
          const html = await new Promise((resolve, reject) => zip.openReadStream(index, (error, stream) => {
            if (error) return reject(error);
            const chunks = []; stream.on('data', chunk => chunks.push(chunk)); stream.on('error', reject); stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
          }));
          if (!html.includes('id="playwrightReportBase64"')) throw new Error('В ZIP нет HTML-отчёта Playwright.');
          // Keep only a bounded memory cache; the original ZIP stays in the browser's recent files.
          if (reports.has(id)) zip.close();
          else {
            while (reports.size >= 3 || bytes + buffer.length > reportUploadLimit) discard(reports.keys().next().value);
            reports.set(id, { zip, entries, prefix: posix.dirname(indexes[0]) === '.' ? '' : posix.dirname(indexes[0]) + '/', bytes: buffer.length });
            bytes += buffer.length;
          }
        } catch (error) { zip.close(); throw error; }
      }
      listening ??= new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      await listening;
      return { url: `http://127.0.0.1:${server.address().port}/reports/${id}/index.html` };
    },
    close() { for (const id of reports.keys()) discard(id); server.closeAllConnections(); server.close(); },
  };
}
