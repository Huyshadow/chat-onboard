import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// The bench renderers chunk imports from the entry chunk. An entry that awaits at the top level is still evaluating
// when that dynamic import asks for it, so the two wait on each other and the page never renders.
const ENTRIES = ['src/renderer/main.tsx', 'src/renderer/web/main.tsx'];

function topLevelAwaits(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier)) found.push(node.getText(source).slice(0, 80));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('renderer entries start without a top-level await', () => {
  for (const entry of ENTRIES) {
    it(entry, () => {
      expect(topLevelAwaits(entry)).toEqual([]);
    });
  }
});
