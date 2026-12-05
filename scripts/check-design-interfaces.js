#!/usr/bin/env node
//
// scripts/check-design-interfaces.js — issue #57.
//
// For each package, every symbol exported from `<pkg>/src/index.ts` must
// appear in that package's design interface section, and every symbol that
// section lists must still be exported. Both directions matter: the first
// catches a new export nobody documented; the second catches a design
// record describing something that no longer exists, which is what
// silently turns a design record into fiction (see issue #56 — the whole
// point of that effort is that a reviewer can approve the design record
// *instead of* reading the code, so a stale record is a false attestation,
// not a nuisance).
//
// This is deliberately diff-free: it reads five files and five documents
// and does not touch node_modules, so it runs in seconds as its own CI job,
// separate from "Build and test" (see .github/workflows/ci.yml).
//
// The marker, the authoring format inside it, the warn-vs-fail policy, and
// the opt-out below are all documented in CLAUDE.md under "Design interface
// sections" — six package-specific issues (#58-#63) author against that
// doc, so it is the source of truth, not this comment.
'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');

// The fence that marks a design document's interface section. An HTML
// comment rather than a heading: a heading is easy to rename or re-level by
// accident during an edit, and this check has to find the section by exact
// text, not by structure.
const INTERFACE_START = '<!-- interfaces:start -->';
const INTERFACE_END = '<!-- interfaces:end -->';

// Packages whose export surface is not a consumer-facing contract in the
// sense this check cares about. One list, commented, in one obvious place —
// not scattered conditionals through the logic below. Both entries come
// straight from issue #57; if a reason stops applying, the fix is to
// shrink this list, not to weaken the check for everyone.
//
//   heartland-webhooks-infrastructure — CDK constructs and deploy-time
//     glue. Nothing else in this repo imports its published entrypoint
//     (nothing in this repo is deployed — see CLAUDE.md), so there is no
//     consumer for a stale export to mislead.
//   heartland-webhooks-integration-tests — a test harness, not a library
//     (see the doc comment on its own src/index.ts). It is also a genuine
//     instance of the "index.ts stops being a flat re-export list" case:
//     its index is `export * from './x'` wildcards, which this script's
//     regex parser cannot enumerate without guessing — exactly the
//     situation the parser is supposed to fail loudly on rather than
//     silently under-report. Opting it out here is that deliberate choice,
//     not an oversight.
const OPTED_OUT_PACKAGES = new Set([
  'heartland-webhooks-infrastructure',
  'heartland-webhooks-integration-tests',
]);

function listPackages() {
  return fs
    .readdirSync(REPO_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(REPO_ROOT, name, 'src', 'index.ts')))
    .sort();
}

function stripComments(source) {
  // Block comments first, then line comments. Good enough for this repo's
  // index.ts files, which contain no string literal with "//" in it.
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

// Parses the flat `export { A, B } from '...';` list every package's
// src/index.ts is today. Returns the exported symbol names. Throws if the
// file contains any `export` the regex below did not consume — that is the
// "index.ts stopped being this simple" case the issue calls out, and
// guessing at it is worse than refusing.
function parseIndexExports(pkg, source) {
  const stripped = stripComments(source);
  const exportPattern = /export\s*\{([\s\S]*?)\}\s*from\s*['"][^'"]+['"]\s*;/g;

  const symbols = [];
  let lastIndex = 0;
  let unmatched = '';
  let match;
  while ((match = exportPattern.exec(stripped)) !== null) {
    unmatched += stripped.slice(lastIndex, match.index);
    lastIndex = exportPattern.lastIndex;

    for (const raw of match[1].split(',')) {
      const token = raw.trim();
      if (token.length === 0) continue;
      // `export { Foo as Bar }` re-exports under the local name a consumer
      // actually imports; no current index.ts does this, but handle it
      // rather than silently recording the wrong name if one ever does.
      const aliased = token.match(/^\S+\s+as\s+(\S+)$/);
      symbols.push(aliased ? aliased[1] : token);
    }
  }
  unmatched += stripped.slice(lastIndex);

  if (/\bexport\b/.test(unmatched)) {
    throw new Error(
      `${pkg}/src/index.ts contains an export form this script does not parse ` +
        `(it only understands \`export { A, B } from '...';\`). Fix the index, ` +
        `teach parseIndexExports() in scripts/check-design-interfaces.js on ` +
        `purpose, or — if the exports genuinely are not a consumer-facing ` +
        `contract — add "${pkg}" to OPTED_OUT_PACKAGES in that same script. ` +
        `Do not let this check guess.`
    );
  }

  return [...new Set(symbols)];
}

function findMarkdownFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...findMarkdownFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.md')) results.push(full);
  }
  return results;
}

// Looks across every markdown file under <pkg>/design/ for the fence (the
// task that writes a package's first interface section gets to pick which
// file, e.g. design/README.md — this check does not prescribe one) and
// extracts the symbols it documents. Returns null if no package design
// file has the fence yet: the caller treats that as "warn", not "fail".
function findInterfaceSection(pkg) {
  const designDir = path.join(REPO_ROOT, pkg, 'design');
  const files = fs.existsSync(designDir) ? findMarkdownFiles(designDir) : [];

  const withFence = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes(INTERFACE_START)) withFence.push({ file, text });
  }

  if (withFence.length === 0) return null;
  if (withFence.length > 1) {
    const names = withFence.map((w) => path.relative(REPO_ROOT, w.file)).join(', ');
    throw new Error(
      `${pkg} has ${INTERFACE_START} in more than one design file (${names}) — ` +
        `keep exactly one interface section per package.`
    );
  }

  const { file, text } = withFence[0];
  const startIdx = text.indexOf(INTERFACE_START);
  const endIdx = text.indexOf(INTERFACE_END, startIdx);
  if (endIdx === -1) {
    throw new Error(
      `${path.relative(REPO_ROOT, file)} has ${INTERFACE_START} with no matching ` +
        `${INTERFACE_END} — close the fence.`
    );
  }

  const body = text.slice(startIdx + INTERFACE_START.length, endIdx);
  return { file: path.relative(REPO_ROOT, file), symbols: extractDocumentedSymbols(body) };
}

// Pulls the documented symbol names out of an interface section's raw text.
// Split out from findInterfaceSection() so it can be exercised directly in
// tests, independent of the filesystem. Two accepted forms, combined into
// one deduplicated list (see CLAUDE.md, "Design interface sections"):
//
//   1. Primary: a fenced ```ts block containing real declarations, e.g.
//      `interface Foo { ... }` or `function bar(x: X): Y;`. Anchoring on
//      the declaration keyword at the start of the line — rather than
//      matching any identifier in the block — is what keeps a *referenced*
//      type from being mistaken for a *documented* one. In
//      `class Foo implements Bar`, only `Foo` is extracted: `Bar` is a type
//      the declaration mentions, not one this block declares, and counting
//      it would make the check pass a symbol the package does not export —
//      exactly the false pass this check exists to prevent. Likewise
//      `function f(x: X): Y` extracts only `f`; `X` and `Y` are referenced
//      types, not declarations. Only ```ts fences count — a declaration
//      sitting in a fenced block of another language, or no fence at all,
//      is not this convention and is not extracted.
//   2. Accepted shorthand, retained for records still written this way: a
//      markdown bullet whose first inline-code span is the symbol name,
//      e.g. `- \`Foo\` — what it is`. Requiring the backtick span to lead a
//      bullet — rather than matching any backtick-quoted word in the
//      section's prose — keeps a sentence that happens to mention another
//      `Identifier` from being misread as a documented export.
function extractDocumentedSymbols(body) {
  const symbols = [];

  const fencePattern = /```ts\b[^\n]*\n([\s\S]*?)```/g;
  const declPattern =
    /^\s*(?:export\s+)?(?:interface|type|class|function|const|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
  let fenceMatch;
  while ((fenceMatch = fencePattern.exec(body)) !== null) {
    const code = fenceMatch[1];
    let m;
    while ((m = declPattern.exec(code)) !== null) symbols.push(m[1]);
  }

  const bulletPattern = /^\s*[-*]\s*`([A-Za-z_$][A-Za-z0-9_$]*)`/gm;
  let m;
  while ((m = bulletPattern.exec(body)) !== null) symbols.push(m[1]);

  return [...new Set(symbols)];
}

function main() {
  const packages = listPackages();
  const failures = [];
  const warnings = [];
  const passes = [];
  const skipped = [];

  for (const pkg of packages) {
    if (OPTED_OUT_PACKAGES.has(pkg)) {
      skipped.push(pkg);
      continue;
    }

    const indexPath = path.join(REPO_ROOT, pkg, 'src', 'index.ts');
    const source = fs.readFileSync(indexPath, 'utf8');

    let exported;
    try {
      exported = parseIndexExports(pkg, source);
    } catch (err) {
      failures.push(err.message);
      continue;
    }

    let section;
    try {
      section = findInterfaceSection(pkg);
    } catch (err) {
      failures.push(err.message);
      continue;
    }

    if (section === null) {
      warnings.push(
        `${pkg} has no design interface section yet (no ${INTERFACE_START} fence ` +
          `under ${pkg}/design/) — not enforced until that package's own issue adds ` +
          `one. Currently exports: ${exported.join(', ') || '(none)'}.`
      );
      continue;
    }

    const exportedSet = new Set(exported);
    const documentedSet = new Set(section.symbols);

    const undocumented = exported.filter((s) => !documentedSet.has(s));
    const stale = section.symbols.filter((s) => !exportedSet.has(s));

    for (const sym of undocumented) {
      failures.push(
        `${pkg} exports \`${sym}\` but its design interface section (${section.file}) ` +
          `does not list it — add it to ${section.file}.`
      );
    }
    for (const sym of stale) {
      failures.push(
        `${section.file} lists \`${sym}\` in ${pkg}'s design interface section but ` +
          `it is not exported from ${pkg}/src/index.ts — remove it from ${section.file} ` +
          `or restore the export.`
      );
    }

    if (undocumented.length === 0 && stale.length === 0) {
      passes.push(`${pkg} (${exported.length} exports, checked against ${section.file})`);
    }
  }

  if (skipped.length > 0) {
    console.log(`Skipped (opted out): ${skipped.join(', ')}`);
  }
  if (passes.length > 0) {
    for (const p of passes) console.log(`PASS  ${p}`);
  }
  if (warnings.length > 0) {
    for (const w of warnings) console.log(`WARN  ${w}`);
  }

  if (failures.length > 0) {
    console.error('');
    console.error(`${failures.length} design interface mismatch(es):`);
    for (const f of failures) console.error(`FAIL  ${f}`);
    process.exit(1);
  }

  console.log('');
  console.log('Design interface check passed.');
}

// `require.main` guard so the extraction logic can be unit tested (see
// scripts/check-design-interfaces.test.js) without running the full CLI,
// which reads the whole repo tree and calls process.exit().
if (require.main === module) {
  main();
}

module.exports = { extractDocumentedSymbols };
