import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const resourceKinds = ['device', 'device_group', 'tag', 'alarm', 'mnemonic', 'main_trend', 'menu_item',
  'file_item', 'linker', 'map', 'map_object', 'map_point', 'camera', 'table_tags', 'table_tag', 'section_trend', 'trend',
  'report', 'report_tag', 'report_created', 'template', 'planner', 'link_tag_value', 'options_font', 'mark_tag', 'project', 'user', 'group_users', 'alarms_critical_options'] as const;
export type ResourceKind = typeof resourceKinds[number];
export type ResourceMetadata = { name?: string; parent?: string; projectId?: string; tagId?: string; objectId?: string; sectionId?: string };
type Pending = ResourceMetadata & { token: string; kind: ResourceKind; before: string[] };
export type RecoveryResource = ResourceMetadata & { kind: ResourceKind; id: string; nodeId?: string };
type State = { pending: Pending[]; resources: RecoveryResource[] };
const uuid = /^[a-f\d]{32}$/i;
const numericKinds = new Set<ResourceKind>(['table_tag', 'report_tag', 'section_trend', 'trend', 'mark_tag', 'alarms_critical_options', 'project']);
const metadataKeys = new Set(['name', 'parent', 'projectId', 'tagId', 'objectId', 'sectionId']);

export function validId(kind: ResourceKind, id: unknown): id is string {
  return typeof id === 'string' && (uuid.test(id) || numericKinds.has(kind) && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)));
}

function validBeforeId(kind: ResourceKind, id: unknown): id is string {
  return validId(kind, id) || kind === 'user' && typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
}

function metadata(value: Record<string, unknown>) {
  for (const [key, item] of Object.entries(value)) {
    if (!metadataKeys.has(key) || typeof item !== 'string' || item.length > 1000 ||
      key !== 'name' && item !== '' && !uuid.test(item) && !/^[1-9]\d*$/.test(item)) {
      throw new Error('Invalid recovery metadata');
    }
  }
}

export class RecoveryJournal {
  readonly file: string;
  private readonly directory: string;
  private readonly scope: { baseURL: string; project: string; admin: string };

  constructor(directory: string, scope: { baseURL: string; project: string; admin: string }) {
    this.directory = directory;
    const url = new URL(scope.baseURL);
    this.scope = { baseURL: url.origin + url.pathname.replace(/\/$/, ''), project: scope.project, admin: scope.admin.toLowerCase() };
    const key = createHash('sha256').update(JSON.stringify(this.scope)).digest('hex').slice(0, 20);
    this.file = join(directory, `resources-${key}.json`);
  }

  read(): State {
    if (!existsSync(this.file)) return { pending: [], resources: [] };
    const data = JSON.parse(readFileSync(this.file, 'utf8'));
    if (data.version !== 1 || JSON.stringify(data.scope) !== JSON.stringify(this.scope) ||
      !Array.isArray(data.pending) || !Array.isArray(data.resources)) throw new Error('Invalid recovery journal scope or format');
    const seen = new Set<string>();
    for (const resource of data.resources) {
      const { kind, id, nodeId, ...rest } = resource;
      if (!resourceKinds.includes(kind) || !validId(kind, id) || nodeId !== undefined && !uuid.test(nodeId)) throw new Error('Invalid recovery resource ID');
      metadata(rest);
      const key = `${kind}:${id}`;
      if (seen.has(key)) throw new Error('Duplicate recovery resource ID');
      seen.add(key);
    }
    for (const pending of data.pending) {
      const { token, kind, before, ...rest } = pending;
      if (typeof token !== 'string' || !/^[a-f\d-]{36}$/.test(token) || !resourceKinds.includes(kind) ||
        !Array.isArray(before) || before.some((id: unknown) => !validBeforeId(kind, id))) throw new Error('Invalid pending recovery ID');
      metadata(rest);
    }
    return { pending: data.pending, resources: data.resources };
  }

  private write(state: State) {
    if (!state.pending.length && !state.resources.length) { rmSync(this.file, { force: true }); return; }
    mkdirSync(this.directory, { recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, scope: this.scope, ...state }), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.file);
    } finally { rmSync(temporary, { force: true }); }
  }

  begin(kind: ResourceKind, before: string[], details: ResourceMetadata): string {
    if (!resourceKinds.includes(kind) || before.some(id => !validBeforeId(kind, id))) throw new Error('Invalid recovery kind or ID');
    metadata(details);
    const state = this.read();
    const token = randomUUID();
    state.pending.push({ token, kind, before, ...details });
    this.write(state);
    return token;
  }

  confirm(token: string, id: string, nodeId?: string) {
    const state = this.read();
    const pending = state.pending.find(item => item.token === token);
    if (!pending) throw new Error('Recovery intent not found');
    if (!validId(pending.kind, id) || nodeId !== undefined && !uuid.test(nodeId)) throw new Error('Invalid created resource ID');
    if (pending.before.includes(id) || nodeId && pending.before.includes(nodeId) ||
      state.resources.some(item => item.kind === pending.kind && item.id === id || nodeId && (item.nodeId === nodeId || item.id === nodeId))) {
      throw new Error('An existing resource cannot become test-owned');
    }
    const { token: _, before: __, ...resource } = pending;
    state.resources.push({ ...resource, id, ...(nodeId ? { nodeId } : {}) });
    state.pending = state.pending.filter(item => item.token !== token);
    this.write(state);
  }

  cancel(token: string) {
    const state = this.read();
    state.pending = state.pending.filter(item => item.token !== token);
    this.write(state);
  }

  forget(kind: ResourceKind, id: string) {
    const state = this.read();
    state.resources = state.resources.filter(item => item.kind !== kind || item.id !== id);
    this.write(state);
  }

  lock(): () => void {
    mkdirSync(this.directory, { recursive: true });
    const lockFile = `${this.file}.lock`;
    const token = randomUUID();
    const publish = (target: string) => {
      const prepared = `${lockFile}.${token}.tmp`;
      try {
        writeFileSync(prepared, JSON.stringify({ pid: process.pid, token }), { flag: 'wx', mode: 0o600 });
        // Публикуем готовый файл атомарно, чтобы прерывание не оставило пустую блокировку.
        linkSync(prepared, target);
      } finally { rmSync(prepared, { force: true }); }
    };
    const take = () => publish(lockFile);
    try { take(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = JSON.parse(readFileSync(lockFile, 'utf8'));
      if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || typeof owner.token !== 'string' || !/^[a-f\d-]{36}$/.test(owner.token)) throw new Error('Invalid recovery lock');
      try { process.kill(owner.pid, 0); }
      catch (status) {
        if ((status as NodeJS.ErrnoException).code !== 'ESRCH') throw status;
        const reclaim = `${lockFile}.reclaim`;
        // Второй перезапуск не должен удалить уже захваченную первым блокировку.
        publish(reclaim);
        try {
          if (readFileSync(lockFile, 'utf8') !== JSON.stringify(owner)) throw new Error('Recovery lock changed');
          rmSync(lockFile);
          take();
          return () => { if (existsSync(lockFile) && JSON.parse(readFileSync(lockFile, 'utf8')).token === token) rmSync(lockFile); };
        } finally { rmSync(reclaim); }
      }
      throw new Error('Another test run is running for this server and project');
    }
    return () => { if (existsSync(lockFile) && JSON.parse(readFileSync(lockFile, 'utf8')).token === token) rmSync(lockFile); };
  }
}
