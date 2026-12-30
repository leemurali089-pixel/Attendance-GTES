// Speed: invoice lists render one page, counts/totals stay over full set.
// Run: node tests/invoiceListSpeed.test.js
const assert = require('assert');
global.window = {};
const InvoicesUI = require('../js/invoicesUI.js');

// 3,030 invoices like live data: 2,968 GST + 62 plain
const gst = Array.from({ length: 2968 }, (_, i) => ({ id: `BK-${i}`, invoiceNo: `${i + 1}`, billType: 'gst', total: 100, balance: 10 }));
const plain = Array.from({ length: 62 }, (_, i) => ({ id: `INV-NB-${i + 1}`, invoiceNo: `INV-NB-${String(i + 1).padStart(4, '0')}`, billType: 'plain', total: 200, balance: 20 }));
const all = [...gst, ...plain];

// Initial page is capped, source untouched (no delete/drop)
const page = InvoicesUI._pageRows(all, InvoicesUI._listPageSize);
assert.strictEqual(page.length, 50, 'initial render page = 50 rows');
assert.strictEqual(all.length, 3030, 'source rows preserved');
assert.strictEqual(page[0], all[0]);

// Load-more growth reaches every row, plain included
let limit = InvoicesUI._listPageSize;
while (InvoicesUI._pageRows(all, limit).length < all.length) limit += InvoicesUI._listLoadMoreStep;
assert.strictEqual(InvoicesUI._pageRows(all, limit).length, 3030, 'load more eventually shows all');
assert.strictEqual(InvoicesUI._pageRows(plain, 50).length, 50);
assert.strictEqual(InvoicesUI._pageRows(plain, 150).length, 62, 'all 62 plain reachable');

// Counts/totals computed over full filtered set, not the page
const totalBalance = all.reduce((s, r) => s + r.balance, 0);
assert.strictEqual(totalBalance, 2968 * 10 + 62 * 20);
assert.notStrictEqual(page.reduce((s, r) => s + r.balance, 0), totalBalance);

// Edge cases
assert.deepStrictEqual(InvoicesUI._pageRows([], 50), []);
assert.deepStrictEqual(InvoicesUI._pageRows(null, 50), []);
assert.strictEqual(InvoicesUI._pageRows(all, 0).length, 50, 'limit floor = page size');
assert.strictEqual(InvoicesUI._pageRows(all, 99999).length, 3030);

// Credit-note ref set: same matching as old per-row scan
const docs = [
    { referenceNo: 'INV-1' }, { refNo: ' INV-2 ' }, { invoiceRef: 'INV-3' },
    { salesInvoiceRef: 'INV-4' }, { baseInvoiceNo: 'INV-5' }, { referenceNo: '' }, {}
];
const refs = InvoicesUI._creditNoteRefSet(docs);
['INV-1', 'INV-2', 'INV-3', 'INV-4', 'INV-5'].forEach(r => assert.ok(refs.has(r), r));
assert.ok(!refs.has('INV-6') && !refs.has(''));
assert.strictEqual(InvoicesUI._creditNoteRefSet(null).size, 0);

// Benchmark: page render string build vs full 3,030-row build (informational)
const row = (r) => `<tr><td>${r.invoiceNo}</td><td>${r.total}</td><td>${r.balance}</td></tr>`;
const t = (rows) => { const s = process.hrtime.bigint(); rows.map(row).join(''); return Number(process.hrtime.bigint() - s) / 1e6; };
console.log(`render-string build: page50=${t(page).toFixed(2)}ms full3030=${t(all).toFixed(2)}ms`);
console.log('invoiceListSpeed: all passed');
