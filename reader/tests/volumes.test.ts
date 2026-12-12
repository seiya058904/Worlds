import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { parseWorld, resolveDocumentLink, searchWorlds } from '../src/content.ts';
import { MarkdownBody } from '../src/components/MarkdownBody.tsx';
import { readSnapshot } from '../server/worlds-snapshot.ts';
import type { WorldSource } from '../src/types.ts';

async function volumes(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(path.join(tmpdir(), 'worlds-volumes-'));
  const files: string[] = [], folders: string[] = [];
  const dir = async (name: string) => { await mkdir(path.join(directory, name), { recursive: true }); folders.unshift(path.join(directory, name)); };
  const write = async (name: string, value: string) => { files.push(path.join(directory, name)); await writeFile(path.join(directory, name), value); };
  t.after(async () => { for (const file of files) await unlink(file).catch(() => undefined); for (const folder of folders) await rmdir(folder).catch(() => undefined); await rmdir(directory); });
  await dir('甲'); await dir('甲/作品'); await dir('甲/档案'); await dir('甲/其他'); await dir('孤儿');
  await write('甲.md', '# 甲\n\n## 入口\n[索引](甲/作品索引.md)\n');
  await write('乙.md', '# 乙\n\n正文\n');
  await write('甲/作品索引.md', '# 索引\n\n[回主稿](../甲.md)\n');
  await write('甲/作品/长篇.md', '# 长篇\n\n## 第一章\n独有关键词蓝鲸。\n\n[档案](../档案/卷宗.md#第二节)\n');
  await write('甲/档案/卷宗.md', '# 卷宗\n\n## 第二节\n正文\n');
  await write('甲/其他/不得公开.md', '# 不公开\n');
  await write('甲/.隐藏.md', '# hidden\n');
  await write('孤儿/不属于任何世界.md', '# 孤儿\n');
  return directory;
}

test('受控扫描：仅收录世界同名目录下的索引、作品与档案，且不显示为独立世界', async t => {
  const directory = await volumes(t);
  const snapshot = await readSnapshot(directory, 'online');
  assert.deepEqual(snapshot.worlds.map(world => world.id), ['甲', '甲~作品索引', '甲~作品~长篇', '甲~档案~卷宗', '乙']);
  assert.deepEqual(snapshot.worlds.filter(world => world.parentId).map(world => [world.parentId, world.group, world.label]), [['甲', '索引', '索引'], ['甲', '作品', '长篇'], ['甲', '档案', '卷宗']]);
  assert.equal(snapshot.worlds.find(world => world.id === '甲')!.parentId, undefined);
});

test('符号链接目录不会被当作分卷发布', async t => {
  const directory = await volumes(t);
  const outside = await mkdtemp(path.join(tmpdir(), 'worlds-outside-'));
  const secret = path.join(outside, '秘密.md');
  await writeFile(secret, '# 秘密');
  const link = path.join(directory, '乙');
  let linked = true;
  try { await symlink(outside, link, 'junction'); } catch { linked = false; }
  try {
    const ids = (await readSnapshot(directory, 'online')).worlds.map(world => world.id);
    assert.ok(!ids.some(id => id.includes('秘密')));
  } finally {
    if (linked) await rmdir(link).catch(() => unlink(link));
    await unlink(secret); await rmdir(outside);
  }
});

function parsed(id: string, markdown = '# 标题\n\n## 节\n') {
  const source: WorldSource = { id, title: id, label: id, markdown, revision: 'r', status: '典藏', maps: [], ...(id.includes('~') ? { parentId: id.split('~')[0] } : {}) };
  return parseWorld(source);
}

test('相对Markdown链接按文档位置解析，越界或外部地址不解析', () => {
  const worlds = ['甲', '甲~作品索引', '甲~作品~长篇', '甲~档案~卷宗'].map(id => parsed(id));
  assert.equal(resolveDocumentLink('甲', '甲/作品索引.md', worlds)?.world.id, '甲~作品索引');
  assert.equal(resolveDocumentLink('甲~作品索引', '../甲.md', worlds)?.world.id, '甲');
  assert.equal(resolveDocumentLink('甲~作品~长篇', '../../甲.md', worlds)?.world.id, '甲');
  const hit = resolveDocumentLink('甲~作品~长篇', '../档案/%E5%8D%B7%E5%AE%97.md#第二节', worlds);
  assert.equal(hit?.world.id, '甲~档案~卷宗');
  assert.equal(hit?.anchor, '第二节');
  assert.equal(resolveDocumentLink('甲', '../../etc.md', worlds), undefined);
  assert.equal(resolveDocumentLink('甲', 'https://example.com/a.md', worlds), undefined);
  assert.equal(resolveDocumentLink('甲', '不存在.md', worlds), undefined);
});

test('搜索覆盖分卷，渲染的相对文档链接可点击，未知相对链接保持纯文本', () => {
  const volume = parsed('甲~作品~长篇', '# 长篇\n\n## 章\n独有关键词蓝鲸。\n');
  assert.equal(searchWorlds([parsed('甲'), volume], '蓝鲸')[0].worldId, '甲~作品~长篇');
  const world = parsed('甲', '# 甲\n\n[索引](甲/作品索引.md) [图](x.txt)\n');
  const html = renderToStaticMarkup(createElement(MarkdownBody, { world, chapter: world.chapters[0], onMap() {}, onAnchor() {}, onLink() {} }));
  assert.match(html, /<a [^>]*href="[^"]*\.md"[^>]*>索引<\/a>/);
  assert.match(html, /<span>图<\/span>/);
});