export function folderAncestors(folders, id) {
  const ancestors = [];
  while (id && !ancestors.some(folder => folder.id === id)) {
    const folder = folders.get(id);
    if (!folder) break;
    ancestors.push(folder);
    id = folder.parentId;
  }
  return ancestors;
}

export function visibleCampaignFolders(folders = [], sheets, isSeaMaster) {
  if (isSeaMaster) return folders;
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const visible = new Set();
  for (const sheet of sheets) {
    for (const folder of folderAncestors(byId, sheet.folderId)) visible.add(folder.id);
  }
  return folders.filter(folder => visible.has(folder.id));
}

export function compareRosterSheets(left, right) {
  return (left.rosterOrder ?? Infinity) - (right.rosterOrder ?? Infinity)
    || left.name.localeCompare(right.name)
    || left.id.localeCompare(right.id);
}
