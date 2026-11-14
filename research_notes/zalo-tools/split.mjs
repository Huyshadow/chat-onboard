// Split a webpack bundle into one file per module.
// usage: node split.mjs <bundle.js> <outdir>
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire('/Users/lap15231/Desktop/Onboarding_Project/rea/package.json');
const { parseSync } = require('oxc-parser');

const [, , bundle, outDir] = process.argv;
const src = fs.readFileSync(bundle, 'utf8');
const { program } = parseSync(path.basename(bundle), src, { sourceType: 'script' });
fs.mkdirSync(outDir, { recursive: true });

// Find the biggest ObjectExpression whose values are mostly functions: the module map.
let best = null;
function visit(node, depth) {
  if (!node || typeof node !== 'object' || depth > 12) return;
  if (node.type === 'ObjectExpression' && node.properties.length > 20) {
    const fns = node.properties.filter(p => p.value && /Function/.test(p.value.type)).length;
    if (fns / node.properties.length > 0.9 && (!best || node.properties.length > best.properties.length)) best = node;
  }
  for (const k in node) {
    if (k === 'parent') continue;
    const v = node[k];
    if (Array.isArray(v)) v.forEach(c => visit(c, depth + 1));
    else if (v && typeof v === 'object' && v.type) visit(v, depth + 1);
  }
}
visit(program, 0);
if (!best) { console.error('no module map'); process.exit(1); }
const index = [];
for (const p of best.properties) {
  const key = p.key.type === 'Identifier' ? p.key.name : String(p.key.value);
  const safe = key.replace(/[^A-Za-z0-9_-]/g, c => '_' + c.charCodeAt(0).toString(16));
  const body = src.slice(p.value.start, p.value.end);
  fs.writeFileSync(path.join(outDir, safe + '.js'), `// webpack module ${JSON.stringify(key)}\nmodule.exports = ${body};\n`);
  index.push({ key, file: safe + '.js', bytes: body.length });
}
fs.writeFileSync(path.join(outDir, '_index.json'), JSON.stringify(index));
console.log(`${index.length} modules -> ${outDir}`);
