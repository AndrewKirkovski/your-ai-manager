import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';

const source = ts.createSourceFile('index.ts', await readFile(new URL('../index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);

/** Execute a real callback without starting polling, dotenv, cron or the web server. */
export function callback(registration: string, event: string, globals: Record<string, unknown>) {
    const matches: ts.Node[] = [];
    function visit(node: ts.Node) {
        if (ts.isCallExpression(node) && node.expression.getText(source) === registration
            && ((ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === event)
                || (ts.isRegularExpressionLiteral(node.arguments[0]) && node.arguments[0].getText(source) === event))) matches.push(node.arguments[1]);
        ts.forEachChild(node, visit);
    }
    visit(source);
    assert.equal(matches.length, 1);
    const code = ts.transpileModule(`(${matches[0].getText(source)})`, {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText;
    return vm.runInNewContext(code, {console, ...globals});
}
