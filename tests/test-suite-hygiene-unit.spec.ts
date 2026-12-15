import { test, expect } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

/**
 * Guards the suite against copy-pasted tests.
 *
 * Two tests "run the same code" when their bodies match token for token and so
 * do the setup hooks they inherit (`beforeAll`, `beforeEach` and `test.use` in
 * every enclosing describe, plus the file's top level). Comments and whitespace
 * are ignored. Titles are not compared: the same title under a different setup
 * is a different test (`page renders with an h1` on two pages), and a duplicate
 * under a fresh title is exactly what this is for.
 *
 * This only catches the mechanical case. Two tests that assert one behavior
 * through different code (a different variable name, a different fixture
 * path) pass it. The "One owner per behavior" rules in CLAUDE.md cover those.
 */

const TESTS_DIR = import.meta.dirname;
const HOOKS = new Set(['beforeAll', 'beforeEach', 'use']);

interface FoundTest {
  location: string;
  title: string;
  /** Setup and body, as a token stream. */
  code: string;
}

/** The token stream of a node, with comments and whitespace dropped. */
function tokens(node: ts.Node, sf: ts.SourceFile): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, node.getText(sf));
  const out: string[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    out.push(scanner.getTokenText());
  }
  return out.join(' ');
}

/** `test(...)`, `test.only(...)`, `test.describe(...)`, `test.beforeAll(...)`: the part after `test`. */
function testCallKind(node: ts.Node): string | null {
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  if (ts.isIdentifier(callee) && callee.text === 'test') return 'test';
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'test') {
    return callee.name.text;
  }
  // test.describe.serial / .parallel / .only / .skip / .fixme are describe scopes too.
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isPropertyAccessExpression(callee.expression) &&
    ts.isIdentifier(callee.expression.expression) &&
    callee.expression.expression.text === 'test' &&
    callee.expression.name.text === 'describe' &&
    callee.name.text !== 'configure'
  ) {
    return 'describe';
  }
  return null;
}

/** The hook calls directly inside a block (a file, or a describe callback). */
function hooksIn(statements: ts.NodeArray<ts.Statement>, sf: ts.SourceFile): string[] {
  return statements
    .filter((s): s is ts.ExpressionStatement => ts.isExpressionStatement(s))
    .filter((s) => HOOKS.has(testCallKind(s.expression) ?? ''))
    .map((s) => tokens(s, sf));
}

export function collectTests(fileName: string, source: string): FoundTest[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: FoundTest[] = [];

  const visit = (node: ts.Node, setup: string[]) => {
    const kind = testCallKind(node);
    if (kind && ts.isCallExpression(node)) {
      const fn = node.arguments[node.arguments.length - 1];
      const isFn = fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn));

      if ((kind === 'test' || kind === 'only') && isFn && node.arguments.length >= 2) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        found.push({
          location: `${fileName}:${line}`,
          title: node.arguments[0]!.getText(sf),
          code: [...setup, tokens(fn.body, sf)].join('\n'),
        });
        return;
      }

      if (kind === 'describe' && isFn && ts.isBlock(fn.body)) {
        const inner = [...setup, ...hooksIn(fn.body.statements, sf)];
        fn.body.statements.forEach((s) => visit(s, inner));
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, setup));
  };

  const fileSetup = hooksIn(sf.statements, sf);
  sf.statements.forEach((s) => visit(s, fileSetup));
  return found;
}

/** Groups of two or more tests that run the same code. */
export function findDuplicates(tests: FoundTest[]): FoundTest[][] {
  const byCode = new Map<string, FoundTest[]>();
  for (const t of tests) byCode.set(t.code, [...(byCode.get(t.code) ?? []), t]);
  return [...byCode.values()].filter((group) => group.length > 1);
}

function collectSuite(): FoundTest[] {
  return readdirSync(TESTS_DIR)
    .filter((f) => f.endsWith('.spec.ts'))
    .flatMap((f) => collectTests(f, readFileSync(join(TESTS_DIR, f), 'utf8')));
}

test.describe('test suite hygiene', () => {
  test('no two tests run the same code', () => {
    const suite = collectSuite();
    // A parser that found nothing would pass vacuously.
    expect(suite.length).toBeGreaterThan(400);

    const report = findDuplicates(suite)
      .map((group) => group.map((t) => `  ${t.location}  ${t.title}`).join('\n'))
      .join('\n\n');
    expect(
      report,
      `These tests run identical code. Delete the copy, or merge them into one test that owns the behavior:\n\n${report}\n`
    ).toBe('');
  });

  test('the detector sees through comments, whitespace and titles', () => {
    const a = collectTests(
      'a.spec.ts',
      `test.describe('x', () => {
         test.beforeEach(async ({ page }) => { await page.goto('/'); });
         test('one', async ({ page }) => { expect(1).toBe(1); });
       });`
    );
    const b = collectTests(
      'b.spec.ts',
      `test.describe('y', () => {
         // same setup, reformatted
         test.beforeEach(async ({ page }) => {
           await page.goto('/');
         });
         test('another name', async ({ page }) => {
           expect(1).toBe(1); // same body
         });
       });`
    );
    expect(findDuplicates([...a, ...b])).toHaveLength(1);
  });

  test('the same body under a different setup is not a duplicate', () => {
    const tests = collectTests(
      'c.spec.ts',
      `test.describe('travel', () => {
         test.beforeAll(async () => { await page.goto('/nyc/travel'); });
         test('has an h1', async () => { await expect(page.locator('h1')).toBeVisible(); });
       });
       test.describe('couple', () => {
         test.beforeAll(async () => { await page.goto('/couple'); });
         test('has an h1', async () => { await expect(page.locator('h1')).toBeVisible(); });
       });`
    );
    expect(tests).toHaveLength(2);
    expect(findDuplicates(tests)).toEqual([]);
  });

  test('describe modifiers (.serial, .parallel) still scope their setup', () => {
    const tests = collectTests(
      'e.spec.ts',
      `test.describe.serial('travel', () => {
         test.beforeAll(async () => { await page.goto('/nyc/travel'); });
         test('has an h1', async () => { await expect(page.locator('h1')).toBeVisible(); });
       });
       test.describe.parallel('couple', () => {
         test.beforeAll(async () => { await page.goto('/couple'); });
         test('has an h1', async () => { await expect(page.locator('h1')).toBeVisible(); });
       });`
    );
    expect(tests).toHaveLength(2);
    expect(findDuplicates(tests)).toEqual([]);
  });

  test('a parametrized test is one test, not a duplicate of itself', () => {
    const tests = collectTests(
      'd.spec.ts',
      `for (const path of ['/a', '/b']) {
         test(path, async ({ page }) => { await page.goto(path); });
       }`
    );
    expect(tests).toHaveLength(1);
  });
});
