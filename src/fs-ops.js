import fs from 'node:fs';
import path from 'node:path';

const IGNORED = new Set(['node_modules', '.git', '.next', 'dist', 'build', '__pycache__', '.venv']);
const MAX_BYTES = 2 * 1024 * 1024;

const isOutside = (rel) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);

/** The project may be opened through a link: paths are resolved, and reported, from the folder it leads to. */
const realRootOf = (rootDir) => fs.realpathSync(path.resolve(rootDir));
const projectPath = (realRoot, target) => path.relative(realRoot, target).replace(/\\/g, '/');

/** One private subfolder or locked file must not hide the rest of the project. The requested folder itself still fails. */
function readFolder(dir, isSubfolder) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (!isSubfolder) throw err;
    return [];
  }
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

export function resolveSafePath(rootDir, targetPath = '.') {
  const realRoot = realRootOf(rootDir);
  const candidate = path.resolve(realRoot, targetPath || '.');
  const rel = path.relative(realRoot, candidate);
  if (isOutside(rel)) {
    throw new Error(`Access denied outside the project: ${targetPath}`);
  }
  // Resolve links on the nearest existing parent, not only on the target: a new file created
  // through a linked folder ("link/new.txt") would otherwise land outside the project.
  let probe = candidate;
  while (!fs.lstatSync(probe, { throwIfNoEntry: false })) probe = path.dirname(probe);
  let realRel = '..';
  try {
    realRel = path.relative(realRoot, fs.realpathSync(probe));
  } catch {
    // Dangling link: its destination cannot be checked, so it counts as outside.
  }
  if (isOutside(realRel)) {
    throw new Error(`Access denied (link leads outside the project): ${targetPath}`);
  }
  return candidate;
}

export function listDirFiles(rootDir, subPath = '.', maxDepth = 3) {
  const startDir = resolveSafePath(rootDir, subPath);
  const realRoot = realRootOf(rootDir);
  const entries = [];
  function walk(dir, depth) {
    if (depth > maxDepth || entries.length >= 400) return;
    for (const item of readFolder(dir, depth > 1)) {
      if (entries.length >= 400) break;
      if (item.isDirectory() && IGNORED.has(item.name)) continue;
      const full = path.join(dir, item.name);
      const rel = projectPath(realRoot, full);
      if (item.isDirectory()) {
        entries.push({ path: rel, type: 'dir' });
        walk(full, depth + 1);
      } else if (item.isFile()) {
        const size = fileSize(full);
        if (size !== null) entries.push({ path: rel, type: 'file', size });
      }
    }
  }
  walk(startDir, 1);
  return entries;
}

export function readDirFile(rootDir, filePath) {
  const target = resolveSafePath(rootDir, filePath);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new Error(`File not found: ${filePath}`);
  }
  const stat = fs.statSync(target);
  if (stat.size > MAX_BYTES) throw new Error('File too large (> 2 MB).');
  return {
    path: projectPath(realRootOf(rootDir), target),
    content: fs.readFileSync(target, 'utf8')
  };
}

export function writeDirFile(rootDir, filePath, content) {
  const target = resolveSafePath(rootDir, filePath);
  const text = String(content ?? '');
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new Error('Content too large (> 2 MB).');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, 'utf8');
  return {
    ok: true,
    path: projectPath(realRootOf(rootDir), target),
    bytes: Buffer.byteLength(text, 'utf8')
  };
}

export function deleteDirFile(rootDir, filePath) {
  const target = resolveSafePath(rootDir, filePath);
  const realRoot = realRootOf(rootDir);
  if (target === realRoot) throw new Error('The project root cannot be deleted.');
  if (!fs.existsSync(target)) throw new Error(`File not found: ${filePath}`);
  if (!fs.statSync(target).isFile()) throw new Error(`Only files can be deleted: ${filePath}`);
  fs.unlinkSync(target);
  return { ok: true, deleted: projectPath(realRoot, target) };
}

export function searchDirFiles(rootDir, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) throw new Error('The search query is empty.');
  const matches = [];
  const realRoot = realRootOf(rootDir);
  function walk(dir) {
    if (matches.length >= 80) return;
    for (const item of readFolder(dir, dir !== realRoot)) {
      if (matches.length >= 80) break;
      if (item.isDirectory() && IGNORED.has(item.name)) continue;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile()) {
        const size = fileSize(full);
        if (size === null || size > 512 * 1024) continue;
        let text;
        try {
          text = fs.readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        if (text.includes('\u0000')) continue;
        const rel = projectPath(realRoot, full);
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(q)) {
            matches.push({ path: rel, line: i + 1, text: lines[i].trim().slice(0, 200) });
            if (matches.length >= 80) break;
          }
        }
      }
    }
  }
  walk(realRoot);
  return { query, count: matches.length, matches };
}
