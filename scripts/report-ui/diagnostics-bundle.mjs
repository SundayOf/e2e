// shortcut: читаем только несжатый пакет нашего отчёта до 4 ГиБ; ZIP64 требует отдельной поддержки.
export async function readTraceBundle(file) {
  const invalid = () => new Error('Пакет трейсов повреждён или имеет неподдерживаемый формат.');
  const tail = new DataView(await file.slice(Math.max(0, file.size - 65557)).arrayBuffer());
  let end = tail.byteLength - 22;
  while (end >= 0 && (tail.getUint32(end, true) !== 0x06054b50 || end + 22 + tail.getUint16(end + 20, true) !== tail.byteLength)) end--;
  if (end < 0) throw invalid();
  const count = tail.getUint16(end + 10, true);
  const bytes = tail.getUint32(end + 12, true);
  const offset = tail.getUint32(end + 16, true);
  if (tail.getUint32(end + 4, true) !== 0 || count !== tail.getUint16(end + 8, true) || count === 65535 || bytes > 8 * 1024 ** 2 || offset + bytes > file.size - tail.byteLength + end) throw invalid();
  const directory = new DataView(await file.slice(offset, offset + bytes).arrayBuffer());
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const entries = new Map();
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > bytes || directory.getUint32(cursor, true) !== 0x02014b50) throw invalid();
    const length = directory.getUint16(cursor + 28, true);
    const next = cursor + 46 + length + directory.getUint16(cursor + 30, true) + directory.getUint16(cursor + 32, true);
    if (next > bytes) throw invalid();
    const name = decoder.decode(new Uint8Array(directory.buffer, cursor + 46, length));
    if (entries.has(name)) throw invalid();
    entries.set(name, { flags: directory.getUint16(cursor + 8, true), method: directory.getUint16(cursor + 10, true),
      compressed: directory.getUint32(cursor + 20, true), size: directory.getUint32(cursor + 24, true), offset: directory.getUint32(cursor + 42, true) });
    cursor = next;
  }
  if ([...entries.keys()].some(name => name === 'index.html' || /^[^/]+\/index\.html$/.test(name))) return { report: true };
  if (!entries.has('trace-bundle.json')) return null;
  if (cursor !== bytes) throw invalid();
  async function content(name) {
    const entry = entries.get(name);
    if (!entry || entry.flags & 1 || entry.method !== 0 || entry.compressed !== entry.size || entry.offset + 30 > offset) throw invalid();
    const header = new DataView(await file.slice(entry.offset, entry.offset + 30).arrayBuffer());
    if (header.getUint32(0, true) !== 0x04034b50 || header.getUint16(8, true) !== 0 || header.getUint16(6, true) & 1) throw invalid();
    const start = entry.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
    if (start + entry.size > offset) throw invalid();
    return file.slice(start, start + entry.size);
  }
  if (entries.get('trace-bundle.json').size > 1024 ** 2) throw invalid();
  const manifest = JSON.parse(await (await content('trace-bundle.json')).text());
  if (manifest?.format !== 'scada-failed-traces' || manifest.version !== 1 || !Array.isArray(manifest.traces) || !manifest.traces.length || manifest.traces.length > count) throw invalid();
  const seen = new Set();
  return Promise.all(manifest.traces.map(async trace => {
    if (typeof trace?.path !== 'string' || /[\\:\0]/.test(trace.path) || !trace.path.endsWith('.zip') || trace.path.split('/').some(part => !part || part === '.' || part === '..') ||
        typeof trace.title !== 'string' || typeof trace.project !== 'string' || !Number.isSafeInteger(trace.retry) || trace.retry < 0 || seen.has(trace.path)) throw invalid();
    seen.add(trace.path);
    const blob = await content(trace.path);
    return { ...trace, file: new File([blob], trace.path, { type: 'application/zip' }) };
  }));
}
