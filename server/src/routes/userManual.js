// User Manual — serves the repo docs/ markdown files as in-app help.
// Mirrors the .NET UserManual page (resources/js/pages/UserManual.jsx),
// which bundles the same docs/ tree (en/, ur/, customer/) via import.meta.glob.
// Here the docs live in the repo-root docs/ folder and are served over the API
// as RAW MARKDOWN; the frontend renders it with its built-in MarkdownView
// (no new npm dependency — the frontend has no markdown renderer installed).
// Auth: behind authMiddleware like the rest of the app, but with NO permission
// gate — the manual is help content every logged-in staff member may read.
const express = require('express');
const fs = require('fs');
const path = require('path');
const { authMiddleware } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

// Repo-root docs/ — server/src/routes -> ../../../docs
const DOCS_ROOT = path.resolve(__dirname, '..', '..', '..', 'docs');

const LANGS = ['en', 'ur', 'customer'];

function extractTitle(markdown, fallback) {
  const match = String(markdown || '').match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : fallback;
}

// Same classification as the .NET page: modules / workflows / training,
// everything else (README files, customer guides) is "guides".
function classifyDoc(relPath) {
  if (relPath.includes('/modules/')) return 'modules';
  if (relPath.includes('/workflows/')) return 'workflows';
  if (relPath.includes('/training/')) return 'training';
  return 'guides';
}

// Language of a doc by its path: ur/ or customer/ur/ is Urdu, the rest English.
function docLanguage(relPath) {
  return relPath.startsWith('ur/') || relPath.startsWith('customer/ur/') ? 'ur' : 'en';
}

// Recursively collect every .md file under docs/, relative posix paths.
function collectDocs(dir, base) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectDocs(full, base));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out.sort();
}

// GET /api/docs — list every doc: language, section, title, path (+ group).
// Titles are read from the first "# " heading, falling back to the filename.
router.get('/docs', (req, res, next) => {
  try {
    const docs = collectDocs(DOCS_ROOT, DOCS_ROOT)
      .filter((rel) => LANGS.some((prefix) => rel.startsWith(`${prefix}/`)))
      .map((rel) => {
      let title = rel.split('/').pop().replace(/\.md$/i, '');
      try {
        const head = fs.readFileSync(path.join(DOCS_ROOT, rel), 'utf8').slice(0, 4096);
        title = extractTitle(head, title);
      } catch { /* keep filename fallback */ }
      return {
        language: docLanguage(rel),
        section: classifyDoc(rel),
        group: rel.startsWith('customer/') ? 'customer' : 'main',
        title,
        path: rel,
      };
    });
    docs.sort((a, b) => a.title.localeCompare(b.title));
    res.json({ docs, count: docs.length });
  } catch (e) { next(e); }
});

// GET /api/docs/:lang/* — raw markdown for one doc, e.g.
//   /api/docs/en/modules/products.md
//   /api/docs/ur/training/02-cashiers.md
//   /api/docs/customer/en/FAQ.md
// :lang is en, ur, or customer (customer docs are customer/en|ur/...).
// Path guard: the resolved file must stay under docs/ and be a .md file —
// any ".." traversal, absolute path, or non-markdown request is rejected
// with 400/404 and never returns server source.
router.get('/docs/:lang/*', (req, res, next) => {
  try {
    const lang = req.params.lang;
    const rest = req.params[0] || '';
    if (!LANGS.includes(lang) || !rest) {
      return res.status(404).json({ message: 'Document not found' });
    }
    const rel = `${lang}/${rest}`;
    const resolved = path.resolve(DOCS_ROOT, rel);
    // Must stay inside docs/ (blocks ".." traversal) and be a .md file.
    if (!resolved.startsWith(DOCS_ROOT + path.sep) || !resolved.toLowerCase().endsWith('.md')) {
      return res.status(404).json({ message: 'Document not found' });
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return res.status(404).json({ message: 'Document not found' });
    }
    const content = fs.readFileSync(resolved, 'utf8');
    res.json({
      language: docLanguage(rel),
      section: classifyDoc(rel),
      group: rel.startsWith('customer/') ? 'customer' : 'main',
      title: extractTitle(content, rel.split('/').pop().replace(/\.md$/i, '')),
      path: rel,
      content,
    });
  } catch (e) { next(e); }
});

module.exports = router;
