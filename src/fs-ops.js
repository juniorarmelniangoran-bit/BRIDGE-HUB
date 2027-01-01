import fs from 'node:fs';
import path from 'node:path';

const IGNORED = new Set(['node_modules', '.git', '.next', 'dist', 'build', '__pycache__', '.venv']);
const MAX_BYTES = 2 * 1024 * 1024;

export function resolveSafePath(rootDir, targetPath = '.') {
  const realRoot = fs.realpathSync(path.resolve(rootDir));
  const candidate = path.resolve(realRoot, targetPath || '.');
  const rel = path.relative(realRoot, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Accès refusé hors du projet : ${targetPath}`);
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
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error(`Accès refusé (lien symbolique hors projet) : ${targetPath}`);
  }
  return candidate;
}

export function listDirFiles(rootDir, subPath = '.', maxDepth = 3) {
  const startDir = resolveSafePath(rootDir, subPath);
  const entries = [];
  function walk(dir, depth) {
    if (depth > maxDepth || entries.length >= 400) return;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entries.length >= 400) break;
      if (item.isDirectory() && IGNORED.has(item.name)) continue;
      const full = path.join(dir, item.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (item.isDirectory()) {
        entries.push({ path: rel, type: 'dir' });
        walk(full, depth + 1);
      } else if (item.isFile()) {
        entries.push({ path: rel, type: 'file', size: fs.statSync(full).size });
      }
    }
  }
  walk(startDir, 1);
  return entries;
}

export function readDirFile(rootDir, filePath) {
  const target = resolveSafePath(rootDir, filePath);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new Error(`Fichier introuvable : ${filePath}`);
  }
  const stat = fs.statSync(target);
  if (stat.size > MAX_BYTES) throw new Error('Fichier trop volumineux (> 2 Mo).');
  return {
    path: path.relative(rootDir, target).replace(/\\/g, '/'),
    content: fs.readFileSync(target, 'utf8')
  };
}

export function writeDirFile(rootDir, filePath, content) {
  const target = resolveSafePath(rootDir, filePath);
  const text = String(content ?? '');
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new Error('Contenu trop volumineux (> 2 Mo).');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, 'utf8');
  return {
    ok: true,
    path: path.relative(rootDir, target).replace(/\\/g, '/'),
    bytes: Buffer.byteLength(text, 'utf8')
  };
}

export function deleteDirFile(rootDir, filePath) {
  const target = resolveSafePath(rootDir, filePath);
  const realRoot = fs.realpathSync(path.resolve(rootDir));
  if (target === realRoot) throw new Error('Impossible de supprimer la racine du projet.');
  if (!fs.existsSync(target)) throw new Error(`Fichier introuvable : ${filePath}`);
  if (!fs.statSync(target).isFile()) throw new Error(`Seuls les fichiers peuvent être supprimés : ${filePath}`);
  fs.unlinkSync(target);
  return { ok: true, deleted: path.relative(rootDir, target).replace(/\\/g, '/') };
}

export function searchDirFiles(rootDir, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) throw new Error('Requête de recherche vide.');
  const matches = [];
  function walk(dir) {
    if (matches.length >= 80) return;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (matches.length >= 80) break;
      if (item.isDirectory() && IGNORED.has(item.name)) continue;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile()) {
        if (fs.statSync(full).size > 512 * 1024) continue;
        let text;
        try {
          text = fs.readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        if (text.includes('\u0000')) continue;
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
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
  walk(fs.realpathSync(path.resolve(rootDir)));
  return { query, count: matches.length, matches };
}
