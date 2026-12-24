import type { RecoveryResource, ResourceKind, ResourceMetadata } from './recovery-journal';

// Файлы, шрифты, шаблоны и учётные записи проверяются отдельно.
export const projectResourceKinds = new Set<ResourceKind>([
  'device', 'device_group', 'tag', 'alarm', 'mnemonic', 'main_trend', 'menu_item', 'linker',
  'map', 'map_object', 'map_point', 'camera', 'table_tags', 'table_tag', 'section_trend', 'trend',
  'report', 'report_tag', 'planner', 'link_tag_value', 'mark_tag',
]);

export const resourceKeys: Record<ResourceKind, string> = {
  device: 'node_id', device_group: 'node_id', tag: 'tag_id', alarm: 'alarm_id', mnemonic: 'mnemonic_id',
  main_trend: 'main_trend_id', menu_item: 'item_id', file_item: 'item_id', linker: 'linker_id', map: 'map_id',
  map_object: 'object_id', map_point: 'point_id', camera: 'camera_id', table_tags: 'table_id', table_tag: 'table_tag_id',
  section_trend: 'section_id', trend: 'trend_id', report: 'report_id', report_tag: 'report_tag_id',
  planner: 'planner_id', link_tag_value: 'link_id', options_font: 'font_id', mark_tag: 'mark_id',
  project: 'project_id', user: 'user_id', group_users: 'group_id',
  report_created: 'create_id',
  template: 'template_id',
  alarms_critical_options: 'option_id',
};

export function creation(path: string, body: Record<string, unknown>): ResourceKind | undefined {
  const match = /^\/save_([a-z_]+)\/\/$/.exec(path);
  if (match && match[1] in resourceKeys) return match[1] as ResourceKind;
  if (path === '/save_table_tag/' && !body.table_tag_id) return 'table_tag';
  if (path === '/save_report_tag/0/') return 'report_tag';
  if (path === '/save_alarms_critical_options/0/') return 'alarms_critical_options';
}

export function resourceMetadata(kind: ResourceKind, url: URL, body: Record<string, unknown>): ResourceMetadata {
  const result: ResourceMetadata = {};
  const parent = ({ tag: body.device_id, map_object: body.map_id, map_point: body.map_id, table_tag: body.table_id,
    section_trend: body.main_trend_id, trend: body.section_id, report_tag: body.report_id,
    mark_tag: body.tag_id } as Partial<Record<ResourceKind, unknown>>)[kind] ?? body.parent_id;
  if (parent !== undefined && parent !== null && parent !== '' && parent !== '/') result.parent = String(parent);
  const name = body.name ?? body.title;
  if (typeof name === 'string') result.name = name;
  const project = url.searchParams.get('project_id');
  if (project) result.projectId = project;
  if (typeof body.tag_id === 'string' && body.tag_id) result.tagId = body.tag_id;
  if (typeof body.main_trend_id === 'string' && body.main_trend_id) result.objectId = body.main_trend_id;
  if (typeof body.section_id === 'string' && body.section_id) result.sectionId = body.section_id;
  if (kind === 'report_created') result.parent = url.pathname.split('/')[2];
  return result;
}

export function resourceList(resource: Pick<RecoveryResource, 'kind'> & ResourceMetadata): string {
  const parent = resource.parent || '';
  const paths: Record<ResourceKind, string> = {
    device: '/edit_devices/', device_group: '/edit_devices/', alarm: '/edit_devices/',
    tag: `/edit_tags/${parent}/`, mnemonic: '/edit_mnemonics/', main_trend: '/edit_main_trends/',
    menu_item: '/edit_menu/', file_item: '/edit_file_tree/', linker: '/edit_linkers/', map: '/edit_maps/',
    map_object: `/edit_map_objects/${parent}/`, map_point: `/edit_map_points/${parent}/`, camera: '/edit_cameras/', table_tags: '/list_table_tags/',
    table_tag: `/list_table_tag/${parent}/`, section_trend: `/edit_trends/${parent}/`,
    trend: `/edit_trends/${resource.objectId || ''}/`, report: '/edit_reports/',
    report_tag: `/edit_report_tags/${parent}/`, planner: '/edit_planners/', link_tag_value: '/edit_links_tags_values/',
    options_font: '/form_options/', mark_tag: `/list_marks_tag/?section_id=&main_trend_id=${resource.objectId || ''}`,
    project: '/edit_projects/', user: '/edit_users/', group_users: '/edit_groups_users/',
    report_created: '/reports_created/',
    template: '/edit_templates/',
    alarms_critical_options: '/list_alarms_critical_options/',
  };
  return resource.kind === 'link_tag_value' ? '/edit_links/' : paths[resource.kind];
}

export function resourceSelector(resource: Pick<RecoveryResource, 'kind'> & ResourceMetadata) {
  if (['device', 'device_group', 'alarm'].includes(resource.kind)) return '.devices_tree_title[node_id]';
  if (['file_item', 'menu_item'].includes(resource.kind)) return '.devices_tree_title[item_id]';
  if (resource.kind === 'section_trend') return '[id^="table_section_id_"]';
  if (resource.kind === 'trend') return `#table_section_id_${resource.parent} tr[rec_id]`;
  if (resource.kind === 'mark_tag') return '#table_marks tr[rec_id]';
  if (resource.kind === 'options_font') return '#table_options_fonts tr[rec_id]';
  if (resource.kind === 'alarms_critical_options') return '#table_edit_critical_options tr[rec_id]';
  return '#table_option tr[rec_id]';
}

export function resourceContainer(kind: ResourceKind) {
  if (['device', 'device_group', 'alarm', 'file_item', 'menu_item'].includes(kind)) return '#main';
  if (['section_trend', 'trend'].includes(kind)) return '#header_main';
  if (kind === 'mark_tag') return '#table_marks';
  if (kind === 'options_font') return '#table_options_fonts';
  if (kind === 'alarms_critical_options') return '#table_edit_critical_options';
  return '#table_option';
}

export const cleanupOrder: ResourceKind[] = ['report_created', 'mark_tag', 'menu_item', 'planner', 'link_tag_value', 'linker',
  'map_object', 'map_point', 'map', 'camera', 'report_tag', 'report', 'trend', 'section_trend', 'main_trend',
    'mnemonic', 'table_tag', 'table_tags', 'alarm', 'alarms_critical_options', 'tag', 'device', 'device_group', 'file_item', 'options_font', 'template', 'user', 'group_users', 'project'];
