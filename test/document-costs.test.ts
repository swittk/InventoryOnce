import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';

/** A new entry must have a reason even when its results pass the functional suite. */
it('accounts for each public operation, field and document access in the cost checklist', () => {
  const checklist = readFileSync('docs/storage-costs.md', 'utf8');
  /** Keep repeated physical call sites, including mutually exclusive branches. */
  const rows = [...checklist.matchAll(/^\| (?!Group )([\w.-]+) \| ([\w ]+) \| (.{20,}) \|$/gm)];
  const expected = rows.flatMap(([, group, names = '']) => names.split(' ').map(name => group + '.' + name));
  /** Only the entry names are read; a wrong shape cannot match the checklist. */
  const manifest: {
    /** One assurance entry under each public name. */
    readonly entries: object;
  } = JSON.parse(readFileSync('formal/implementation-conformance/API_ASSURANCE.json', 'utf8'));
  /** This manifest is checked against the exported facade and both durable interfaces. */
  const actual = Object.keys(manifest.entries).filter(name => /^(facade|storage-port|authority-port)\./.test(name))
    .map(name => name.replace(/^facade\./, ''));
  const reports = ts.createSourceFile('inventory-reports.ts', readFileSync('src/inventory-reports.ts', 'utf8'), ts.ScriptTarget.Latest);
  for (const entry of reports.statements)
    if (ts.isInterfaceDeclaration(entry) && entry.name.text === 'InventoryOnceReports')
      for (const field of entry.members) actual.push('reports.' + field.name?.getText(reports));
  for (const file of ['authority.ts', ...readdirSync('src/document-storage').filter(name => name.endsWith('.ts'))]) {
    const path = file === 'authority.ts' ? 'src/' + file : 'src/document-storage/' + file;
    const source = ts.createSourceFile(file, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
    /** Resolve the enclosing method even when a call is inside a nested callback. */
    function visit(node: ts.Node, method = ''): void {
      if (ts.isMethodDeclaration(node)) method = node.name.getText(source);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
          node.expression.expression.getText(source) === 'this.documents')
        actual.push(file.slice(0, -3) + '.' + method + '.' + node.expression.name.text);
      if (ts.isVariableDeclaration(node) && node.type?.getText(source) === 'InventoryOnceAtomicClassFields' &&
          node.initializer && ts.isObjectLiteralExpression(node.initializer))
        for (const field of node.initializer.properties) actual.push(node.name.getText(source) + '.' + field.name?.getText(source));
      if (ts.isEnumDeclaration(node) && node.name.text === 'InventoryOnceStateRecordKind')
        for (const field of node.members) actual.push('StateKind.' + field.name.getText(source));
      if (ts.isInterfaceDeclaration(node) && node.name.text === 'InventoryAuthorityState')
        for (const field of node.members) actual.push('InventoryAuthorityState.' + field.name?.getText(source));
      ts.forEachChild(node, child => visit(child, method));
    }
    visit(source);
  }
  expect(actual.sort()).toEqual(expected.sort());
});
