import { createHash } from 'node:crypto';
import { readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { toString } from 'mdast-util-to-string';
import type { RootContent } from 'mdast';
import type { SourceMode, WorldSource, WorldsManifest } from '../src/types.ts';
import { imageName } from '../src/asset-name.ts';

const parser = unified().use(remarkParse).use(remarkGfm);
export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif' };
const ORDER = ['人界', '西幻世界', '星星联邦', '宋世江湖'];
export type Snapshot = { revision: string; worlds: WorldSource[]; assets: Map<string, { bytes: Buffer; type: string; revision: string }> };

/** Shared allowlist and revision calculation for the local API and static build. */

const VOLUME_INDEX = '作品索引.md';
const VOLUME_GROUPS = ['作品', '档案'];
const GROUP_ORDER = ['索引', ...VOLUME_GROUPS];
type Located = { file: string; id: string; parentId?: string; group?: string };

/** Shared allowlist and revision calculation for the local API and static build. */
export async function readSnapshot(directory: string, mode: SourceMode = 'local'): Promise<Snapshot> {
  const root = await realpath(directory);
  const assets: Snapshot['assets'] = new Map();
  const entries = await readdir(root, { withFileTypes: true });
  const isDocument = (entry: { name: string; isFile: () => boolean }) => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.md');
  const tops = entries.filter(isDocument);

  // Volumes are allowlisted: only `<world>/作品索引.md` and `<world>/{作品,档案}/*.md` of an existing world, never symlinks.
  async function volumesOf(parent: string): Promise<Located[]> {
    const folder = path.join(root, parent);
    const real = await realpath(folder);
    if (path.dirname(real) !== root) return [];
    const found: Located[] = [];
    const children = await readdir(real, { withFileTypes: true });
    for (const child of children) if (isDocument(child) && child.name === VOLUME_INDEX) found.push({ file: path.join(real, child.name), id: `${parent}~${child.name.slice(0, -3)}`, parentId: parent, group: '索引' });
    for (const group of VOLUME_GROUPS) {
      if (!children.some(child => child.isDirectory() && child.name === group)) continue;
      const groupReal = await realpath(path.join(real, group));
      if (path.dirname(groupReal) !== real) continue;
      for (const child of (await readdir(groupReal, { withFileTypes: true })).filter(isDocument).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))) {
        found.push({ file: path.join(groupReal, child.name), id: `${parent}~${group}~${child.name.slice(0, -3)}`, parentId: parent, group });
      }
    }
    return found.sort((a, b) => GROUP_ORDER.indexOf(a.group!) - GROUP_ORDER.indexOf(b.group!));
  }
  const volumes = (await Promise.all(tops.filter(top => entries.some(entry => entry.isDirectory() && entry.name === top.name.slice(0, -3))).map(top => volumesOf(top.name.slice(0, -3))))).flat();
  const located: Located[] = tops.map(entry => ({ file: path.join(root, entry.name), id: entry.name.slice(0, -3) }));

  const worlds = await Promise.all([...located, ...volumes].map(async ({ file, id, parentId, group }) => {
    const resolvedDocument = await realpath(file);
    if (parentId && !resolvedDocument.startsWith(path.join(root, parentId) + path.sep)) throw new Error('World volume is outside its world folder.');
    if (!parentId && path.dirname(resolvedDocument) !== root) throw new Error('World document is outside worlds/.');
    const markdown = await readFile(resolvedDocument, 'utf8');
    const tree = parser.parse(markdown);
    const title = toString(tree.children.find(node => node.type === 'heading' && node.depth === 1) ?? { type: 'text', value: id });
    const references = new Map(tree.children.filter(node => node.type === 'definition').map(node => [node.identifier, node.url]));
    const images: { url: string; alt: string }[] = [];
    function visit(node: RootContent) {
      const url = node.type === 'image' ? node.url : node.type === 'imageReference' ? references.get(node.identifier) : undefined;
      if (url) images.push({ url, alt: 'alt' in node ? node.alt ?? '' : '' });
      if ('children' in node) node.children.forEach(child => visit(child as RootContent));
    }
    tree.children.forEach(visit);
    const maps: WorldSource['maps'] = [];
    for (const image of images) {
      const name = imageName(image.url);
      if (!name || !IMAGE_TYPES[path.extname(name).toLowerCase()]) continue;
      try {
        const resolved = await realpath(path.join(root, name));
        if (path.dirname(resolved) !== root) continue;
        let asset = assets.get(name);
        if (!asset) {
          const bytes = await readFile(resolved);
          asset = { bytes, type: IMAGE_TYPES[path.extname(name).toLowerCase()], revision: digest(bytes) };
          assets.set(name, asset);
        }
        const prefix = mode === 'local' ? '/api/assets/' : 'content/assets/';
        maps.push({ name, revision: asset.revision, url: `${prefix}${encodeURIComponent(name)}?v=${asset.revision}`, alt: image.alt });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    // Transport URLs never affect content identity. Maps are part of their world's revision.
    const revision = digest(markdown + JSON.stringify(maps.map(({ name, alt, revision }) => ({ name, alt, revision }))));
    const root_id = parentId ?? id;
    return { id, title, label: parentId ? title : id, status: root_id === '宋世江湖' ? '持续迭代' as const : '典藏' as const, ...(parentId ? { parentId, group } : {}), markdown, maps, revision };
  }));
  const rank = (world: WorldSource) => { const i = ORDER.indexOf(world.parentId ?? world.id); return i < 0 ? ORDER.length : i; };
  const position = new Map(worlds.map((world, index) => [world.id, index]));
  worlds.sort((a, b) => rank(a) - rank(b) || (a.parentId ?? a.id).localeCompare(b.parentId ?? b.id, 'zh-CN') || Number(Boolean(a.parentId)) - Number(Boolean(b.parentId)) || position.get(a.id)! - position.get(b.id)!);
  return { worlds, assets, revision: digest(worlds.map(world => `${world.id}:${world.revision}`).join('\n')) };
}

export function manifestFor(snapshot: Snapshot, mode: SourceMode): WorldsManifest {
  return { app: 'worlds-reader', mode, revision: snapshot.revision, worlds: snapshot.worlds.map(({ markdown: _markdown, ...info }) => ({
    ...info,
    source: mode === 'local' ? `/api/worlds/${encodeURIComponent(info.id)}` : `content/worlds/${encodeURIComponent(info.id)}.json?v=${info.revision}`,
  })) };
}
