// Batch + chunk BookKeeper import tests.
// Proves Map lookups return the same rows/order as the old per-bill scans,
// and chunked processing handles every record in order while yielding.
// Run: node tests/bookKeeperBatchChunk.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const code = fs.readFileSync(path.join(__dirname, '..', 'js', 'bookKeeperImport.js'), 'utf8');
const sandbox = { window: {}, console, setTimeout, clearTimeout };
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const BKI = sandbox.window.BookKeeperImport;
assert.ok(BKI, 'BookKeeperImport loaded');

(async () => {
    // 1) Grouped Map lookup == naive scan (old per-bill SQL OR behaviour):
    //    same rows, original order, duplicates across variants counted once.
    const rows = [
        { v_id: 1, item: 'Alpha' },
        { v_id: 2, item: 'Beta' },
        { v_id: '1', item: 'Gamma' },
        { v_id: 3, item: 'Delta' },
        { v_id: null, item: 'NoId' },
        { v_id: 2, item: 'Epsilon' }
    ];
    const index = BKI._groupRowsByColumn(rows, 'v_id');
    const naive = (variants) => rows.filter(
        (r) => r.v_id != null && variants.some((v) => String(r.v_id) === String(v)));
    for (const variants of [[1], [2, 1], ['2'], [1, '1'], [99], [3, 2, 1]]) {
        assert.deepStrictEqual(
            [...BKI._lookupGroupedRows(index, variants)],
            naive(variants),
            `lookup ${JSON.stringify(variants)} must match naive scan`);
    }

    // 2) CAST(... AS INTEGER) fallback keys match SQLite semantics.
    assert.strictEqual(BKI._castIntKey('0012'), '12');
    assert.strictEqual(BKI._castIntKey('12abc'), '12');
    assert.strictEqual(BKI._castIntKey('abc'), '0');
    assert.strictEqual(BKI._castIntKey(''), '0');
    assert.strictEqual(BKI._castIntKey(null), null);
    assert.strictEqual(BKI._castIntKey(-7), '-7');
    const vchRows = [{ vch_no: '0007' }, { vch_no: '7x' }, { vch_no: '8' }, { vch_no: null }];
    const castIndex = BKI._groupRowsByColumn(vchRows, 'vch_no', { castInt: true });
    assert.deepStrictEqual(
        [...BKI._lookupGroupedRows(castIndex, [7], { castInt: true })],
        [vchRows[0], vchRows[1]],
        'cast lookup must find zero-padded and suffixed numbers');

    // 3) Case-insensitive lookup (COLLATE NOCASE equivalent).
    const nameIndex = BKI._groupRowsByColumn(
        [{ item: 'Widget' }, { item: 'gadget' }], 'item', { caseInsensitive: true });
    assert.deepStrictEqual(
        [...BKI._lookupGroupedRows(nameIndex, ['WIDGET'], { caseInsensitive: true })],
        [{ item: 'Widget' }]);

    // 4) _rowsByColumnValues / _firstRowByColumnValues over preloaded rows.
    BKI._resetImportCaches();
    const fakeTables = {
        item_measure: [
            { item_id: 10, item: 'First' },
            { item_id: 11, item: 'Second' },
            { item_id: 12, item: '10' }
        ]
    };
    const origGetColumns = BKI.getColumns;
    const origGetTableRows = BKI._getTableRows;
    BKI.getColumns = (t) => (fakeTables[t] ? Object.keys(fakeTables[t][0]) : []);
    BKI._getTableRows = (t) => fakeTables[t] || [];
    try {
        assert.deepStrictEqual(
            [...BKI._rowsByColumnValues('item_measure', 'item_id', [11])],
            [fakeTables.item_measure[1]]);
        // OR across columns, LIMIT 1: earliest row in table order wins.
        assert.strictEqual(
            BKI._firstRowByColumnValues('item_measure', ['item_id', 'item'], ['10']),
            fakeTables.item_measure[0]);
        assert.strictEqual(
            BKI._firstRowByColumnValues('item_measure', ['missing_col'], ['10']),
            null,
            'missing column must behave like the old failing query (no match)');
    } finally {
        BKI.getColumns = origGetColumns;
        BKI._getTableRows = origGetTableRows;
        BKI._resetImportCaches();
    }

    // 5) getTables()/getColumns() are cached; mutating a returned array is safe.
    let execCount = 0;
    BKI.db = {
        exec(sql) {
            execCount++;
            if (sql.includes('sqlite_master')) return [{ values: [['vouchers'], ['sales']] }];
            return [{ values: [[0, 'v_id'], [1, 'v_type']] }];
        }
    };
    BKI._resetImportCaches();
    const tables1 = BKI.getTables();
    tables1.push('mutated');
    assert.deepStrictEqual([...BKI.getTables()], ['vouchers', 'sales']);
    assert.deepStrictEqual([...BKI.getColumns('vouchers')], ['v_id', 'v_type']);
    assert.deepStrictEqual([...BKI.getColumns('vouchers')], ['v_id', 'v_type']);
    assert.strictEqual(BKI.hasColumn('vouchers', 'v_id'), true);
    assert.strictEqual(execCount, 2, 'schema must be read once, then served from cache');
    BKI.db = null;
    BKI._resetImportCaches();

    // 6) Display voucher number chain matches the old SQL COALESCE.
    BKI.getColumns = () => ['bill_no', 'ref_no', 'vch_no'];
    try {
        assert.strictEqual(BKI._vchNoFromRow({ bill_no: ' B1 ', ref_no: 'R1', vch_no: 9 }, 'vouchers', true), 'B1');
        assert.strictEqual(BKI._vchNoFromRow({ bill_no: '', ref_no: 'R1', vch_no: 9 }, 'vouchers', true), 'R1');
        assert.strictEqual(BKI._vchNoFromRow({ bill_no: '', ref_no: 'R1', vch_no: 9 }, 'vouchers', false), '9');
        assert.strictEqual(BKI._vchNoFromRow({ bill_no: null, ref_no: null, vch_no: 0 }, 'vouchers', true), '0');
    } finally {
        BKI.getColumns = origGetColumns;
    }

    // 7) Chunked processing: all records, in order, with yields between slices.
    let yields = 0;
    const input = Array.from({ length: 103 }, (_, i) => i);
    const seen = [];
    const results = await BKI._processInChunks(input, async (n) => {
        seen.push(n);
        return n * 2;
    }, 25, 60 * 1000, async () => { yields++; });
    assert.deepStrictEqual(seen, input, 'every record processed exactly once, in order');
    assert.deepStrictEqual([...results], input.map((n) => n * 2));
    assert.strictEqual(yields, 4, '103 records at chunk size 25 must yield 4 times');

    // Time-budget yielding: a zero budget yields on every record.
    let budgetYields = 0;
    await BKI._processInChunks([1, 2, 3], async (n) => n, 1000, 0, async () => { budgetYields++; });
    assert.strictEqual(budgetYields, 3);

    // Empty input is a no-op.
    assert.deepStrictEqual([...await BKI._processInChunks([], async (n) => n)], []);

    // 8) Synthetic benchmark (NOT real backup data): per-bill linear scan
    //    (old N+1 shape) vs preloaded Map lookup (new shape), same totals.
    const billCount = 2000;
    const lineRows = [];
    for (let bill = 0; bill < billCount; bill++) {
        for (let line = 0; line < 10; line++) {
            lineRows.push({ v_id: bill, amount: line + 1 });
        }
    }
    const t0 = Date.now();
    let naiveTotal = 0;
    for (let bill = 0; bill < billCount; bill++) {
        for (const row of lineRows) {
            if (row.v_id === bill) naiveTotal += row.amount;
        }
    }
    const naiveMs = Date.now() - t0;

    const t1 = Date.now();
    const lineIndex = BKI._groupRowsByColumn(lineRows, 'v_id');
    let mapTotal = 0;
    for (let bill = 0; bill < billCount; bill++) {
        for (const row of BKI._lookupGroupedRows(lineIndex, [bill])) {
            mapTotal += row.amount;
        }
    }
    const mapMs = Date.now() - t1;

    assert.strictEqual(mapTotal, naiveTotal, 'Map totals must equal scan totals');
    console.log(
        `synthetic benchmark: ${billCount} bills x ${lineRows.length} line rows | ` +
        `per-bill scan ${naiveMs}ms | Map batch ${mapMs}ms | ` +
        `speedup ${(naiveMs / Math.max(mapMs, 1)).toFixed(1)}x (synthetic data, this machine)`);

    console.log('bookKeeperBatchChunk: ALL TESTS PASSED');
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
