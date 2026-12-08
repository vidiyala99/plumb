// Pull the prototype's sample data out of portal/triage/index.html into prototype.json.
// Usage: node extract.cjs <index.html> <out.json>
// The data block runs in a VM with only `location` stubbed; nothing in it touches the DOM.
// prototype.py recomputes the same slice hash, so a stale prototype.json fails the tests.
const fs = require('fs');
const vm = require('vm');
const crypto = require('crypto');

const [src, out] = process.argv.slice(2);
const html = fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n');
const start = html.indexOf('const VIEWS = [');
const end = html.indexOf("const sheet = document.getElementById('sheet');");
if (start < 0 || end < 0) throw new Error('data block markers not found in ' + src);
const block = html.slice(start, end);

const ctx = vm.createContext({ location: { hash: '' }, console });
const data = vm.runInContext(block + `
;({ VIEWS, FUNNELS, ACCOUNTS, RULED, MISS, D, CURVE, RE_EVENTS,
    header_html: header(), rules_html: rulesLine(false) })`, ctx);
for (const d of Object.values(data.D)) delete d.traces; // derived in the page: accounts + extraTraces
data.source_sha256 = crypto.createHash('sha256').update(block, 'utf8').digest('hex');
fs.writeFileSync(out, JSON.stringify(data, null, 1) + '\n');
console.log('wrote', out, 'block sha256', data.source_sha256.slice(0, 12));
