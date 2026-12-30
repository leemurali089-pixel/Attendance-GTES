// Preservation tests: old customer details, bills and payment entries must
// never be lost by a stale-device save. Run: node tests/preserveAllSync.test.js
const assert = require('assert');
global.window = {};
const DataManager = require('../js/data.js');

let cloud = {};
let saved = {};
global.FileStorage = {
    _pendingCloudSets: new Map(),
    async loadData(key) { return JSON.parse(JSON.stringify(cloud[key] || [])); },
    async saveData(key, data) { saved[key] = JSON.parse(JSON.stringify(data)); cloud[key] = saved[key]; return true; }
};
DataManager._mirrorToLocalOrIDB = async () => {};
DataManager._emitDataChangedEvent = () => {};
DataManager._yieldAfterSaveBurstIfNeeded = async () => {};
DataManager._invalidateInvoiceBalanceCacheForStorageKey = () => {};

const plainBill = { id: 'INV-NB-123', invoiceNo: 'INV-NB-123', billType: 'plain', type: 'without-bill',
    customerId: 'c1', customerName: 'Old Customer', customerAddress: '1 Old Street', total: 5000,
    payments: [{ id: 'pay1', amount: 2000 }], updatedAt: '2026-12-28T10:00:00Z' };
const gstBill = { id: 'INV-123', invoiceNo: 'INV-123', billType: 'gst', type: 'with-bill',
    customerId: 'c1', customerName: 'Old Customer', total: 5900, updatedAt: '2026-12-28T11:00:00Z' };

(async () => {
    // 1) Plain vs GST same number/customer both survive merge + dedupe
    let merged = DataManager._mergeRecordArraysById([gstBill], [plainBill], 'invoices');
    assert.strictEqual(merged.length, 2, 'plain and GST same-number bills must both survive');
    assert.strictEqual(DataManager._dedupeFinancialRecords([gstBill, plainBill], 'invoices').length, 2);

    // 2) Stale device save does not drop another user's plain bill or payments
    cloud.invoices = [plainBill, gstBill];
    const staleDeviceCopy = [{ ...gstBill, updatedAt: '2026-12-30T09:00:00Z' },
        { id: 'INV-124', invoiceNo: 'INV-124', billType: 'gst', customerId: 'c2', customerName: 'New', total: 100, updatedAt: '2026-12-30T09:01:00Z' }];
    let ok = await DataManager.saveData('invoices', staleDeviceCopy, { skipPreSaveMerge: true });
    assert.strictEqual(ok, true);
    assert.strictEqual(saved.invoices.length, 3, 'stale save must union, count only grows');
    const keptPlain = saved.invoices.find(i => i.id === 'INV-NB-123');
    assert.ok(keptPlain, 'plain bill preserved');
    assert.strictEqual(keptPlain.payments.length, 1, 'payment entry on bill preserved');
    assert.strictEqual(keptPlain.customerAddress, '1 Old Street', 'old customer detail preserved');

    // 3) Guard blocks a shrink save versus fresh cloud
    const guard = DataManager._guardPreserveAllSave('invoices', [gstBill], [plainBill, gstBill], {});
    assert.strictEqual(guard.ok, false, 'guard must block count drop');
    const guardPlain = DataManager._guardPreserveAllSave('invoices', [gstBill, { ...gstBill, id: 'INV-9', invoiceNo: 'INV-9' }], [plainBill, gstBill], {});
    assert.strictEqual(guardPlain.ok, false, 'guard must block plain-count drop');

    // 4) Intentional user delete still works (explicit allowShrink)
    cloud.invoices = [plainBill, gstBill];
    ok = await DataManager.saveData('invoices', [gstBill], { skipPreSaveMerge: true, allowShrink: true });
    assert.strictEqual(ok, true);
    assert.strictEqual(saved.invoices.length, 1, 'explicit delete must win');

    // 5) Old customer details survive field-level merge (empty never blanks)
    const oldCustomer = { id: 'c1', name: 'Old Customer', phone: '9000000000', address: '1 Old Street',
        gstin: '33AAAAA0000A1Z5', updatedAt: '2026-01-01T00:00:00Z' };
    const newerBlank = { id: 'c1', name: 'Old Customer', phone: '', address: '', updatedAt: '2026-12-30T00:00:00Z' };
    merged = DataManager._mergeRecordArraysById([oldCustomer], [newerBlank], 'customers');
    assert.strictEqual(merged.length, 1);
    assert.strictEqual(merged[0].phone, '9000000000', 'phone must not be blanked');
    assert.strictEqual(merged[0].address, '1 Old Street', 'address must not be blanked');
    assert.strictEqual(merged[0].gstin, '33AAAAA0000A1Z5', 'gstin must not be lost');

    // 6) Payment entries (vouchers) union preserved; stale save cannot drop them
    const pay1 = { id: 'v1', type: 'receipt', amount: 2000, customerName: 'Old Customer', updatedAt: '2026-12-28T10:00:00Z' };
    const pay2 = { id: 'v2', type: 'receipt', amount: 3000, customerName: 'Old Customer', updatedAt: '2026-12-29T10:00:00Z' };
    cloud.vouchers = [pay1, pay2];
    ok = await DataManager.saveData('vouchers', [pay1], { skipPreSaveMerge: true });
    assert.strictEqual(ok, true);
    assert.strictEqual(saved.vouchers.length, 2, 'payment entries must not drop on stale save');
    assert.ok(saved.vouchers.length >= cloud.vouchers.length);

    // 7) Nested payments union on same bill
    const a = { ...plainBill, payments: [{ id: 'p1', amount: 100 }] };
    const b = { ...plainBill, payments: [{ id: 'p2', amount: 200 }], updatedAt: '2026-12-30T00:00:00Z' };
    merged = DataManager._mergeRecordArraysById([a], [b], 'invoices');
    assert.strictEqual(merged[0].payments.length, 2, 'nested payment entries unioned');

    console.log('preserveAllSync: ALL TESTS PASSED');
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
