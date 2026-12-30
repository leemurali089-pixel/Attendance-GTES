// Prevention guard tests: a BK-only remote snapshot or Book Keeper import
// must never wipe plain (non-GST) / non-BK bills.
// Run: node tests/plainPreserveGuard.test.js
const assert = require('assert');
global.window = {};
const DataManager = require('../js/data.js');
global.window.DataManager = DataManager;
const FileStorage = require('../js/fileStorage.js');

let cloud = {};
let saved = {};
global.FileStorage = {
    _pendingCloudSets: new Map(),
    async loadData(key) { return JSON.parse(JSON.stringify(cloud[key] || [])); },
    async saveData(key, data, opts) {
        saved[key] = JSON.parse(JSON.stringify(data));
        saved[key + ':opts'] = opts || {};
        cloud[key] = saved[key];
        return true;
    }
};
DataManager._mirrorToLocalOrIDB = async () => {};
DataManager._emitDataChangedEvent = () => {};
DataManager._yieldAfterSaveBurstIfNeeded = async () => {};
DataManager._invalidateInvoiceBalanceCacheForStorageKey = () => {};

const plain = (n) => ({
    id: `INV-NB-${n}`, invoiceNo: `INV-NB-${n}`, billType: 'plain', type: 'without-bill',
    source: 'local', customerId: 'c1', customerName: 'Customer One', total: 1000 + n,
    updatedAt: '2026-12-28T10:00:00Z'
});
const bkGst = (n) => ({
    id: `BK-INV-${n}`, invoiceNo: `${n}`, billType: 'gst', type: 'with-bill',
    source: 'bookkeeper', bookkeeperId: `BK-INV-${n}`,
    customerId: 'c2', customerName: 'Customer Two', total: 2000 + n,
    updatedAt: '2026-12-30T10:00:00Z'
});
const localGst = {
    id: 'INV-7', invoiceNo: 'INV-7', billType: 'gst', type: 'with-bill', source: 'local',
    customerId: 'c1', customerName: 'Customer One', total: 700,
    updatedAt: '2026-12-28T10:00:00Z'
};

(async () => {
    const plain63 = Array.from({ length: 63 }, (_, i) => plain(i + 1));

    // 1) Remote BK-only snapshot + local 63 plain => plain preserved in cache
    DataManager._cache.invoices = [...plain63, localGst];
    DataManager._trustedCacheKeys = new Set();
    let mirrored = null;
    FileStorage._mirrorRemoteToDisk = (key, rows) => { mirrored = rows; };
    FileStorage._applyRemoteSnapshot('invoices', { exists: true, val: [bkGst(1), bkGst(2)] });
    assert.strictEqual(DataManager._plainBillCount(DataManager._cache.invoices), 63,
        'BK-only snapshot must not drop local plain bills');
    assert.strictEqual(DataManager._cache.invoices.length, 66,
        'snapshot union keeps 63 plain + local GST + 2 BK GST');
    assert.strictEqual(DataManager._plainBillCount(mirrored), 63,
        'disk mirror must also keep plain bills');

    // 2) Empty / missing remote snapshot + local plain => plain preserved
    DataManager._cache.invoices = [...plain63];
    FileStorage._applyRemoteSnapshot('invoices', { exists: false, val: null });
    assert.strictEqual(DataManager._plainBillCount(DataManager._cache.invoices), 63,
        'missing remote snapshot must not wipe local plain bills');

    // 3) Import GST-only result + cloud plain => preserved; BK prune still wins
    cloud.invoices = [...plain63, localGst, bkGst(1), bkGst(99)];
    const importResult = [bkGst(1), bkGst(2)]; // BK-INV-99 deleted in backup
    const mergedImport = DataManager.preservePlainNonBkInvoices(importResult, cloud.invoices);
    assert.strictEqual(DataManager._plainBillCount(mergedImport), 63,
        'import union must preserve cloud plain bills');
    assert.ok(!mergedImport.some((r) => r.id === 'BK-INV-99'),
        'BK row deleted in backup must still prune');
    let ok = await DataManager.saveData('invoices', importResult, { allowBkPrune: true });
    assert.strictEqual(ok, true);
    assert.strictEqual(DataManager._plainBillCount(saved.invoices), 63,
        'allowBkPrune save must preserve cloud plain bills');
    assert.ok(saved.invoices.some((r) => r.id === 'INV-7'), 'local GST preserved');
    assert.ok(!saved.invoices.some((r) => r.id === 'BK-INV-99'), 'BK prune wins on save');
    assert.strictEqual(saved['invoices:opts'].allowShrink, false,
        'import save must not use the allowShrink bypass');

    // 4) Guard blocks a plain-count drop even under allowBkPrune
    const guard = DataManager._guardPreserveAllSave(
        'invoices', [bkGst(1)], [...plain63, bkGst(1)], { allowBkPrune: true });
    assert.strictEqual(guard.ok, false, 'guard must block plain drop under allowBkPrune');
    const guardPruneOnly = DataManager._guardPreserveAllSave(
        'invoices', [...plain63, bkGst(1)], [...plain63, bkGst(1), bkGst(99)],
        { allowBkPrune: true });
    assert.strictEqual(guardPruneOnly.ok, true, 'BK-only shrink is allowed');

    // 5) Intentional delete still works via explicit allowShrink path
    cloud.invoices = [...plain63, bkGst(1)];
    DataManager._cache.invoices = [...plain63, bkGst(1)];
    ok = await DataManager.saveData('invoices', [...plain63.slice(1), bkGst(1)],
        { skipPreSaveMerge: true, allowShrink: true });
    assert.strictEqual(ok, true);
    assert.strictEqual(saved.invoices.length, 63, 'explicit delete must win');
    assert.strictEqual(DataManager._plainBillCount(saved.invoices), 62,
        'explicitly deleted plain bill stays deleted');

    console.log('plainPreserveGuard: ALL TESTS PASSED');
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
