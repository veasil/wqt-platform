// Stable category IDs shared by publishing, API validation and both download pages.
export const DOWNLOAD_MAX_FILE_BYTES = 256 * 1024 * 1024;
export const DOWNLOAD_CATEGORIES = Object.freeze([
  { id: 'training', name: '培训和系统操作' },
  { id: 'live', name: '现场播放物料' },
  { id: 'brand', name: '海报模板和品牌 Logo' },
  { id: 'print', name: '自印物料' },
  { id: 'purchase', name: '统一购买清单' },
  { id: 'certificates', name: '证书模板' },
]);

export function groupDownloadReleases(releases) {
  const groups = DOWNLOAD_CATEGORIES.map(category => ({ ...category, releases: [] }));
  const legacy = { id: 'legacy', name: '其他已发布资料', releases: [] };
  for (const release of releases) {
    (groups.find(group => group.id === release.category) || legacy).releases.push(release);
  }
  return legacy.releases.length ? [...groups, legacy] : groups;
}
