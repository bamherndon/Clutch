#!/usr/bin/env node
//
// scripts/check-design-interfaces.test.js
//
// Unit tests for extractDocumentedSymbols(), the part of
// check-design-interfaces.js that reads a design record's interface
// section and decides which symbols it documents. No framework — this
// repo keeps the design-interfaces check diff-free (no install, no
// node_modules, see the CLAUDE.md section it implements), and a test for
// it should keep the same property: `node scripts/check-design-interfaces.test.js`
// runs it directly.
//
// This exists because of a real incident: three design-record PRs
// (#67, #69, #70) were blocked when the checker only understood markdown
// bullets and every one of them documented real TypeScript signatures
// instead. The regression that matters most going forward is the one that
// motivated anchoring on the declaration keyword in the first place — see
// "implements and return types are referenced, not declared" below.
'use strict';

const assert = require('assert');
const { extractDocumentedSymbols } = require('./check-design-interfaces');

let failed = 0;
let passed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(`      ${err.message}`);
  }
}

test('extracts an interface declaration from a ts fence', () => {
  const body = '```ts\ninterface Foo {\n  x: number;\n}\n```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['Foo']);
});

test('extracts a type alias declaration', () => {
  const body = '```ts\ntype Foo = string | number;\n```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['Foo']);
});

test('extracts a class declaration with no implements clause', () => {
  const body = '```ts\nclass Foo {\n  bar(): void;\n}\n```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['Foo']);
});

test('extracts a function declaration, including one spanning multiple lines', () => {
  const body =
    '```ts\n' +
    'function createThing(\n' +
    '  options: ThingOptions\n' +
    '): Thing;\n' +
    '```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['createThing']);
});

test('extracts a const declaration whether or not it is exported', () => {
  const body = '```ts\nconst FOO: Bar;\nexport const BAZ = 1;\n```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['FOO', 'BAZ']);
});

test('extracts an exported type alias', () => {
  const body = "```ts\nexport type X = 'a' | 'b';\n```";
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['X']);
});

test('extracts an enum declaration', () => {
  const body = '```ts\nenum Color { Red, Green, Blue }\n```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['Color']);
});

test('dedupes overloads declaring the same function name twice', () => {
  const body =
    '```ts\n' +
    'function parse(input: string): Foo;\n' +
    'function parse(input: Buffer): Foo;\n' +
    '```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['parse']);
});

// The regression that must not recur: a class documented with an
// `implements` clause must document only the class itself. The interface
// it implements is the *other* package's export (core's, in the real
// case — heartland-webhooks-logging-handler's LoggingTransactionHandler
// implements core's TransactionHandler) — never this package's own, and
// extracting it as "documented" would make the check pass a symbol this
// package does not export, exactly the false pass the check exists to
// prevent.
test('implements clause: only the class itself is extracted, not the interface it implements', () => {
  const body = '```ts\nclass LoggingTransactionHandler implements TransactionHandler {\n  readonly name: string;\n}\n```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['LoggingTransactionHandler']);
});

// Same shape, different syntax: a return type (or a parameter type) is
// referenced, not declared, and must not be extracted either.
test('return type and parameter type are referenced, not declared', () => {
  const body = '```ts\nfunction buildQueueMessage(input: QueueMessageInput): QueueMessage;\n```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['buildQueueMessage']);
});

test('a declaration inside a non-ts fenced block does not count', () => {
  const body = '```js\ninterface Foo {}\n```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), []);
});

test('a declaration with no fence at all does not count', () => {
  const body = 'interface Foo {}';
  assert.deepStrictEqual(extractDocumentedSymbols(body), []);
});

test('the bullet shorthand is still accepted alongside ts fences', () => {
  const body = '- `Foo` — one line on what it is.\n* `Bar` — another.\n';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['Foo', 'Bar']);
});

test('a bulleted identifier and a ts-fenced declaration both count, deduplicated', () => {
  const body = '- `Foo` — documented twice, once as shorthand.\n\n```ts\ninterface Foo { x: number }\n```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['Foo']);
});

test('prose mentioning another identifier in backticks outside a bullet or fence is not extracted', () => {
  const body =
    'Everything else this package needs — `TenantConfig`, `Logger` — is a seam ' +
    'core already defines.\n\n```ts\nclass Foo {}\n```';
  assert.deepStrictEqual(extractDocumentedSymbols(body), ['Foo']);
});

console.log('');
console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
