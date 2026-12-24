import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { textOf } from './text-length.js';

const EMOJI = '\u{1F600}';

describe('textOf', () => {
  it('counts as the pages do: an emoji is two characters', () => {
    const password = textOf(8);
    expect(password.safeParse(EMOJI.repeat(4)).success).toBe(true);
    expect(password.safeParse(EMOJI.repeat(3) + 'a').success).toBe(false);
    const name = textOf(1, 100);
    expect(name.safeParse(EMOJI.repeat(50)).success).toBe(true);
    expect(name.safeParse(EMOJI.repeat(50) + 'a').success).toBe(false);
  });

  it('holds both ends, and refuses anything that is not text', () => {
    const name = textOf(1, 3);
    for (const ok of ['a', 'abc']) expect(name.safeParse(ok).success, ok).toBe(true);
    for (const bad of ['', 'abcd', undefined, null, 12, ['a']]) expect(name.safeParse(bad).success, String(bad)).toBe(false);
  });

  it('says what is allowed', () => {
    expect(textOf(1, 3).safeParse('abcd').error?.issues[0].message).toBe('Must be 1 to 3 characters');
    expect(textOf(8).safeParse('a').error?.issues[0].message).toBe('Must be at least 8 characters');
  });
});

/** Chains such as z.string().min(8) that count text the way zod does. */
function zodLengthChecks(code: string): string[] {
  const file = ts.createSourceFile('x.ts', code, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const names: string[] = [];
      let at: ts.Expression = node;
      while (ts.isCallExpression(at) || ts.isPropertyAccessExpression(at)) {
        if (ts.isPropertyAccessExpression(at)) names.push(at.name.text);
        at = at.expression;
      }
      // min(1) is fine: only empty text fails it, however it is counted. An
      // address is plain ASCII once email() has passed it.
      const limit = names[0] === 'max' || names[0] === 'length' || (names[0] === 'min' && node.arguments[0]?.getText() !== '1');
      if (limit && at.getText() === 'z' && names.includes('string') && !isAddress(node)) found.push(node.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Whether email() is called earlier or later in the same chain. */
function isAddress(node: ts.Node): boolean {
  let top = node;
  while (ts.isPropertyAccessExpression(top.parent) || (ts.isCallExpression(top.parent) && top.parent.expression === top)) top = top.parent;
  for (let at: ts.Node = top; ts.isCallExpression(at) || ts.isPropertyAccessExpression(at); at = at.expression) {
    if (ts.isPropertyAccessExpression(at) && at.name.text === 'email') return true;
  }
  return false;
}

describe("zod's own min() and max() on text", () => {
  it.each([
    'z.string().max(9)', 'z.string().min(8)', 'z.string().length(4)', 'z\n  .string()\n  .min(1)\n  .max(9)',
    "z.string().min(1, 'Name (required)').max(9)", 'z.string().refine(s => ok(s)).max(9)', "z.string({ message: 'x' }).max(9)",
    'z.coerce.string().max(9)', 'z.string().optional().unwrap().max(NOTE_MAX)',
    'z.object({ email: z.string().email(), name: z.string().max(100) })',
  ])('is found in %j', code => expect(zodLengthChecks(code)).toHaveLength(1));

  it.each(['z.string().min(1)', 'z.number().max(9)', 'z.array(z.string()).max(9)', 'z.string().trim().max(254).email()', 'Math.max(1, 2)'])(
    'is not found in %j', code => expect(zodLengthChecks(code)).toEqual([]));

  it('is used nowhere in the server', () => {
    const src = fileURLToPath(new URL('..', import.meta.url));
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map(f => ({ f, code: readFileSync(join(src, f), 'utf8') }))
      .filter(({ code }) => code.includes("from 'zod'"));
    expect(files.length).toBeGreaterThan(15);
    expect(files.flatMap(({ f, code }) => zodLengthChecks(code).map(found => `${f}: ${found}`))).toEqual([]);
  });
});
