// Danger-guard + salary/holiday Promise tests.
// Run: node tests/dangerGuardSalaryPromise.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const store = new Map();
global.window = { location: { reload() {} } };
global.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
};
let confirmAnswer = true;
let confirmMessages = [];
let notifications = [];
global.App = {
    confirmAction: async (msg) => { confirmMessages.push(msg); return confirmAnswer; },
    showNotification: (msg, type) => notifications.push({ msg, type }),
    showLoader() {}, hideLoader() {},
};
global.document = { getElementById: () => null, querySelectorAll: () => [] };

const DataManager = require('../js/data.js');
global.DataManager = DataManager;
global.window.DataManager = DataManager;

let cloud = {};
let cloudSaves = [];
global.FileStorage = {
    _pendingCloudSets: new Map(),
    async loadData(key) {
        return cloud[key] === undefined ? null : JSON.parse(JSON.stringify(cloud[key]));
    },
    async saveData(key, data) {
        cloudSaves.push(key);
        cloud[key] = JSON.parse(JSON.stringify(data));
        return true;
    },
    async flushPendingCloudWrites() {},
};
global.window.FileStorage = global.FileStorage;
DataManager._mirrorToLocalOrIDB = async () => {};
DataManager._emitDataChangedEvent = () => {};
DataManager._yieldAfterSaveBurstIfNeeded = async () => {};
DataManager._invalidateInvoiceBalanceCacheForStorageKey = () => {};

const gst = (n) => ({ id: `BK-${n}`, invoiceNo: `${n}`, billType: 'gst', source: 'bookkeeper', bookkeeperId: n, customerName: 'Cust', total: 100 });
const plain = (n) => ({ id: `INV-NB-${n}`, invoiceNo: `INV-NB-${n}`, billType: 'plain', type: 'without-bill', source: 'local', customerName: 'Cust', total: 100 });

function resetState() {
    cloud = {}; cloudSaves = []; confirmMessages = []; notifications = [];
    confirmAnswer = true; store.clear();
    DataManager._cache = {};
    DataManager._trustedCacheKeys = new Set();
}
function setLocal(key, value) {
    DataManager._cache[key] = JSON.parse(JSON.stringify(value));
    DataManager._trustedCacheKeys.add(key);
}

(async () => {
    // ---------- 1) evaluateDangerousReplace ----------
    resetState();
    assert.strictEqual(DataManager.evaluateDangerousReplace('invoices', [], [gst(1)]).ok, false, 'empty overwrite blocked');
    assert.strictEqual(DataManager.evaluateDangerousReplace('invoices', [gst(1)], [gst(1), gst(2)]).ok, false, 'stale shrink blocked');
    assert.strictEqual(DataManager.evaluateDangerousReplace('invoices', [gst(1), gst(2), gst(3)], [gst(1), gst(2), plain(1)]).ok, false, 'plain drop blocked even at same count');
    const many = Array.from({ length: 100 }, (_, i) => gst(i + 1));
    assert.strictEqual(DataManager.evaluateDangerousReplace('invoices', many.slice(0, 10), many, { allowIntentionalShrink: true }).ok, false, 'drastic restore blocked');
    assert.strictEqual(DataManager.evaluateDangerousReplace('invoices', many.slice(0, 90), many, { allowIntentionalShrink: true }).ok, true, 'sane shrink allowed when intentional');
    assert.strictEqual(DataManager.evaluateDangerousReplace('invoices', [gst(1), plain(1)], [gst(1), plain(1)]).ok, true, 'equal counts ok');

    // ---------- 2) guardDangerousReplace: block / cancel / snapshot ----------
    resetState();
    let gate = await DataManager.guardDangerousReplace({
        title: 'Test', entries: [{ key: 'invoices', incoming: [], existing: [gst(1), plain(1)] }],
    });
    assert.strictEqual(gate.ok, false); assert.strictEqual(gate.blocked, true);
    assert.strictEqual(confirmMessages.length, 0, 'blocked before confirm');
    assert.strictEqual(cloud.gtes_pre_danger_snapshot, undefined, 'no snapshot on block');

    confirmAnswer = false;
    gate = await DataManager.guardDangerousReplace({
        title: 'Test', entries: [{ key: 'invoices', incoming: [gst(1), plain(1)], existing: [gst(1), plain(1)] }],
    });
    assert.strictEqual(gate.cancelled, true);
    assert.ok(confirmMessages[0].includes('invoices: 2 → 2 (plain 1 → 1)'), 'confirm shows counts incl plain');
    assert.strictEqual(cloud.gtes_pre_danger_snapshot, undefined, 'no snapshot on cancel');

    confirmAnswer = true;
    gate = await DataManager.guardDangerousReplace({
        title: 'Test', entries: [{ key: 'invoices', incoming: [gst(1), plain(1), gst(2)], existing: [gst(1), plain(1)] }],
        snapshotDatasets: { invoices: [gst(1), plain(1)] },
    });
    assert.strictEqual(gate.ok, true);
    assert.strictEqual(cloud.gtes_pre_danger_snapshot.counts.invoices, 2, 'pre-action snapshot saved with counts');

    // ---------- 3) Export to Cloud guard ----------
    require('../js/migrateToCloud.js');
    const Migrator = global.window.DeepCloudMigrator;
    assert.ok(Migrator, 'DeepCloudMigrator loaded');

    // Empty local must not wipe cloud
    resetState();
    cloud.invoices = [gst(1), gst(2), plain(1)];
    setLocal('invoices', []);
    let res = await Migrator.exportAll();
    assert.strictEqual(res.ok, false, 'empty export blocked');
    assert.strictEqual(cloud.invoices.length, 3, 'cloud unchanged after blocked export');

    // Stale local (fewer / plain missing) blocked
    resetState();
    cloud.invoices = [gst(1), gst(2), plain(1)];
    setLocal('invoices', [gst(1), gst(2), gst(3)]);
    res = await Migrator.exportAll();
    assert.strictEqual(res.ok, false, 'plain-drop export blocked');
    assert.strictEqual(cloud.invoices.filter((i) => i.billType === 'plain').length, 1);

    // Sane export works, confirm shows counts, cloud snapshot taken first
    resetState();
    cloud.invoices = [gst(1), plain(1)];
    setLocal('invoices', [gst(1), gst(2), plain(1)]);
    res = await Migrator.exportAll();
    assert.strictEqual(res.ok, true, 'sane export works');
    assert.strictEqual(cloud.invoices.length, 3);
    assert.ok(confirmMessages.some((m) => m.includes('invoices: 2 → 3')), 'export confirm counts');
    assert.strictEqual(cloud.gtes_pre_danger_snapshot.counts.invoices, 2, 'cloud snapshot before export');

    // Import: empty/stale cloud must not wipe local; sane import works
    resetState();
    cloud.invoices = [gst(1), gst(2), gst(3)]; // plain missing in cloud
    setLocal('invoices', [gst(1), gst(2), plain(1)]);
    res = await Migrator.importAll();
    assert.strictEqual(res.ok, false, 'plain-drop import blocked');
    assert.strictEqual(DataManager._cache.invoices.length, 3, 'local unchanged');

    resetState();
    cloud.invoices = [gst(1), gst(2), plain(1)];
    setLocal('invoices', [gst(1), plain(1)]);
    res = await Migrator.importAll();
    assert.strictEqual(res.ok, true, 'sane import works');
    assert.strictEqual(cloud.gtes_pre_danger_snapshot.counts.invoices, 2, 'local snapshot before import');

    // ---------- 4) Admin restore: scoped preserves, drastic all blocked ----------
    const adminSandbox = {
        window: global.window, console, setTimeout, DataManager,
        App: global.App, FileStorage: global.FileStorage, localStorage: global.localStorage,
        document: { getElementById: () => ({ textContent: '' }), querySelectorAll: () => [], querySelector: () => null },
    };
    vm.createContext(adminSandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8'), adminSandbox);
    global.InvoiceManager = {
        isPlainSalesListRow: (r) => r.billType === 'plain',
        isGstSalesListRow: (r) => r.billType === 'gst',
    };
    const Admin = global.window.AdminModule;
    assert.ok(Admin, 'AdminModule loaded');

    resetState();
    const currentInv = [gst(1), gst(2), plain(1)];
    cloud.invoices = JSON.parse(JSON.stringify(currentInv));
    setLocal('invoices', currentInv);
    const plainFile = {
        name: 'backup.json',
        text: async () => JSON.stringify({ invoices: [plain(2), gst(9)] }),
    };
    await Admin.restoreDatasetFromBackupFile('invoices', plainFile, { scope: 'plain', tagLocal: true });
    const afterScoped = cloud.invoices;
    assert.strictEqual(afterScoped.length, 4, 'scoped plain restore merges, GST preserved');
    assert.strictEqual(afterScoped.filter((i) => i.billType === 'gst').length, 2, 'GST rows kept');
    assert.strictEqual(afterScoped.filter((i) => i.billType === 'plain').length, 2, 'plain rows kept + restored');

    resetState();
    cloud.invoices = many; setLocal('invoices', many);
    const smallFile = { name: 'old.json', text: async () => JSON.stringify({ invoices: many.slice(0, 5) }) };
    await Admin.restoreDatasetFromBackupFile('invoices', smallFile, { scope: 'all', tagLocal: false });
    assert.strictEqual(cloud.invoices.length, 100, 'drastic all-scope restore blocked, data unchanged');

    // ---------- 5) Protected snapshot restore unions, never replaces ----------
    resetState();
    cloud.invoices = [gst(1), gst(2), plain(1)];
    cloud.vouchers = [{ id: 'BK-V1', type: 'receipt', source: 'bookkeeper' }];
    setLocal('invoices', cloud.invoices);
    setLocal('vouchers', cloud.vouchers);
    setLocal('gtes_attendance', [{ id: 'a1', employee: 'Emp', date: '2026-12-01', status: 'Present' }]);
    store.set('gtes_protected_core_snapshot', JSON.stringify({
        createdAt: '2026-12-30T00:00:00Z',
        invoices: [plain(7)],
        vouchers: [{ id: 'V-LOCAL-1', type: 'receipt', source: 'local', hasGst: false }],
        attendance: [{ id: 'a0', employee: 'Emp', date: '2026-11-30', status: 'Present' }],
    }));
    const snapRes = await DataManager.restoreProtectedCoreSnapshot();
    assert.strictEqual(snapRes.invoices, 4, 'snapshot plain merged, GST kept');
    assert.strictEqual(cloud.invoices.filter((i) => i.billType === 'gst').length, 2);
    assert.strictEqual(snapRes.vouchers, 2, 'snapshot voucher merged, BK voucher kept');
    assert.strictEqual(snapRes.attendance, 2, 'attendance union');

    // ---------- 6) saveData fails closed when cloud unchecked ----------
    resetState();
    setLocal('invoices', [gst(1), gst(2), gst(3), gst(4), plain(1)]);
    DataManager._trustedCacheKeys.delete('invoices'); // no merge baseline available
    const realLoad = global.FileStorage.loadData;
    global.FileStorage.loadData = async () => null; // cloud read failed/unknown
    const savedOk = await DataManager.saveData('invoices', [gst(1)]);
    assert.strictEqual(savedOk, false, 'smaller save blocked when cloud unchecked');
    assert.strictEqual(cloud.invoices, undefined, 'nothing written');
    global.FileStorage.loadData = realLoad;

    // ---------- 7) Salary display: full salary pre-payout, manual debit after ----------
    require('../js/salary.js');
    const Salary = global.window.SalaryModule;
    Salary.currentYear = 2026; Salary.currentMonth = 11; Salary.showSensitiveData = true;
    // 2026-12-06 is a Sunday; make it a listed holiday too.
    const sundayHoliday = '2026-12-06';
    assert.strictEqual(new Date(sundayHoliday + 'T12:00:00').getDay(), 0, 'fixture is Sunday');
    const holidaySet = DataManager.holidayDateSet([{ date: sundayHoliday, reason: 'Festival' }]);
    const context = {
        attendanceMap: new Map([['Emp One', [
            { employee: 'Emp One', date: sundayHoliday, status: 'Present', otHours: 2 },
            { employee: 'Emp One', date: '2026-12-07', status: 'Present', otHours: 0 },
        ]]]),
        allAttendance: [], daysInMonth: 30, settings: {}, baseSalaries: {},
        salaryPayouts: {}, holidayDateSet: holidaySet, canManage: false,
    };
    const emp = { name: 'Emp One', baseSalary: 30000, salaryType: 'monthly' };
    // basePay 2 days x 1000 = 2000; Sunday+holiday OT = standard 2h x 125 = 250
    const origGetters = {
        total: DataManager.getTotalAdvanceForEmployee,
        done: DataManager.isSalaryPayoutDone,
        debit: DataManager.getDebitedAdvance,
        remain: DataManager.getRemainingAdvanceBalance,
    };
    DataManager.getTotalAdvanceForEmployee = async () => 5000;
    DataManager.getRemainingAdvanceBalance = async () => 3500;
    DataManager.getDebitedAdvance = async () => 1500;

    DataManager.isSalaryPayoutDone = async () => false;
    let html = await Salary._generateRowHTML(emp, context);
    assert.ok(html.includes('5,000.00'), 'advance total shown (not Promise ₹0)');
    assert.ok(html.includes('Remaining:') && html.includes('3,500.00'), 'remaining balance shown');
    assert.ok(html.includes('2,250.00'), 'FULL salary before payout (manual debit not yet applied)');
    assert.ok(!html.includes('Debited:'), 'no debit line before payout');
    assert.ok(!html.includes('emailPayslip'), 'no payslip email button before payout');
    assert.ok(html.includes('>2.00<'), 'Sunday+holiday OT classified standard, not S-OT');

    DataManager.isSalaryPayoutDone = async () => true;
    html = await Salary._generateRowHTML(emp, context);
    assert.ok(html.includes('Debited:') && html.includes('1,500.00'), 'manual debit shown after payout');
    assert.ok(html.includes('750.00'), 'final salary = full - manual debit after payout');
    assert.ok(html.includes('emailPayslip'), 'payslip email button after payout');

    Object.assign(DataManager, {
        getTotalAdvanceForEmployee: origGetters.total,
        isSalaryPayoutDone: origGetters.done,
        getDebitedAdvance: origGetters.debit,
        getRemainingAdvanceBalance: origGetters.remain,
    });

    // Holiday filter/calendar classification
    const recs = [{ employee: 'Emp One', date: sundayHoliday, status: 'Present', otHours: 2 }];
    assert.strictEqual(Salary._filterAttendanceByStatus(recs, 'OT Hours', holidaySet).length, 1,
        'Sunday+holiday counts as standard OT in filter');
    assert.strictEqual(Salary._filterAttendanceByStatus(recs, 'OT Hours', new Set()).length, 0,
        'Sunday non-holiday is S-OT, not standard');
    const cal = Salary._renderStatusCalendar([], 'Present', 2026, 11, holidaySet);
    assert.ok(cal.includes('flex-column holiday'), 'listed holiday marked in calendar');

    // ---------- 8) Attendance OT holiday Promise ----------
    require('../js/attendance.js');
    const Attendance = global.window.AttendanceModule;
    const fields = {
        attendanceCheckIn: { value: '09:00' }, attendanceCheckOut: { value: '19:00' },
        attendanceStatus: { value: 'Present' }, attendanceOverTime: { value: '' },
        attendanceRecordDate: { value: '2026-12-07' }, attendanceOTHours: { value: '' },
    };
    global.document = { getElementById: (id) => fields[id] || null, querySelectorAll: () => [] };
    const origHolidays = DataManager.getHolidays;
    DataManager.getHolidays = async () => [{ date: sundayHoliday, reason: 'Festival' }];
    await Attendance.calculateOTHours(); // Monday, not holiday: 10h worked -> 1 OT
    assert.strictEqual(fields.attendanceOTHours.value, '1.00', 'weekday non-holiday OT = worked - 9');
    fields.attendanceRecordDate.value = sundayHoliday;
    await Attendance.calculateOTHours(); // holiday Present -> full hours OT
    assert.strictEqual(fields.attendanceOTHours.value, '10.00', 'holiday OT = full worked hours');
    DataManager.getHolidays = origHolidays;

    // ---------- 9) Payout data: manual debit flow + Sunday OT ----------
    const reportsSandbox = {
        window: global.window, console, setTimeout, DataManager,
        App: global.App, localStorage: global.localStorage,
        document: { getElementById: () => null, querySelectorAll: () => [] },
    };
    vm.createContext(reportsSandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'reports.js'), 'utf8'), reportsSandbox);
    const Reports = global.window.ReportsModule;
    const origPayoutGetters = {
        active: DataManager.getEmployeesActiveInMonth,
        attMonth: DataManager.getAttendanceByMonth,
        settings: DataManager.getSettings,
        holidays: DataManager.getHolidays,
        done: DataManager.isSalaryPayoutDone,
        total: DataManager.getTotalAdvanceForEmployee,
        fy: DataManager.getTotalAdvanceForEmployeeFY,
        remain: DataManager.getRemainingAdvanceBalance,
        debit: DataManager.getDebitedAdvance,
    };
    DataManager.getEmployeesActiveInMonth = async () => [emp];
    DataManager.getAttendanceByMonth = async () => [
        { employee: 'Emp One', date: sundayHoliday, status: 'Present', otHours: 2 },
        { employee: 'Emp One', date: '2026-12-07', status: 'Present', otHours: 0 },
    ];
    DataManager.getSettings = async () => ({ baseSalaries: {} });
    DataManager.getHolidays = async () => [{ date: sundayHoliday, reason: 'Festival' }];
    DataManager.isSalaryPayoutDone = async () => false;
    DataManager.getTotalAdvanceForEmployee = async () => 5000;
    DataManager.getTotalAdvanceForEmployeeFY = async () => 5000;
    DataManager.getRemainingAdvanceBalance = async () => 5000;
    DataManager.getDebitedAdvance = async () => 0;
    const payoutData = await Reports.getSalaryPayoutData(2026, 11, ['Emp One']);
    assert.strictEqual(payoutData.length, 1);
    assert.strictEqual(payoutData[0].standardOtHours, 2, 'payout: Sunday+holiday OT standard');
    const fullSalary = 2 * (30000 / 31) + 250; // Dec: 31 days + standard OT
    assert.ok(Math.abs(payoutData[0].salaryBeforeAdvance - fullSalary) < 0.01, 'payout: full salary before manual debit');
    assert.strictEqual(payoutData[0].debitAmount, 0, 'payout: no debit applied before manual input');
    assert.ok(Math.abs(payoutData[0].netSalary - fullSalary) < 0.01, 'payout: net = full before manual input');
    assert.ok(Math.abs(payoutData[0].suggestedDebit - fullSalary) < 0.01, 'manual input prefilled suggestion only');
    // Manual input path preserved exactly: Lee types debit, net follows it.
    Reports.pendingSalaryPayout = { year: 2026, month: 11, employees: payoutData };
    Reports.updatePayoutDebit('Emp One', '1500');
    assert.strictEqual(payoutData[0].debitAmount, 1500, 'manual debit input stored');
    Object.assign(DataManager, {
        getEmployeesActiveInMonth: origPayoutGetters.active,
        getAttendanceByMonth: origPayoutGetters.attMonth,
        getSettings: origPayoutGetters.settings,
        getHolidays: origPayoutGetters.holidays,
        isSalaryPayoutDone: origPayoutGetters.done,
        getTotalAdvanceForEmployee: origPayoutGetters.total,
        getTotalAdvanceForEmployeeFY: origPayoutGetters.fy,
        getRemainingAdvanceBalance: origPayoutGetters.remain,
        getDebitedAdvance: origPayoutGetters.debit,
    });

    // ---------- 10) BookKeeper clear keeps every plain bill ----------
    resetState();
    const bkSandbox = {
        window: { ...global.window }, console, setTimeout, DataManager,
        App: global.App, FileStorage: global.FileStorage, localStorage: global.localStorage,
        document: { getElementById: () => null, querySelectorAll: () => [] },
        location: { reload() {} },
    };
    vm.createContext(bkSandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'bookKeeperImport.js'), 'utf8'), bkSandbox);
    const BK = bkSandbox.window.BookKeeperImport;
    assert.ok(BK, 'BookKeeperImport loaded');
    const bkInvoices = [gst(1), gst(2), plain(1), { ...plain(2), source: 'bookkeeper', bookkeeperId: 99 }];
    cloud.invoices = JSON.parse(JSON.stringify(bkInvoices));
    cloud.vouchers = [{ id: 'BK-V1', type: 'receipt', source: 'bookkeeper' },
        { id: 'V1', type: 'receipt', source: 'local', hasGst: false }];
    cloud.customers = [{ id: 'c1', name: 'Local Cust', source: 'local' },
        { id: 'c2', name: 'BK Cust', source: 'bookkeeper' }];
    setLocal('invoices', bkInvoices);
    setLocal('vouchers', cloud.vouchers);
    setLocal('customers', cloud.customers);
    setLocal('gtes_attendance', [{ id: 'a1', employee: 'Emp', date: '2026-12-01', status: 'Present' }]);
    const origGetAttendance = DataManager.getAttendance;
    DataManager.getAttendance = async () => DataManager._cache.gtes_attendance;
    const cleared = await BK.clearAllData({ reloadAfter: false, notifySuccess: false, confirmed: true });
    DataManager.getAttendance = origGetAttendance;
    assert.strictEqual(cleared, true, 'BK clear completes');
    assert.strictEqual(cloud.invoices.length, 2, 'BK GST removed, plain kept');
    assert.strictEqual(cloud.invoices.filter((i) => i.billType === 'plain').length, 2,
        'all plain kept incl BK-tagged plain');
    assert.ok(cloud.gtes_protected_core_snapshot, 'protected snapshot saved before clear');
    assert.ok(confirmMessages.length === 0, 'no double confirm when caller already confirmed');

    console.log('dangerGuardSalaryPromise: ALL TESTS PASSED');
})().catch((e) => { console.error(e); process.exit(1); });
