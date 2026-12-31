// localStorage Data Management Layer
const DataManager = {
    // Company Profile Constants
    COMPANY_PROFILE: {
        name: "Gas Tech Engineering Service",
        registeredAddress: "No.232/233, Nageshwara Road, Athipet, Chennai - 600058",
        workAddress: "236/1A, 1st Street, Nageshwara Rao Road, Athipet, Chennai - 600058",
        emails: ["gastechengservice@gmail.com", "rajmohan67raj@gmail.com"],
        phones: ["+91 96000 19839", "+91 95662 02896"],
        gstin: "33AFXPR3235A3ZF",
        pan: "AFXPR3235A",
        iec: "AFXPR3235A",
        bankDetails: {
            bankName: "Indian Overseas Bank",
            branch: "Nolambur",
            accountNo: "213902000002759",
            ifsc: "IOBA0002139"
        }
    },

    // Storage Keys
    KEYS: {
        EMPLOYEES: 'gtes_employees',
        ATTENDANCE: 'gtes_attendance',
        ATTENDANCE_BACKUP_MANIFEST: 'gtes_attendance_backup_manifest',
        HOLIDAYS: 'gtes_holidays',
        ADVANCES: 'gtes_advances',
        BONUS_PAYOUTS: 'gtes_bonus_payouts',
        EMAIL_LOGS: 'gtes_email_logs',
        SETTINGS: 'gtes_settings',
        ADMIN_PASSWORD: 'gtes_admin_password',
        VOUCHERS: 'vouchers',
        EXPENSES: 'purchases',
        INVOICES: 'invoices',
        EXPENSE_CATEGORIES: 'gtes_expense_categories',
        ESTIMATES: 'gtes_estimates',
        PURCHASE_ORDERS: 'gtes_purchase_orders',
        RECURRING_INVOICES: 'gtes_recurring_invoices',
        // Book Keeper Integration Keys
        TAX_SCHEMES: 'gtes_tax_schemes',
        CHALLANS: 'gtes_challans',
        WAREHOUSES: 'gtes_warehouses',
        INVENTORY_ITEMS: 'gtes_inventory_items',
        SERVICES: 'gtes_services',
        ACCOUNTS: 'gtes_accounts',
        JOURNAL_ENTRIES: 'gtes_journal_entries',

        INVENTORY: 'inventory',
        TASKS: 'gtes_tasks',
        BANK_ALIAS: 'gtes_bank_alias',
        BANK_LINKS: 'gtes_bank_links',
        /** Ready-to-import bank rows (not yet Import Saved) — restored when the same statement is re-opened */
        BANK_IMPORT_SESSION: 'gtes_bank_import_session',
        // Raw Data Storage (Bookkeeper Import)
        IMPORT_COLUMNS: 'gtes_import_columns',
        IMPORT_RAW: 'gtes_import_raw',
        RECYCLE_BIN: 'gtes_recycle_bin',
        JOB_CARDS: 'jobcards'
    },

    /** Never wiped by Book Keeper reset; saves blocked if data would be erased accidentally. */
    PROTECTED_CORE_KEYS: new Set(['gtes_attendance', 'invoices', 'vouchers', 'gtes_employees']),

    /** On load, union-merge local/cloud for append-heavy transactional collections only. */
    MERGE_ON_LOAD_KEYS: new Set(['invoices', 'vouchers', 'challans', 'gtes_challans', 'customers', 'purchases', 'gtes_employees', 'jobcards']),

    /**
     * Coalesce `gtes:data-changed` emissions to avoid UI refresh storms during sync/import.
     * Many saves in a row (BookKeeper import, cloud listener bursts) can otherwise trigger a
     * cascade of expensive view reloads.
     */
    _pendingDataChangedEvents: new Map(), // key -> source
    _dataChangedDispatchHandle: null,
    _saveOpsSinceYield: 0,

    /** Legacy code used 'challans'; Firebase/Electron + RTDB use KEYS.CHALLANS (gtes_challans). */
    resolveStorageKey(key) {
        return key === 'challans' ? this.KEYS.CHALLANS : key;
    },

    _normalizeGtesUsersPayload(raw) {
        if (raw == null) return raw;
        if (Array.isArray(raw)) return raw;
        if (typeof raw !== 'object') return [];
        return Object.entries(raw)
            .map(([k, v]) => {
                if (!v || typeof v !== 'object') return null;
                const normalized = { ...v };
                // If it's a map (Firebase ID as key), ensure id and username are populated
                if (normalized.id == null || normalized.id === '') normalized.id = k;
                if (normalized.username == null || normalized.username === '') normalized.username = k;
                return normalized;
            })
            .filter(Boolean);
    },

    _normalizeKeyToken(s) {
        return String(s || '')
            .trim()
            .toLowerCase()
            .replace(/\s+/g, ' ');
    },

    /** Normalize bill/invoice numbers so "080", "0080", "INV-080" match for dedupe. */
    _normalizeDocNumberKey(raw) {
        let s = String(raw || '').trim().toUpperCase();
        if (!s) return '';
        const gtes = s.match(/GTES\/\d{2}-\d{2}\/(.+)$/i);
        if (gtes) s = gtes[1];
        s = s.replace(/^INV[-/]?/i, '').replace(/^NB[-/]?/i, '');
        const digits = s.replace(/\D/g, '');
        if (digits) {
            const trimmed = digits.replace(/^0+/, '') || '0';
            return trimmed;
        }
        return s.replace(/[^A-Z0-9]/g, '');
    },

    /** Plain (non-GST) vs GST class so same-number bills never collapse in merge. */
    _invoiceBillClass(item) {
        if (!item || typeof item !== 'object') return 'gst';
        const bt = String(item.billType || '').toLowerCase();
        if (bt === 'plain') return 'plain';
        if (bt === 'gst') return 'gst';
        const t = String(item.type || '').toLowerCase();
        if (t.includes('non-gst') || t === 'without-bill' || t.endsWith('-plain')) return 'plain';
        if (/INV-NB-/i.test(String(item.invoiceNo || item.id || ''))) return 'plain';
        if (item.hasGst === false) return 'plain';
        return 'gst';
    },

    _isEmptyMergeValue(v) {
        return v === undefined || v === null || v === ''
            || (Array.isArray(v) && v.length === 0)
            || (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
    },

    /**
     * Field-level union of two copies of one record. Newer copy wins per field,
     * but an empty newer field NEVER blanks out an existing value (old customer
     * details / entries must not be lost). Payment/allocation arrays are unioned.
     */
    _mergeRecordFields(prev, item) {
        const pt = Date.parse(prev.updatedAt || prev.createdAt || 0) || 0;
        const nt = Date.parse(item.updatedAt || item.createdAt || 0) || 0;
        const newer = nt >= pt ? item : prev;
        const older = nt >= pt ? prev : item;
        const out = { ...older, ...newer };
        Object.keys(older).forEach((k) => {
            if (this._isEmptyMergeValue(newer[k]) && !this._isEmptyMergeValue(older[k])) out[k] = older[k];
        });
        ['payments', 'paymentEntries', 'allocations', 'linkedInvoices'].forEach((k) => {
            const a = Array.isArray(older[k]) ? older[k] : [];
            const b = Array.isArray(newer[k]) ? newer[k] : [];
            if (!a.length || !b.length) return;
            const seen = new Set(); const union = [];
            [...a, ...b].forEach((entry) => {
                const key = entry && typeof entry === 'object'
                    ? String(entry.id || entry.paymentId || JSON.stringify(entry))
                    : String(entry);
                if (!seen.has(key)) { seen.add(key); union.push(entry); }
            });
            out[k] = union;
        });
        return out;
    },

    /**
     * Stable merge key for invoices/vouchers/customers (used by union-merge and post-load dedupe).
     */
    _financialRecordMergeKey(item, storageKey = null) {
        if (!item || typeof item !== 'object') return null;
        if (storageKey === 'vouchers') {
            const bk = item.bookkeeperId != null ? String(item.bookkeeperId).trim() : '';
            if (bk) return `bk:${bk}`;
        }
        if (storageKey === 'invoices') {
            const bk = item.bookkeeperId != null ? String(item.bookkeeperId).trim() : '';
            if (bk) return `ibk:${bk}`;
            const bkn = item.bookkeeperVchNo != null ? String(item.bookkeeperVchNo).trim() : '';
            if (bkn) return `ibkv:${bkn}`;
            const noKey = this._normalizeDocNumberKey(item.invoiceNo || item.billNo || item.vch_no || item.id);
            if (noKey) {
                const party = this._normalizeKeyToken(
                    item.customerId || item.partyId || item.customerName || item.vendor || ''
                );
                const cls = this._invoiceBillClass(item);
                if (party) return `inv:${cls}|${party}|${noKey}`;
                return `invno:${cls}|${noKey}`;
            }
        }
        if (storageKey === 'gtes_users') {
            const un = String(item.username || '').trim().toLowerCase();
            if (un) return `user:${un}`;
        }
        if (storageKey === 'customers') {
            const bka = item.bookkeeperAccountId != null ? String(item.bookkeeperAccountId).trim() : '';
            if (bka) return `bka:${bka}`;
            const bki = item.bookkeeperId != null ? String(item.bookkeeperId).trim() : '';
            if (bki) return `bki:${bki}`;
            const gst = String(item.gstin || '')
                .replace(/\s/g, '')
                .toUpperCase();
            if (gst.length === 15) return `gst:${gst}`;
            const n = this._normalizeKeyToken(item.name);
            const src = String(item.source || '').toLowerCase();
            if (n && (src === 'bookkeeper' || src === 'bookkeeper_service_table')) {
                return `bkn:${n}`;
            }
            const at = this._normalizeKeyToken(item.accountType || item.type || 'customer');
            if (n) return `cn:${at}|${n}`;
        }
        const id = item.id;
        if (id === undefined || id === null || id === '') return null;
        return `id:${String(id)}`;
    },

    _dedupeFinancialRecords(arr, storageKey = null) {
        if (!Array.isArray(arr) || !storageKey) return arr;
        if (storageKey !== 'invoices' && storageKey !== 'vouchers' && storageKey !== 'customers') return arr;
        const map = new Map();
        arr.forEach((item) => {
            const idKey = this._financialRecordMergeKey(item, storageKey);
            if (!idKey) return;
            const prev = map.get(idKey);
            if (!prev) {
                map.set(idKey, item);
                return;
            }
            map.set(idKey, this._mergeRecordFields(prev, item));
        });
        // Records without a merge key are kept, never dropped.
        const unkeyed = arr.filter((item) => !this._financialRecordMergeKey(item, storageKey));
        return [...Array.from(map.values()), ...unkeyed];
    },

    /** Book Keeper import row (BK id / bookkeeper source). */
    isBookkeeperFinancialRow(row, storageKey = null) {
        if (!row || typeof row !== 'object') return false;
        if (row.source === 'bookkeeper' || row.source === 'seed' || row.bookkeeperId) return true;
        const idStr = String(row.id != null ? row.id : '');
        if (storageKey === 'vouchers' && idStr && /^(BK-|vch_bk-)/i.test(idStr)) return true;
        return false;
    },

    isLocalProtectedFinancialRow(row) {
        if (!row || typeof row !== 'object') return false;
        const s = String(row.source || '').toLowerCase();
        return s === 'local' || s === 'mjsprime' || s === 'manual';
    },

    isProtectedStorageKey(key) {
        const sk = this.resolveStorageKey(key);
        return this.PROTECTED_CORE_KEYS.has(sk);
    },

    /**
     * Block accidental wipe of attendance / invoices / vouchers (e.g. bad restore, empty sync).
     * @returns {{ ok: boolean, reason?: string }}
     */
    /** Keys where no record may ever be lost by a stale-device save. */
    PRESERVE_ALL_KEYS: new Set(['invoices', 'vouchers', 'customers']),

    _plainBillCount(arr) {
        return (Array.isArray(arr) ? arr : []).filter((r) => this._invoiceBillClass(r) === 'plain').length;
    },

    /** Book Keeper invoice row (source / bookkeeperId / BK-INV id). */
    _isBkInvoiceRow(row) {
        if (!row || typeof row !== 'object') return false;
        if (this.isBookkeeperFinancialRow(row, 'invoices')) return true;
        return /^BK-/i.test(String(row.id || '').trim());
    },

    /** Plain (non-GST) or non-Book-Keeper invoice: must survive BK-only writes. */
    _isPlainOrNonBkInvoice(row) {
        if (!row || typeof row !== 'object') return false;
        return this._invoiceBillClass(row) === 'plain' || !this._isBkInvoiceRow(row);
    },

    _nonBkInvoiceCount(arr) {
        return (Array.isArray(arr) ? arr : []).filter((r) => r && typeof r === 'object' && !this._isBkInvoiceRow(r)).length;
    },

    /**
     * Union-merge `primary` with every plain / non-Book-Keeper row from
     * `preserveFrom` that primary is missing. Book Keeper rows come only from
     * primary, so a BK row deleted in the backup still prunes, while plain
     * bills (which Book Keeper never holds) can never be wiped by a BK-only
     * array. Plain count of the result is never below either input.
     */
    preservePlainNonBkInvoices(primary, preserveFrom) {
        const base = Array.isArray(primary) ? primary : [];
        const ref = Array.isArray(preserveFrom) ? preserveFrom : [];
        const keep = ref.filter((r) => this._isPlainOrNonBkInvoice(r));
        if (!keep.length) return base;
        let merged = this._mergeRecordArraysById(keep, base, 'invoices');
        // Guard: never drop plain count versus either side.
        const plainFloor = Math.max(this._plainBillCount(base), this._plainBillCount(ref));
        if (this._plainBillCount(merged) < plainFloor) {
            const seen = new Set(merged.map((r) => this._financialRecordMergeKey(r, 'invoices') || `id:${r && r.id}`));
            const missing = [...base, ...ref].filter((r) => this._invoiceBillClass(r) === 'plain'
                && !seen.has(this._financialRecordMergeKey(r, 'invoices') || `id:${r && r.id}`));
            merged = [...merged, ...missing];
        }
        return merged;
    },

    /**
     * Guard: a save must never reduce bill / payment-entry / customer count
     * versus the fresh cloud copy, unless the user explicitly deleted in the
     * UI (allowShrink) or an admin restore/reset path flagged it.
     */
    _guardPreserveAllSave(storageKey, payload, cloudExisting, options = {}) {
        if (!this.PRESERVE_ALL_KEYS.has(storageKey)) return { ok: true };
        if (options.allowShrink === true || options.allowProtectedWipe === true || options.bkResetSweep === true) {
            return { ok: true };
        }
        if (!Array.isArray(cloudExisting) || !Array.isArray(payload)) return { ok: true };
        if (options.allowBkPrune === true && storageKey === 'invoices') {
            // Book Keeper import may prune BK rows deleted in the backup, but
            // plain / non-BK bills must never drop versus cloud.
            if (this._plainBillCount(payload) < this._plainBillCount(cloudExisting)
                || this._nonBkInvoiceCount(payload) < this._nonBkInvoiceCount(cloudExisting)) {
                return { ok: false, reason: 'Refusing to save invoices: plain (non-GST) bill count would drop versus cloud. Reload the app and try again.' };
            }
            return { ok: true };
        }
        if (payload.length < cloudExisting.length) {
            return { ok: false, reason: `Refusing to save ${storageKey}: ${payload.length} record(s) would overwrite ${cloudExisting.length} in cloud. Old bills/payments/customers must not be lost. Reload the app and try again.` };
        }
        if (storageKey === 'invoices' && this._plainBillCount(payload) < this._plainBillCount(cloudExisting)) {
            return { ok: false, reason: 'Refusing to save invoices: plain (non-GST) bill count would drop versus cloud. Reload the app and try again.' };
        }
        return { ok: true };
    },

    /** Record count for danger-dialog / guard comparisons (arrays, object-maps, scalars). */
    _recordCount(value) {
        if (Array.isArray(value)) return value.length;
        if (value != null && typeof value === 'object') return Object.keys(value).length;
        return value == null ? 0 : 1;
    },

    /**
     * Guard for clear / reset / replace-all restore / cloud export-import.
     * Blocks empty or stale overwrites and any plain-bill drop. A deliberate
     * restore may shrink a little (allowIntentionalShrink, after the counts
     * confirm + snapshot in guardDangerousReplace), but never drastically:
     * below half of a dataset of 20+ rows is treated as the wrong/stale file.
     */
    evaluateDangerousReplace(storageKey, incoming, existing, options = {}) {
        const key = this.resolveStorageKey(storageKey);
        const existingCount = this._recordCount(existing);
        const incomingCount = this._recordCount(incoming);
        const plainExisting = key === 'invoices' ? this._plainBillCount(existing) : null;
        const plainIncoming = key === 'invoices' ? this._plainBillCount(incoming) : null;
        const reasons = [];
        if (existingCount > 0 && incomingCount === 0) {
            reasons.push(`${key}: incoming data is empty but ${existingCount} record(s) exist now — refusing to wipe.`);
        } else if (incomingCount < existingCount) {
            if (options.allowIntentionalShrink !== true) {
                reasons.push(`${key}: ${incomingCount} incoming record(s) would overwrite ${existingCount} existing — stale/partial data refused. Sync/reload first, then retry.`);
            } else if (existingCount >= 20 && incomingCount < Math.ceil(existingCount / 2)) {
                reasons.push(`${key}: ${incomingCount} incoming record(s) vs ${existingCount} existing is a drastic drop — refusing (wrong or stale backup?).`);
            }
        }
        if (plainExisting != null && plainIncoming < plainExisting) {
            reasons.push(`invoices: plain (non-GST) bills would drop from ${plainExisting} to ${plainIncoming} — plain bills must never be lost.`);
        }
        return {
            ok: reasons.length === 0,
            reasons,
            key,
            existingCount,
            incomingCount,
            plainExisting,
            plainIncoming,
        };
    },

    _dangerCountLines(entries) {
        return entries.map((e) => {
            const plain = e.plainExisting != null
                ? ` (plain ${e.plainExisting} → ${e.plainIncoming})` : '';
            return `• ${e.label || e.key}: ${e.existingCount} → ${e.incomingCount}${plain}`;
        }).join('\n');
    },

    /**
     * Snapshot whole datasets before a dangerous replace, using the same
     * localStorage + FileStorage (disk/cloud) mechanism as the protected-core
     * snapshot. Throws if the snapshot could not be stored anywhere, so the
     * caller aborts instead of proceeding without a way back.
     */
    async snapshotDatasetsBeforeDanger(keys, reason = 'danger_replace', datasetsByKey = null) {
        const datasets = {};
        const counts = {};
        for (const rawKey of keys || []) {
            const key = this.resolveStorageKey(rawKey);
            let data;
            if (datasetsByKey && Object.prototype.hasOwnProperty.call(datasetsByKey, rawKey)) {
                data = datasetsByKey[rawKey];
            } else if (datasetsByKey && Object.prototype.hasOwnProperty.call(datasetsByKey, key)) {
                data = datasetsByKey[key];
            } else {
                data = await this.loadData(key);
                if (data == null) data = this.getData(key);
            }
            datasets[key] = data == null ? [] : data;
            counts[key] = this._recordCount(datasets[key]);
        }
        const snap = {
            createdAt: new Date().toISOString(),
            reason: String(reason || 'danger_replace'),
            counts,
            datasets,
        };
        let stored = false;
        try {
            localStorage.setItem('gtes_pre_danger_snapshot', JSON.stringify(snap));
            stored = true;
        } catch (e) {
            console.warn('[DataManager] pre-danger snapshot localStorage failed:', e);
        }
        try {
            if (typeof FileStorage !== 'undefined' && FileStorage.saveData) {
                const ok = await FileStorage.saveData('gtes_pre_danger_snapshot', snap);
                if (ok !== false) stored = true;
                if (FileStorage.flushPendingCloudWrites) {
                    await FileStorage.flushPendingCloudWrites(5000);
                }
            }
        } catch (e) {
            console.warn('[DataManager] pre-danger snapshot save failed:', e);
        }
        if (!stored) {
            throw new Error('Pre-action snapshot could not be saved — action stopped so no data is lost.');
        }
        snap.stored = true;
        return snap;
    },

    /**
     * Full danger gate: count-drop evaluation → confirm dialog showing
     * existing → incoming counts → pre-action snapshot. Returns
     * { ok:false, blocked|cancelled, reasons } without touching data, or
     * { ok:true, snapshot, evaluations } when it is safe to proceed.
     * entries: [{ key, label?, incoming, existing }]
     */
    async guardDangerousReplace(options = {}) {
        const entries = Array.isArray(options.entries) ? options.entries : [];
        const evaluations = entries.map((e) => ({
            ...this.evaluateDangerousReplace(e.key, e.incoming, e.existing, options),
            label: e.label,
        }));
        const blocked = evaluations.filter((e) => !e.ok);
        if (blocked.length) {
            const reasons = blocked.flatMap((e) => e.reasons);
            const msg = `⛔ Blocked for data safety:\n${reasons.join('\n')}\n\nNo data was changed.`;
            console.warn('[DataManager] Dangerous replace blocked:', reasons);
            if (typeof App !== 'undefined' && App.showNotification) {
                App.showNotification(msg, 'error');
            }
            return { ok: false, blocked: true, reasons, evaluations };
        }
        if (options.confirm !== false) {
            const title = options.title || 'Replace existing data?';
            const message = `${title}\n\nRecord counts (existing → incoming):\n`
                + `${this._dangerCountLines(evaluations)}\n\n`
                + 'A snapshot of the existing data will be saved first. Continue?';
            let confirmed = false;
            if (typeof App !== 'undefined' && typeof App.confirmAction === 'function') {
                confirmed = await App.confirmAction(message);
            }
            if (!confirmed) return { ok: false, cancelled: true, evaluations };
        }
        let snapshot = null;
        if (options.snapshot !== false) {
            const keys = options.snapshotKeys || entries.map((e) => e.key);
            snapshot = await this.snapshotDatasetsBeforeDanger(
                keys, options.reason || 'danger_replace', options.snapshotDatasets || null);
            // Verify the snapshot actually holds the protected rows at risk.
            for (const e of evaluations) {
                const snapCount = snapshot.counts[e.key];
                if (e.existingCount > 0 && (snapCount == null || snapCount === 0)
                    && this.isProtectedStorageKey(e.key)) {
                    throw new Error(`Pre-action snapshot for ${e.key} is empty — action stopped, no data changed.`);
                }
            }
        }
        return { ok: true, snapshot, evaluations };
    },

    _guardProtectedDatasetSave(storageKey, payload, options = {}) {
        if (!this.isProtectedStorageKey(storageKey)) return { ok: true };
        if (options.allowProtectedWipe === true || options.bkResetSweep === true) return { ok: true };
        // allowBkPrune payload is pre-merge; plain / non-BK rows are unioned
        // back from fresh cloud in saveData and plain-guarded there.
        if (options.allowBkPrune === true && storageKey === 'invoices') return { ok: true };

        let prev = this._cache[storageKey];
        if (!Array.isArray(prev)) {
            try {
                prev = this.getData(storageKey);
            } catch (_) { /* ignore */ }
        }
        if (!Array.isArray(prev)) prev = [];
        const next = Array.isArray(payload) ? payload : (payload == null ? [] : null);
        if (next === null) return { ok: true };
        const prevLen = prev.length;
        const nextLen = next.length;
        if (prevLen > 0 && nextLen === 0) {
            return {
                ok: false,
                reason: `Refusing to erase all ${storageKey} (${prevLen} record(s)). Use Admin restore or pass allowProtectedWipe.`,
            };
        }
        if (prevLen >= 50 && nextLen < Math.max(5, Math.floor(prevLen * 0.05))) {
            return {
                ok: false,
                reason: `Refusing to drop ${storageKey} from ${prevLen} to ${nextLen} rows (possible accidental wipe).`,
            };
        }
        return { ok: true };
    },

    _stampAttendanceRecordsLocal(records) {
        if (!Array.isArray(records)) return [];
        return records.map((r) => {
            if (!r || typeof r !== 'object') return r;
            if (String(r.source || '').toLowerCase() === 'bookkeeper') return r;
            return { ...r, source: 'local' };
        });
    },

    /**
     * Snapshot GTES core data before Book Keeper reset (local invoices/vouchers + full attendance).
     */
    async snapshotProtectedCoreData(reason = 'bk_reset') {
        let invoices = this.getData('invoices') || [];
        let vouchers = this.getData('vouchers') || [];
        if (!Array.isArray(invoices)) invoices = [];
        if (!Array.isArray(vouchers)) vouchers = [];
        // Keep every plain bill / plain payment entry in the snapshot, even
        // if a stray Book Keeper tag ended up on the row.
        invoices = invoices.filter((i) => this._invoiceBillClass(i) === 'plain'
            || !this.isBookkeeperFinancialRow(i, 'invoices'));
        vouchers = vouchers.filter((v) => (v && v.hasGst === false)
            || !this.isBookkeeperFinancialRow(v, 'vouchers'));
        const attendance = await this.getAttendance();
        const snap = {
            createdAt: new Date().toISOString(),
            reason: String(reason || 'snapshot'),
            invoices,
            vouchers,
            attendance: Array.isArray(attendance) ? attendance : [],
        };
        let stored = false;
        try {
            localStorage.setItem('gtes_protected_core_snapshot', JSON.stringify(snap));
            stored = true;
        } catch (e) {
            console.warn('[DataManager] snapshot localStorage failed:', e);
        }
        try {
            if (typeof FileStorage !== 'undefined' && FileStorage.saveData) {
                const ok = await FileStorage.saveData('gtes_protected_core_snapshot', snap);
                if (ok !== false) stored = true;
            }
        } catch (e) {
            console.warn('[DataManager] snapshot cloud save failed:', e);
        }
        snap.stored = stored;
        return snap;
    },

    /** Load the last protected-core snapshot without changing any data. */
    async loadProtectedCoreSnapshot() {
        let snap = null;
        try {
            const raw = localStorage.getItem('gtes_protected_core_snapshot');
            if (raw) snap = JSON.parse(raw);
        } catch (_) { /* ignore */ }
        if (!snap && typeof FileStorage !== 'undefined') {
            try {
                snap = await FileStorage.loadData('gtes_protected_core_snapshot');
            } catch (_) { /* ignore */ }
        }
        return (snap && typeof snap === 'object') ? snap : null;
    },

    /**
     * Restore last protected snapshot (invoices, vouchers, attendance).
     * The snapshot holds only non-Book-Keeper invoices/vouchers, so this
     * UNION-merges it into current data — it must never replace-all and
     * wipe GST/BK bills, payment entries, or newer attendance.
     */
    async restoreProtectedCoreSnapshot() {
        const snap = await this.loadProtectedCoreSnapshot();
        if (!snap) {
            throw new Error('No protected snapshot found. Run Book Keeper reset once (creates snapshot) or export a backup.');
        }
        const snapInvoices = (Array.isArray(snap.invoices) ? snap.invoices : []).map((i) =>
            i && typeof i === 'object' ? { ...i, source: 'local' } : i
        );
        const snapVouchers = (Array.isArray(snap.vouchers) ? snap.vouchers : []).map((v) =>
            v && typeof v === 'object' ? { ...v, source: 'local' } : v
        );
        const snapAttendance = this._stampAttendanceRecordsLocal(snap.attendance || []);

        const curInvoices = await this.loadData('invoices');
        const curVouchers = await this.loadData('vouchers');
        const curAttendance = await this.getAttendance();
        const invoices = this.preservePlainNonBkInvoices(
            this._mergeRecordArraysById(
                Array.isArray(curInvoices) ? curInvoices : [], snapInvoices, 'invoices'),
            Array.isArray(curInvoices) ? curInvoices : []);
        const vouchers = this._mergeRecordArraysById(
            Array.isArray(curVouchers) ? curVouchers : [], snapVouchers, 'vouchers');
        // Attendance: union by employee+date, current row wins on conflict.
        const attByKey = new Map();
        snapAttendance.forEach((r) => {
            if (r && typeof r === 'object') attByKey.set(`${r.employee || ''}|${String(r.date || '').slice(0, 10)}`, r);
        });
        (Array.isArray(curAttendance) ? curAttendance : []).forEach((r) => {
            if (r && typeof r === 'object') attByKey.set(`${r.employee || ''}|${String(r.date || '').slice(0, 10)}`, r);
        });
        const attendance = Array.from(attByKey.values());

        const guard = this.evaluateDangerousReplace('invoices', invoices, curInvoices);
        if (!guard.ok) throw new Error(guard.reasons.join(' '));

        await this.snapshotDatasetsBeforeDanger(
            ['invoices', 'vouchers', this.KEYS.ATTENDANCE], 'before_protected_snapshot_restore',
            { invoices: curInvoices || [], vouchers: curVouchers || [], [this.KEYS.ATTENDANCE]: curAttendance || [] });

        const okInv = await this.saveData('invoices', invoices, { skipPreSaveMerge: true });
        const okVch = await this.saveData('vouchers', vouchers, { skipPreSaveMerge: true });
        const okAtt = await this.saveData(this.KEYS.ATTENDANCE, attendance, { skipPreSaveMerge: true });
        if (okInv === false || okVch === false || okAtt === false) {
            throw new Error('Snapshot restore was blocked by a data-safety guard. No dataset was replaced; reload and try again.');
        }
        if (typeof FileStorage !== 'undefined' && FileStorage.flushPendingCloudWrites) {
            await FileStorage.flushPendingCloudWrites(5000);
        }
        return {
            invoices: invoices.length,
            vouchers: vouchers.length,
            attendance: attendance.length,
            snapshotInvoices: snapInvoices.length,
            snapshotVouchers: snapVouchers.length,
            snapshotAttendance: snapAttendance.length,
            createdAt: snap.createdAt,
        };
    },

    /**
     * Filter invoices/vouchers for restore or display scope: all | gst | plain | purchase.
     * Plain/GST restore excludes Book Keeper rows (BK-* / source bookkeeper).
     */
    filterRowsByAccountingScope(rows, storageKey, scope = 'all') {
        const list = Array.isArray(rows) ? rows : [];
        const sc = String(scope || 'all').toLowerCase();
        if (sc === 'all') return list;
        const IM = typeof InvoiceManager !== 'undefined' ? InvoiceManager : null;
        const VU = typeof VouchersUI !== 'undefined' ? VouchersUI : null;
        if (storageKey === 'invoices') {
            return list.filter((inv) => {
                if (this.isBookkeeperFinancialRow(inv, 'invoices')) return false;
                if (sc === 'gst') {
                    return IM && typeof IM.isGstSalesListRow === 'function' ? IM.isGstSalesListRow(inv) : false;
                }
                if (sc === 'plain') {
                    return IM && typeof IM.isPlainSalesListRow === 'function' ? IM.isPlainSalesListRow(inv) : false;
                }
                if (sc === 'purchase') {
                    const t = String(inv.type || '').toLowerCase();
                    return t.includes('purchase');
                }
                return true;
            });
        }
        if (storageKey === 'vouchers') {
            return list.filter((v) => {
                if (this.isBookkeeperFinancialRow(v, 'vouchers')) return false;
                if (sc === 'purchase') {
                    return v.type === 'payment' && v.isPurchase !== false &&
                        !(VU && typeof VU._isBookkeeperPurchaseReturnPaymentVoucher === 'function' &&
                            VU._isBookkeeperPurchaseReturnPaymentVoucher(v));
                }
                if (v.type !== 'receipt') return false;
                if (sc === 'gst') {
                    if (v.hasGst === true) return true;
                    if (VU && typeof VU._receiptDerivedHasGst === 'function') {
                        const invs = this.getData('invoices') || [];
                        return VU._receiptDerivedHasGst(v, invs);
                    }
                    return v.hasGst !== false;
                }
                if (sc === 'plain') {
                    if (v.hasGst === false) return true;
                    if (VU && typeof VU._receiptDerivedHasGst === 'function') {
                        const invs = this.getData('invoices') || [];
                        return !VU._receiptDerivedHasGst(v, invs);
                    }
                    return v.hasGst === false;
                }
                return true;
            });
        }
        return list;
    },

    /**
     * Tag all non–Book Keeper invoices/vouchers as source=local (plain + GST created in GTES).
     * @returns {{ invoices: number, vouchers: number }}
     */
    tagAllAppFinancialRecordsAsLocal(options = {}) {
        const onlyUntagged = options.onlyUntagged !== false;
        let invTagged = 0;
        let vchTagged = 0;

        let invoices = this.getData('invoices') || [];
        if (!Array.isArray(invoices)) invoices = [];
        let invChanged = false;
        invoices = invoices.map((inv) => {
            if (!inv || this.isBookkeeperFinancialRow(inv, 'invoices')) return inv;
            if (onlyUntagged && this.isLocalProtectedFinancialRow(inv)) return inv;
            invTagged++;
            invChanged = true;
            return { ...inv, source: 'local', updatedAt: new Date().toISOString() };
        });

        let vouchers = this.getData('vouchers') || [];
        if (!Array.isArray(vouchers)) vouchers = [];
        let vchChanged = false;
        vouchers = vouchers.map((v) => {
            if (!v || this.isBookkeeperFinancialRow(v, 'vouchers')) return v;
            if (onlyUntagged && this.isLocalProtectedFinancialRow(v)) return v;
            vchTagged++;
            vchChanged = true;
            const out = { ...v, source: 'local', updatedAt: new Date().toISOString() };
            if (v.type === 'receipt' && v.hasGst === undefined) out.hasGst = false;
            return out;
        });

        if (invChanged) {
            this._cache.invoices = invoices;
            this._trustedCacheKeys.add('invoices');
        }
        if (vchChanged) {
            this._cache.vouchers = vouchers;
            this._trustedCacheKeys.add('vouchers');
        }
        return { invoices: invTagged, vouchers: vchTagged, invChanged, vchChanged, invoices, vouchers };
    },

    /** @deprecated alias */
    tagPlainFinancialRecordsAsLocal(options = {}) {
        return this.tagAllAppFinancialRecordsAsLocal(options);
    },

    async tagAttendanceRecordsAsLocal() {
        let attendance = await this.getAttendance();
        const stamped = this._stampAttendanceRecordsLocal(attendance);
        const changed = stamped.length !== attendance.length ||
            stamped.some((r, i) => (r.source || '') !== (attendance[i] && attendance[i].source));
        if (changed) {
            await this.saveData(this.KEYS.ATTENDANCE, stamped, { skipPreSaveMerge: true });
        }
        return { count: stamped.length, changed };
    },

    /**
     * Union-merge two record arrays. Vouchers: prefer bookkeeperId (BK-*) as key so repeating vch_no
     * (e.g. "110") from different parties does not collapse into one row during sync.
     */
    _mergeRecordArraysById(localArr, cloudArr, storageKey = null) {
        const a = Array.isArray(localArr) ? localArr : [];
        const b = Array.isArray(cloudArr) ? cloudArr : [];
        const map = new Map();
        const mergeKey = (item) => this._financialRecordMergeKey(item, storageKey);
        const unkeyed = [];
        const byId = new Map();
        const take = (item) => {
            const idKey = mergeKey(item);
            if (!idKey) { unkeyed.push(item); return; }
            // Same stable id = same record even if merge key changed
            // (e.g. customer gained/lost GSTIN field) — merge, don't duplicate.
            const rawId = item && item.id != null && item.id !== '' ? String(item.id) : null;
            const prevKey = map.has(idKey) ? idKey : (rawId && byId.has(rawId) ? byId.get(rawId) : null);
            if (!prevKey) {
                map.set(idKey, item);
                if (rawId) byId.set(rawId, idKey);
                return;
            }
            map.set(prevKey, this._mergeRecordFields(map.get(prevKey), item));
            if (rawId) byId.set(rawId, prevKey);
        };
        a.forEach(take);
        b.forEach(take);
        return [...Array.from(map.values()), ...unkeyed];
    },

    // Default Settings
    DEFAULT_SETTINGS: {
        otRate: 200, // OT rate per hour (for fixed rate method)
        otCalculationMethod: 'salaryBased', // 'salaryBased' or 'fixedRate'
        sOtCalculationMethod: 'salaryBased8', // Standard OT: salary / 30 / 8 (fixed 30 days)
        hOtCalculationMethod: 'salaryBased8', // Holiday OT: salary / 30 / 8 (fixed 30 days)
        financialYearStart: 4, // April (month index 3, but we use 4 for April)
        defaultAdminPassword: 'admin123',
        // Track salary payout status per month (key: "year_monthIndex")
        salaryPayouts: {}
    },

    // Device ID for tracking changes (used for sync and audit)
    _deviceId: null,
    /** Above this JSON length, skip localStorage and mirror only to IndexedDB (leaves room for Firebase SDK keys). */
    LOCALSTORAGE_JSON_MAX_CHARS: 380000,

    /**
     * Realtime Database often stores JSON arrays as { "0": row, "1": row }.
     * Coerce to a real Array so getAttendance / getEmployees stay correct.
     */
    coerceJsonArray(val) {
        if (Array.isArray(val)) return val;
        if (val != null && typeof val === 'object') {
            return Object.keys(val)
                .sort((a, b) => parseInt(a, 10) - parseInt(b, 10))
                .map((k) => val[k])
                .filter((x) => x != null);
        }
        return [];
    },

    _cache: {}, // Memory cache for synchronous access when localStorage fails quota
    /** Keys that have completed a full `loadData` this session — avoids re-fetching Firebase on every getAttendance/getEmployees call */
    _trustedCacheKeys: new Set(),
    /** `getAttendanceByMonth(year, month)` results; cleared when attendance is saved or cache invalidated */
    _attendanceByMonthCache: new Map(),
    _db: null,  // IndexedDB instance

    /**
     * Initialize IndexedDB for large storage
     */
    async initDB() {
        if (this._db) return this._db;
        return new Promise((resolve, reject) => {
            const request = indexedDB.open('MJSPrimeLogicDB', 1);
            request.onerror = () => reject('IDB Error');
            request.onsuccess = (e) => {
                this._db = e.target.result;
                resolve(this._db);
            };
            request.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains('largeData')) {
                    db.createObjectStore('largeData');
                }
            };
        });
    },

    async saveToIDB(key, value) {
        try {
            const db = await this.initDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('largeData', 'readwrite');
                const store = tx.objectStore('largeData');
                const request = store.put(value, key);
                request.onsuccess = () => resolve(true);
                request.onerror = () => reject(false);
            });
        } catch(e) { return false; }
    },

    async getFromIDB(key) {
        try {
            const db = await this.initDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('largeData', 'readonly');
                const store = tx.objectStore('largeData');
                const request = store.get(key);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(null);
            });
        } catch(e) { return null; }
    },

    /**
     * Remove a key from the IndexedDB "largeData" store (used when a collection was mirrored
     * out of localStorage to avoid the empty-cloud+IDB rehydration path reviving old rows).
     */
    async removeFromIDB(key) {
        try {
            const db = await this.initDB();
            return new Promise((resolve) => {
                const tx = db.transaction('largeData', 'readwrite');
                const store = tx.objectStore('largeData');
                const request = store.delete(key);
                request.onsuccess = () => resolve(true);
                request.onerror = () => resolve(false);
            });
        } catch (e) {
            return false;
        }
    },

    /**
     * Drop memory cache, localStorage, and IDB for a key so the next write is authoritative.
     * Call before saveData in BookKeeper "Reset" after computing the replacement array in memory.
     */
    async wipeKeyMirrorsForReset(key) {
        const storageKey = this.resolveStorageKey(key);
        this.invalidateDataCache(key);
        try {
            localStorage.removeItem(storageKey);
        } catch (_) { /* ignore */ }
        if (storageKey === this.KEYS.CHALLANS) {
            try { localStorage.removeItem('challans'); } catch (_) { /* ignore */ }
        }
        await this.removeFromIDB(storageKey);
        if (storageKey === this.KEYS.CHALLANS) {
            await this.removeFromIDB('challans');
        }
        return true;
    },

    /** Keep a copy in localStorage only for smaller payloads; large data → IndexedDB to avoid QuotaExceededError for Firebase. */
    async _mirrorToLocalOrIDB(key, data) {
        try {
            const s = JSON.stringify(data);
            if (s.length > this.LOCALSTORAGE_JSON_MAX_CHARS) {
                try { localStorage.removeItem(key); } catch (_) { /* ignore */ }
                await this.saveToIDB(key, data);
                return;
            }
            try {
                localStorage.setItem(key, s);
            } catch (e) {
                if (e.name === 'QuotaExceededError' || e.code === 22) {
                    console.warn(`[DataManager] localStorage full for '${key}'; mirroring to IndexedDB.`);
                    try { localStorage.removeItem(key); } catch (_) { /* ignore */ }
                    await this.saveToIDB(key, data);
                } else {
                    throw e;
                }
            }
        } catch (e) {
            console.error(`[DataManager] _mirrorToLocalOrIDB('${key}'):`, e);
        }
    },

    /**
     * Get or create a unique device ID
     * Stored in localStorage to persist across sessions
     */
    getDeviceId() {
        if (this._deviceId) return this._deviceId;

        let deviceId = localStorage.getItem('gtes_device_id');
        if (!deviceId) {
            deviceId = 'device_' + Math.random().toString(36).substring(2, 15) +
                Math.random().toString(36).substring(2, 15);
            localStorage.setItem('gtes_device_id', deviceId);
        }
        this._deviceId = deviceId;
        return deviceId;
    },

    /**
     * Add timestamp metadata to a record
     * @param {Object} record - The record to add metadata to
     * @returns {Object} - Record with updatedAt and updatedBy fields
     */
    addTimestamp(record) {
        if (!record || typeof record !== 'object') return record;

        return {
            ...record,
            updatedAt: new Date().toISOString(),
            updatedBy: this.getDeviceId()
        };
    },

    /**
     * Add timestamps to an array of records
     */
    addTimestamps(records) {
        if (!Array.isArray(records)) return records;
        return records.map(record => this.addTimestamp(record));
    },

    // Initialize data storage
    /** Core + background keys used by init prefetch and sync reload */
    /** Financial keys reloaded on Sync Now (skip inventory/challans until those views open). */
    getSyncPriorityReloadKeys() {
        const K = this.KEYS || {};
        return [...new Set([
            'customers',
            'invoices',
            'vouchers',
            'purchases',
            'gtes_expenses',
            K.EXPENSES,
            K.ATTENDANCE,
            K.JOB_CARDS
        ].filter(Boolean))];
    },

    getDataLoadKeyGroups() {
        return {
            core: [
                this.KEYS.ADMIN_PASSWORD,
                this.KEYS.SETTINGS,
                'gtes_users'
            ],
            background: [
                this.KEYS.ATTENDANCE,
                this.KEYS.HOLIDAYS,
                this.KEYS.ADVANCES,
                this.KEYS.BONUS_PAYOUTS,
                this.KEYS.EMAIL_LOGS,
                this.KEYS.EXPENSES,
                this.KEYS.EXPENSE_CATEGORIES,
                this.KEYS.ESTIMATES,
                this.KEYS.PURCHASE_ORDERS,
                this.KEYS.RECURRING_INVOICES,
                this.KEYS.RECYCLE_BIN,
                'gtes_tasks',
                // Employees can be very large (tens of MB). Keep it lazy-loaded:
                // it will be fetched on first call to getEmployees() or when opening Employees/Salary.
                'customers',
                'invoices',
                'vouchers',
                'inventory',
                'gtes_services',
                'inventoryTransactions',
                this.KEYS.CHALLANS,
                this.KEYS.JOB_CARDS,
                'gtes_inventory_items',
                'gtes_expenses'
            ]
        };
    },

    /**
     * All storage keys we mirror from RTDB → local + should push live UI updates (see fileStorage.attachRealtimeListeners).
     */
    getRealtimeWatchKeys() {
        const { core, background } = this.getDataLoadKeyGroups();
        const extra = [
            this.KEYS.WAREHOUSES,
            this.KEYS.ACCOUNTS,
            this.KEYS.JOURNAL_ENTRIES,
            this.KEYS.TAX_SCHEMES,
            this.KEYS.BANK_ALIAS,
            this.KEYS.BANK_LINKS,
            this.KEYS.CHALLANS,
            this.KEYS.JOB_CARDS
        ];
        return [...new Set([...core, ...background, ...extra])];
    },

    /**
     * Keys stored as JSON arrays (Firebase may use object-maps). Used by RTDB listeners.
     */
    _keysStoredAsArrays() {
        return new Set([
            this.KEYS.ATTENDANCE,
            this.KEYS.EMPLOYEES,
            this.KEYS.HOLIDAYS,
            this.KEYS.ADVANCES,
            this.KEYS.BONUS_PAYOUTS,
            this.KEYS.EMAIL_LOGS,
            this.KEYS.EXPENSE_CATEGORIES,
            this.KEYS.ESTIMATES,
            this.KEYS.PURCHASE_ORDERS,
            this.KEYS.RECURRING_INVOICES,
            this.KEYS.RECYCLE_BIN,
            this.KEYS.INVENTORY_ITEMS,
            this.KEYS.SERVICES,
            this.KEYS.WAREHOUSES,
            this.KEYS.ACCOUNTS,
            this.KEYS.CHALLANS,
            'gtes_challans',
            'gtes_tasks',
            'customers',
            'invoices',
            'vouchers',
            'challans',
            'purchases',
            'inventory',
            'inventoryTransactions',
            'gtes_expenses',
            'jobcards'
        ]);
    },

    /** Normalize a Realtime DB snapshot value into the shape DataManager.loadData() would cache. */
    coerceRealtimeSnapshotValue(key, val) {
        if (val == null) return null;
        if (key === 'gtes_users' && typeof this._normalizeGtesUsersPayload === 'function') {
            return this._normalizeGtesUsersPayload(val);
        }
        if (this._keysStoredAsArrays().has(key)) {
            return typeof this.coerceJsonArray === 'function' ? this.coerceJsonArray(val) : val;
        }
        return val;
    },

    _clearAttendanceDerivedCaches() {
        if (this._attendanceByMonthCache && this._attendanceByMonthCache.size) {
            this._attendanceByMonthCache.clear();
        }
    },

    _emitDataChangedEvent(key, source = 'save') {
        try {
            this._pendingDataChangedEvents.set(key, source);
            if (this._dataChangedDispatchHandle != null) return;

            const flush = () => {
                this._dataChangedDispatchHandle = null;
                const entries = Array.from(this._pendingDataChangedEvents.entries());
                this._pendingDataChangedEvents.clear();
                for (const [k, src] of entries) {
                    try {
                        window.dispatchEvent(new CustomEvent('gtes:data-changed', {
                            detail: { key: k, source: src, ts: Date.now() }
                        }));
                    } catch (_) { /* ignore */ }
                }
            };

            const delay = this._shouldYieldDuringSaveBurst() ? 480 : 110;
            this._dataChangedDispatchHandle = setTimeout(flush, delay);
        } catch (_) {
            // Worst-case fallback: behave as before.
            try {
                window.dispatchEvent(new CustomEvent('gtes:data-changed', {
                    detail: { key, source, ts: Date.now() }
                }));
            } catch (_) { /* ignore */ }
        }
    },

    _shouldYieldDuringSaveBurst() {
        try {
            const SM = window.SyncManager;
            return !!(SM && (SM.status === 'syncing' || SM.suppressConflictPrompts));
        } catch (_) {
            return false;
        }
    },

    async _yieldAfterSaveBurstIfNeeded() {
        if (!this._shouldYieldDuringSaveBurst()) return;
        this._saveOpsSinceYield = (this._saveOpsSinceYield || 0) + 1;
        // Yield every save during Book Keeper / long imports so the renderer can paint + process input.
        if (this._saveOpsSinceYield < 1) return;
        this._saveOpsSinceYield = 0;
        await new Promise((r) => setTimeout(r, 0));
    },

    /** InvoiceManager balances are cached by array length only — invalidate when invoice/voucher payloads change. */
    _invalidateInvoiceBalanceCacheForStorageKey(storageKey) {
        const sk = typeof storageKey === 'string' ? storageKey : this.resolveStorageKey(storageKey);
        if (sk !== 'invoices' && sk !== 'vouchers') return;
        try {
            if (typeof InvoiceManager !== 'undefined' && InvoiceManager) {
                InvoiceManager._balanceCache = null;
            }
            if (typeof VoucherManager !== 'undefined' && VoucherManager && typeof VoucherManager.invalidateAllocationsCache === 'function') {
                VoucherManager.invalidateAllocationsCache();
            } else if (typeof VoucherManager !== 'undefined' && VoucherManager) {
                VoucherManager._allocationsCache = null;
                VoucherManager._lastVoucherCount = null;
            }
        } catch (_) { /* ignore */ }
    },

    /** loadData does not emit gtes:data-changed; refresh premium KPIs when sales data hydrates in the background. */
    _notifyPremiumDashAfterFinancialHydrate(storageKey) {
        const sk = typeof storageKey === 'string' ? storageKey : this.resolveStorageKey(storageKey);
        if (sk !== 'invoices' && sk !== 'vouchers') return;
        try {
            const App = typeof window !== 'undefined' && window.App;
            if (!App || App.currentView !== 'dashboard') return;
        } catch (_) {
            return;
        }
        try {
            if (this._premiumDashHydrateT) clearTimeout(this._premiumDashHydrateT);
        } catch (_) { /* ignore */ }
        this._premiumDashHydrateT = setTimeout(() => {
            this._premiumDashHydrateT = null;
            try {
                const App = typeof window !== 'undefined' && window.App;
                if (!App || App.currentView !== 'dashboard') return;
                App._refreshPremiumDashboardShell();
                if (typeof App.loadDashboard === 'function') void App.loadDashboard();
            } catch (_) { /* ignore */ }
        }, 100);
    },

    invalidateDataCache(key) {
        if (key === undefined || key === null) {
            this._cache = {};
            this._trustedCacheKeys.clear();
            this._clearAttendanceDerivedCaches();
            this._invalidateInvoiceBalanceCacheForStorageKey('invoices');
            this._invalidateInvoiceBalanceCacheForStorageKey('vouchers');
            return;
        }
        const sk = this.resolveStorageKey(key);
        delete this._cache[key];
        delete this._cache[sk];
        this._trustedCacheKeys.delete(key);
        this._trustedCacheKeys.delete(sk);
        if (key === 'challans' || sk === this.KEYS.CHALLANS) {
            delete this._cache['challans'];
            delete this._cache[this.KEYS.CHALLANS];
            this._trustedCacheKeys.delete('challans');
            this._trustedCacheKeys.delete(this.KEYS.CHALLANS);
        }
        if (key === this.KEYS.ATTENDANCE) {
            this._clearAttendanceDerivedCaches();
        }
        this._invalidateInvoiceBalanceCacheForStorageKey(sk);
    },

    /** After invalidateDataCache(): pull fresh data from storage/cloud (used by Sync Now). */
    async reloadAllDataAfterCacheClear(options = {}) {
        const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
        const priorityOnly = !!options.priorityOnly;
        let { core, background } = this.getDataLoadKeyGroups();
        if (priorityOnly) {
            const keep = new Set(this.getSyncPriorityReloadKeys());
            background = background.filter((k) => keep.has(k));
        }
        const total = (core.length + background.length) || 1;
        let completed = 0;
        const emit = (keyHint) => {
            if (!onProgress) return;
            const pct = Math.min(100, Math.round((100 * completed) / total));
            const msg = keyHint
                ? `Reloading… ${completed}/${total} (${keyHint})`
                : `Reloading… ${completed}/${total}`;
            try {
                onProgress(pct, msg);
            } catch (_) { /* ignore */ }
        };
        const load = async (k) => {
            try {
                await this.loadData(k, { forceRefresh: true });
            } catch (err) {
                console.error(`[DataManager] Reload failed for '${k}':`, err);
            } finally {
                completed += 1;
                emit(k);
            }
        };
        await Promise.all(core.map(load));
        await new Promise((r) => setTimeout(r, 0));
        const batchSize = 2;
        for (let i = 0; i < background.length; i += batchSize) {
            const chunk = background.slice(i, i + batchSize);
            await Promise.all(chunk.map(load));
            await new Promise((r) => setTimeout(r, 4));
        }
    },

    /** Invalidate + force reload invoices/vouchers (disk + Firebase merge) without wiping IDB mirrors. */
    async reloadInvoicesVouchersMergedFromAllSources() {
        this.invalidateDataCache('invoices');
        this.invalidateDataCache('vouchers');
        await this.loadData('invoices', { forceRefresh: true });
        await this.loadData('vouchers', { forceRefresh: true });
    },

    async init() {
        if (this._initPromise) return this._initPromise;

        this._initPromise = (async () => {
            // Initialize FileStorage first
            const fileStorageEnabled = await FileStorage.init();

            console.log(fileStorageEnabled ? 'Using Firebase cloud storage' : 'Using localStorage fallback');

            const { core: coreKeys, background: dataKeys } = this.getDataLoadKeyGroups();

        // Synchronous First Phase: Essential for UI, Branding, and Auth
        console.log("[DataManager]: Loading core system modules...");
        const coreResults = await Promise.all(coreKeys.map(async (key) => {
            try {
                return await this.loadData(key, { bootFast: true, cloudTimeoutMs: 5000, deferMirrorAsync: true });
            } catch (err) {
                console.error(`[DataManager] Core load failed for '${key}':`, err);
                return null;
            }
        }));

        // Quick verification/initialization for just the absolute essentials
        const passwordIdx = coreKeys.indexOf(this.KEYS.ADMIN_PASSWORD);
        if (!coreResults[passwordIdx]) {
            await this.saveData(this.KEYS.ADMIN_PASSWORD, this.DEFAULT_SETTINGS.defaultAdminPassword);
        }

        const settingsIdx = coreKeys.indexOf(this.KEYS.SETTINGS);
        if (!coreResults[settingsIdx]) {
            await this.saveData(this.KEYS.SETTINGS, this.DEFAULT_SETTINGS);
        }

        // Employee migrations can touch large ledgers; do not block login.
        setTimeout(() => {
            this.migrateEmployeesToV2().catch((e) => console.error('[DataManager] migrateEmployeesToV2', e));
            this.migrateToSalaryRevisions().catch((e) => console.error('[DataManager] migrateToSalaryRevisions', e));
        }, 0);
        
        // Asynchronous Second Phase: Heavy data loads (don't block UI boot)
        // This is deferred so the Login/Dashboard can appear immediately.
        const heavyPrefetchKeys = new Set([
            'invoices', 'vouchers', 'purchases', 'gtes_expenses', 'customers', 'inventory', 'inventoryTransactions'
        ]);
        const prefetchOrder = [
            ...dataKeys.filter((k) => !heavyPrefetchKeys.has(k)),
            ...dataKeys.filter((k) => heavyPrefetchKeys.has(k))
        ];
        const runPrefetch = async () => {
            if (window.App && typeof App.isInStartupGrace === 'function' && App.isInStartupGrace()) {
                await new Promise((r) => setTimeout(r, 3500));
            }
            console.log("[DataManager]: Prefetching transaction modules in background...");
            for (let i = 0; i < prefetchOrder.length; i++) {
                const key = prefetchOrder[i];
                if (window.App && typeof App.isInStartupGrace === 'function' && App.isInStartupGrace()) {
                    await new Promise((r) => setTimeout(r, 120));
                }
                await this.loadData(key).catch((err) => {
                    console.error(`[DataManager] Background prefetch failed for '${key}':`, err);
                });
                await new Promise((r) => setTimeout(r, heavyPrefetchKeys.has(key) ? 180 : 90));
            }
            console.log("[DataManager]: Background data prefetch complete.");
            this.autoMarkSundayHolidays().catch(e => console.error("Sunday check error:", e));
            this.scheduleSundayHolidayCheck();
        };
        const schedulePrefetch = () => {
            if (typeof requestIdleCallback === 'function') {
                requestIdleCallback(() => { void runPrefetch(); }, { timeout: 12000 });
            } else {
                setTimeout(() => { void runPrefetch(); }, 4000);
            }
        };
        schedulePrefetch();
        })();
    },

    /**
     * Auto-mark all Sundays with "Holiday" status for active employees
     * This runs on app startup and at midnight
     */
    async autoMarkSundayHolidays() {
        // ALWAYS run deduplication first to heal any historical duplicate bugs
        let attendance = await this.getAttendance();
        let dedupCount = 0;
        let needsSave = false;
        const seenRecords = new Set();
        const cleanAttendance = [];

        for (const r of attendance) {
            // Check if invalid date or something, gracefully recover
            if (!r.date) { cleanAttendance.push(r); continue; }
            
            const rDate = new Date(r.date);
            if (isNaN(rDate.getTime())) { cleanAttendance.push(r); continue; }

            const dateStrIter = this.formatDate(rDate);
            const isSun = rDate.getDay() === 0;
            
            // Deduplicate 'Holiday' status on Sundays
            if (isSun && r.status === 'Holiday') {
                const dupKey = `${r.employee}_${dateStrIter}`;
                if (seenRecords.has(dupKey)) {
                    dedupCount++;
                    needsSave = true;
                    continue; // Skip the duplicate
                }
                seenRecords.add(dupKey);
            }
            cleanAttendance.push(r);
        }

        if (needsSave) {
            attendance = cleanAttendance;
            await this.saveAttendance(attendance);
            console.log(`[Auto-Heal] Removed ${dedupCount} duplicate Sunday records.`);
        }

        // Now proceed with normal auto-mark logic
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        // Only mark if today is Sunday (day 0)
        if (today.getDay() !== 0) {
            console.log('Today is not Sunday, skipping auto-mark');
            return;
        }

        const todayStr = this.formatDate(today);
        console.log(`Today is Sunday (${todayStr}), checking for auto-mark...`);

        // Get all active employees
        const employees = await this.getActiveEmployees();
        if (!employees || employees.length === 0) {
            console.log('No active employees found');
            return;
        }

        let markedCount = 0;
        
        // OPTIMIZATION: Use a Set for O(1) lookups of existing records
        const existingKeys = new Set(attendance.map(a => `${a.employee}_${this.formatDate(new Date(a.date))}`));
        
        for (const employee of employees) {
            const currentKey = `${employee.name}_${todayStr}`;
            // Check if this employee already has an attendance record for today
            if (existingKeys.has(currentKey)) {
                // Already marked or has status, skip
                continue;
            }

            // Create a new "Holiday" attendance record
            const newRecord = {
                id: `ATT-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
                employee: employee.name,
                date: today.toISOString(),
                status: 'Holiday',
                checkIn: '',
                checkOut: '',
                overTime: 'No',
                otHours: 0,
                holidayReason: 'Sunday',
                autoMarked: true, // Flag to indicate this was auto-marked
                ...this.addTimestamp({})
            };

            attendance.push(newRecord);
            markedCount++;
        }

        if (markedCount > 0) {
            await this.saveAttendance(attendance);
            console.log(`Auto-marked ${markedCount} employees as Holiday for Sunday (${todayStr})`);
        } else {
            console.log('All employees already have attendance records for today');
        }
    },

    /**
     * Schedule the Sunday holiday check to run at midnight each day
     */
    scheduleSundayHolidayCheck() {
        const now = new Date();
        const midnight = new Date(now);
        midnight.setDate(midnight.getDate() + 1); // Next day
        midnight.setHours(0, 0, 0, 0); // Midnight

        const msUntilMidnight = midnight.getTime() - now.getTime();

        console.log(`Scheduling Sunday holiday check for midnight (in ${Math.round(msUntilMidnight / 1000 / 60)} minutes)`);

        // Schedule for midnight
        setTimeout(async () => {
            console.log('Midnight reached, checking for Sunday auto-mark...');
            await this.autoMarkSundayHolidays();

            // Reschedule for next midnight
            this.scheduleSundayHolidayCheck();
        }, msUntilMidnight);
    },

    // Helper methods for storage operations
    async saveData(key, data, options = {}) {
        const storageKey = this.resolveStorageKey(key);
        const guard = this._guardProtectedDatasetSave(storageKey, data, options);
        if (!guard.ok) {
            console.warn(`[DataManager] Protected save blocked for '${storageKey}':`, guard.reason);
            if (typeof App !== 'undefined' && App.showNotification) {
                App.showNotification(guard.reason, 'error');
            }
            return false;
        }
        const skipPreSaveMerge = options.skipPreSaveMerge === true
            || (window.SyncManager && window.SyncManager.suppressConflictPrompts === true);

        // Snapshot for in-memory union-merge (avoids slow disk/cloud reload on every voucher/invoice save).
        let mergeBaseline = null;
        if (!skipPreSaveMerge && this.MERGE_ON_LOAD_KEYS.has(storageKey) && Array.isArray(data)) {
            try {
                const pending = (typeof FileStorage !== 'undefined' && FileStorage._pendingCloudSets)
                    ? FileStorage._pendingCloudSets.get(storageKey)
                    : null;
                if (pending && pending.data && Array.isArray(pending.data)) {
                    mergeBaseline = pending.data;
                } else if (this._trustedCacheKeys.has(storageKey) && Array.isArray(this._cache[storageKey])) {
                    mergeBaseline = this._cache[storageKey];
                }
            } catch (_) { /* ignore */ }
        }

        let payload = data;
        const allowShrink = options.allowShrink === true
            || options.allowProtectedWipe === true || options.bkResetSweep === true;
        // Book Keeper import: BK rows deleted in the backup may prune, but
        // plain / non-BK bills are union-preserved from fresh cloud (below).
        const allowBkPrune = options.allowBkPrune === true && storageKey === 'invoices' && !allowShrink;
        if (this.PRESERVE_ALL_KEYS.has(storageKey) && Array.isArray(data) && !allowShrink) {
            // Bills, payment entries and customer details must NEVER be lost:
            // always fresh-read cloud and union-merge before the whole-array
            // write, even if the caller asked to skip merge (stale tab/device
            // must not overwrite newer records from other users).
            let cloudExisting = null;
            try {
                cloudExisting = await FileStorage.loadData(storageKey, { cloudTimeoutMs: 8000 });
            } catch (e) {
                console.warn(`[DataManager] Fresh cloud read before save failed for '${storageKey}':`, e);
            }
            const baseline = (Array.isArray(cloudExisting) && cloudExisting.length > 0)
                ? cloudExisting
                : (mergeBaseline && mergeBaseline.length > 0 ? mergeBaseline : null);
            if (baseline && allowBkPrune) {
                // Preserve plain / non-BK from fresh cloud; BK rows only from
                // the import, so BK deletions in the backup still prune.
                payload = this.preservePlainNonBkInvoices(data, baseline);
            } else if (baseline) {
                payload = this._mergeRecordArraysById(baseline, data, storageKey);
            }
            // Fail closed offline: if the fresh cloud read failed, a payload
            // smaller than what this device already holds must not overwrite.
            if (!Array.isArray(cloudExisting)) {
                const cached = Array.isArray(this._cache[storageKey]) ? this._cache[storageKey] : null;
                if (cached && cached.length > 0 && payload.length < cached.length) {
                    const reason = `Refusing to save ${storageKey}: cloud could not be checked and ${payload.length} record(s) would overwrite ${cached.length} on this device. Reconnect/reload and try again — no data was changed.`;
                    console.warn(`[DataManager] Fail-closed save blocked for '${storageKey}':`, reason);
                    if (typeof App !== 'undefined' && App.showNotification) {
                        App.showNotification(reason, 'error');
                    }
                    return false;
                }
            }
            const preserveGuard = this._guardPreserveAllSave(storageKey, payload, cloudExisting, options);
            if (!preserveGuard.ok) {
                console.warn(`[DataManager] Preserve-all save blocked for '${storageKey}':`, preserveGuard.reason);
                if (typeof App !== 'undefined' && App.showNotification) {
                    App.showNotification(preserveGuard.reason, 'error');
                }
                return false;
            }
        } else if (!skipPreSaveMerge && mergeBaseline && Array.isArray(mergeBaseline) && mergeBaseline.length > 0) {
            payload = this._mergeRecordArraysById(mergeBaseline, data, storageKey);
        } else if (!skipPreSaveMerge && this.MERGE_ON_LOAD_KEYS.has(storageKey) && Array.isArray(data)) {
            try {
                const cloudExisting = await FileStorage.loadData(storageKey);
                if (Array.isArray(cloudExisting) && cloudExisting.length > 0) {
                    payload = this._mergeRecordArraysById(cloudExisting, data, storageKey);
                }
            } catch (e) {
                console.warn(`[DataManager] Pre-save merge skipped for '${storageKey}':`, e);
            }
        }

        this._cache[storageKey] = payload;
        this._invalidateInvoiceBalanceCacheForStorageKey(storageKey);
        if (storageKey === this.KEYS.CHALLANS) this._cache['challans'] = payload;
        this._trustedCacheKeys.add(storageKey);
        if (key === 'challans' && storageKey !== key) this._trustedCacheKeys.add('challans');
        if (storageKey === this.KEYS.ATTENDANCE) {
            this._clearAttendanceDerivedCaches();
        }

        await this._mirrorToLocalOrIDB(storageKey, payload);

        if (window.SyncManager) {
            const canProceed = await window.SyncManager.checkConflict(storageKey);
            if (!canProceed) return false;
        }

        const ok = await FileStorage.saveData(storageKey, payload, { allowShrink, allowBkPrune });
        const emitKey = storageKey === this.KEYS.CHALLANS ? 'challans' : storageKey;
        this._emitDataChangedEvent(emitKey, 'saveData');
        await this._yieldAfterSaveBurstIfNeeded();
        return ok;
    },

    async loadData(key, options = {}) {
        const storageKey = this.resolveStorageKey(key);
        const forceRefresh = options.forceRefresh === true;
        if (!forceRefresh && this._trustedCacheKeys.has(storageKey)) {
            return this._cache[storageKey];
        }

        let localParsed = null;
        try {
            let raw = localStorage.getItem(storageKey);
            if (!raw && storageKey === this.KEYS.CHALLANS) raw = localStorage.getItem('challans');
            if (raw) localParsed = JSON.parse(raw);
        } catch (e) {
            localParsed = null;
        }

        if (storageKey === 'gtes_users') {
            localParsed = this._normalizeGtesUsersPayload(localParsed);
        }

        const bootFast = options.bootFast === true;
        // Never boot-fast gtes_users from localStorage — disk + cloud merge must run first.
        const skipBootFast = storageKey === 'gtes_users';
        if (bootFast && !skipBootFast && localParsed != null && localParsed !== undefined) {
            this._cache[storageKey] = localParsed;
            this._trustedCacheKeys.add(storageKey);
            void this.loadData(key, { forceRefresh: true, cloudTimeoutMs: options.cloudTimeoutMs || 8000 })
                .catch((err) => console.warn(`[DataManager] Background refresh for '${storageKey}':`, err && err.message));
            return localParsed;
        }

        let data;
        try {
            data = await FileStorage.loadData(storageKey, {
                cloudTimeoutMs: options.cloudTimeoutMs
            });
        } catch (err) {
            console.error(`[DataManager] FileStorage.loadData('${storageKey}') failed:`, err);
            data = null;
        }

        if (storageKey === 'gtes_users') {
            let diskUsers = null;
            if (window.electronAPI) {
                try {
                    const diskRes = await window.electronAPI.loadData('gtes_users');
                    if (diskRes && diskRes.success && diskRes.data) {
                        diskUsers = this._normalizeGtesUsersPayload(diskRes.data);
                    }
                } catch (diskErr) {
                    console.debug('[DataManager] gtes_users disk preload:', diskErr && diskErr.message);
                }
            }

            data = this._normalizeGtesUsersPayload(data);
            const layers = [
                Array.isArray(diskUsers) ? diskUsers : null,
                Array.isArray(localParsed) && localParsed.length ? localParsed : null,
                Array.isArray(data) && data.length ? data : null
            ].filter(Boolean);

            if (layers.length > 0) {
                let merged = [];
                layers.forEach((layer) => {
                    merged = this._mergeRecordArraysById(merged, layer, 'gtes_users');
                });
                if (merged.length > (Array.isArray(data) ? data.length : 0)) {
                    console.warn(
                        `[DataManager] Merged ${merged.length} gtes_users from disk/cache/cloud sources.`
                    );
                }
                data = merged;
            }
        }

        if (this.MERGE_ON_LOAD_KEYS.has(storageKey) && data != null && !Array.isArray(data) && typeof data === 'object') {
            data = this.coerceJsonArray(data);
        }

        if (data === null || data === undefined) {
            data = localParsed;
            if (data === null || data === undefined) {
                let idbTry = await this.getFromIDB(storageKey);
                if (!idbTry && storageKey === this.KEYS.CHALLANS) idbTry = await this.getFromIDB('challans');
                data = idbTry;
            }
        } else if (
            Array.isArray(data) && data.length === 0 &&
            Array.isArray(localParsed) && localParsed.length > 0
        ) {
            console.warn(`[DataManager] Cloud returned empty '${storageKey}'; keeping ${localParsed.length} local record(s).`);
            data = localParsed;
        } else if (
            Array.isArray(data) && data.length === 0 &&
            this.MERGE_ON_LOAD_KEYS.has(storageKey) &&
            (!Array.isArray(localParsed) || localParsed.length === 0)
        ) {
            let idbArr = await this.getFromIDB(storageKey);
            if ((!idbArr || idbArr.length === 0) && storageKey === this.KEYS.CHALLANS) {
                idbArr = await this.getFromIDB('challans');
            }
            if (Array.isArray(idbArr) && idbArr.length > 0) {
                console.warn(`[DataManager] Cloud returned empty '${storageKey}'; keeping ${idbArr.length} record(s) from IndexedDB.`);
                data = idbArr;
            }
        }

        const isWeb = typeof window !== 'undefined' && !window.electronAPI;
        const cloudAuthoritativeKeys = new Set(['invoices', 'vouchers', 'customers']);
        const preferCloudOnly =
            isWeb &&
            cloudAuthoritativeKeys.has(storageKey) &&
            Array.isArray(data) && data.length > 0;

        if (preferCloudOnly) {
            if (Array.isArray(localParsed) && localParsed.length > 0) {
                try { localStorage.removeItem(storageKey); } catch (_) { /* ignore */ }
            }
            const beforeDedupe = data.length;
            data = this._dedupeFinancialRecords(data.slice(), storageKey);
            if (data.length !== beforeDedupe) {
                console.debug(
                    `[DataManager] Web cloud-only '${storageKey}': deduped ${beforeDedupe} → ${data.length} record(s).`
                );
            }
        } else if (this.MERGE_ON_LOAD_KEYS.has(storageKey) && Array.isArray(data)) {
            let loc = Array.isArray(localParsed) ? localParsed : [];
            const skipStaleLocalUnion =
                cloudAuthoritativeKeys.has(storageKey) &&
                Array.isArray(data) && data.length > 0;
            if (skipStaleLocalUnion && loc.length > 0) {
                try { localStorage.removeItem(storageKey); } catch (_) { /* ignore */ }
                loc = [];
            }
            let merged = this._mergeRecordArraysById(loc, data, storageKey);
            if (!isWeb && loc.length === 0) {
                try {
                    let idbArr = await this.getFromIDB(storageKey);
                    if ((!idbArr || idbArr.length === 0) && storageKey === this.KEYS.CHALLANS) {
                        idbArr = await this.getFromIDB('challans');
                    }
                    if (Array.isArray(idbArr) && idbArr.length > 0) {
                        merged = this._mergeRecordArraysById(merged, idbArr, storageKey);
                    }
                } catch (e) {
                    console.warn(`[DataManager] IDB merge skipped for '${storageKey}':`, e);
                }
            }
            merged = this._dedupeFinancialRecords(merged, storageKey);
            data = merged;
        }

        if (data !== null && data !== undefined) {
            this._cache[storageKey] = data;
            this._invalidateInvoiceBalanceCacheForStorageKey(storageKey);
            if (storageKey === this.KEYS.CHALLANS) this._cache['challans'] = data;
            this._trustedCacheKeys.add(storageKey);
            if (key === 'challans' && storageKey !== key) this._trustedCacheKeys.add('challans');

            if (!options.deferMirror) {
                if (options.deferMirrorAsync) {
                    void this._mirrorToLocalOrIDB(storageKey, data).catch((e) =>
                        console.warn(`[DataManager] mirror '${storageKey}':`, e && e.message));
                } else {
                    await this._mirrorToLocalOrIDB(storageKey, data);
                }
            }
            this._notifyPremiumDashAfterFinancialHydrate(storageKey);
        }
        return data;
    },

    // Alias for loadData (used by delivery modules)
    getData(key) {
        const storageKey = this.resolveStorageKey(key);
        if (Object.prototype.hasOwnProperty.call(this._cache, storageKey)) {
            let c = this._cache[storageKey];
            if (this.MERGE_ON_LOAD_KEYS.has(storageKey) && c != null && !Array.isArray(c) && typeof c === 'object') {
                c = this.coerceJsonArray(c);
                this._cache[storageKey] = c;
            }
            return this._cache[storageKey];
        }
        if (storageKey === this.KEYS.CHALLANS && Object.prototype.hasOwnProperty.call(this._cache, 'challans')) {
            let c = this._cache['challans'];
            if (this.MERGE_ON_LOAD_KEYS.has('challans') && c != null && !Array.isArray(c) && typeof c === 'object') {
                c = this.coerceJsonArray(c);
                this._cache['challans'] = c;
            }
            return this._cache['challans'];
        }

        let raw = localStorage.getItem(storageKey);
        if (!raw && storageKey === this.KEYS.CHALLANS) {
            raw = localStorage.getItem('challans');
        }
        if (!raw) return null;
        try {
            let parsed = JSON.parse(raw);
            if (this.MERGE_ON_LOAD_KEYS.has(storageKey) && parsed != null && !Array.isArray(parsed) && typeof parsed === 'object') {
                parsed = this.coerceJsonArray(parsed);
            }
            this._cache[storageKey] = parsed;
            this._invalidateInvoiceBalanceCacheForStorageKey(storageKey);
            if (storageKey === this.KEYS.CHALLANS) this._cache['challans'] = parsed;
            return parsed;
        } catch (e) {
            return null;
        }
    },

    // Synchronous saveData wrapper for delivery modules  
    saveDataSync(key, value) {
        const storageKey = this.resolveStorageKey(key);
        this._cache[storageKey] = value;
        this._invalidateInvoiceBalanceCacheForStorageKey(storageKey);
        if (storageKey === this.KEYS.CHALLANS) this._cache['challans'] = value;
        this._trustedCacheKeys.add(storageKey);
        if (key === 'challans' && storageKey !== key) this._trustedCacheKeys.add('challans');
        if (storageKey === this.KEYS.ATTENDANCE) {
            this._clearAttendanceDerivedCaches();
        }
        try {
            const s = JSON.stringify(value);
            if (s.length > this.LOCALSTORAGE_JSON_MAX_CHARS) {
                try { localStorage.removeItem(storageKey); } catch (_) { /* ignore */ }
                this.saveToIDB(storageKey, value).catch(() => {});
            } else {
                localStorage.setItem(storageKey, s);
            }
            const emitKey = storageKey === this.KEYS.CHALLANS ? 'challans' : storageKey;
            this._emitDataChangedEvent(emitKey, 'saveDataSync');
            this.saveData(key, value).catch(err => console.error('Async save error:', err));
            return true;
        } catch (e) {
            if (e.name === 'QuotaExceededError' || e.code === 22) {
                console.warn(`[DataManager] LocalStorage quota exceeded for ${storageKey}. Saving to Fallbacks.`);
                this.saveToIDB(storageKey, value);
                this.saveData(key, value).catch(err => console.error('Async save error:', err));
                return true; // Still success because we handled it
            }
            console.error('Save error:', e);
            return false;
        }
    },

    /**
     * Merge external data from Book Keeper Import
     * @param {string} key - DataManager KEY
     * @param {Array} newData - Array of new records
     * @param {string} idField - Field to identify uniqueness (default 'id')
     */
    async mergeBookKeeperData(key, newData, idField = 'id') {
        if (!newData || newData.length === 0) return;

        const currentData = (await this.loadData(key)) || [];
        let added = 0;
        let updated = 0;

        // Create a map of current data for faster lookup
        const currentMap = new Map(currentData.map(item => [item[idField], item]));

        for (const item of newData) {
            const existing = currentMap.get(item[idField]);

            if (existing) {
                // Update if changed (simplistic check, or just overwrite)
                // For now, we overwrite as Book Keeper is the source of truth for these
                Object.assign(existing, item, {
                    updatedAt: new Date().toISOString(),
                    syncSource: 'bookkeeper'
                });
                updated++;
            } else {
                // Add new
                const newItem = {
                    ...item,
                    createdAt: new Date().toISOString(),
                    syncSource: 'bookkeeper'
                };
                currentData.push(newItem);
                currentMap.set(item[idField], newItem);
                added++;
            }
        }

        if (added > 0 || updated > 0) {
            await this.saveData(key, currentData);
            console.log(`Merge complete for ${key}: ${added} added, ${updated} updated`);
        }
    },

    // Employee Operations
    async getEmployees() {
        const data = await this.loadData(this.KEYS.EMPLOYEES);
        return data || [];
    },

    async saveEmployees(employees) {
        await this.saveData(this.KEYS.EMPLOYEES, employees);
    },

    /**
     * Generate next employee ID
     * Format: emp_0001, emp_0002, etc.
     */
    async generateEmployeeId() {
        const employees = await this.getEmployees();

        // Find max ID number
        let maxId = 0;
        employees.forEach(emp => {
            if (emp.id && emp.id.startsWith('emp_')) {
                const idNum = parseInt(emp.id.substring(4));
                if (!isNaN(idNum) && idNum > maxId) {
                    maxId = idNum;
                }
            }
        });

        // Generate next ID
        const nextId = maxId + 1;
        return 'emp_' + String(nextId).padStart(4, '0');
    },

    /**
     * Migrate employees to Phase 2 schema (one-time)
     * Adds employee IDs and new fields with defaults
     */
    async migrateEmployeesToV2() {
        const employees = await this.getEmployees();
        if (employees.length === 0) return;

        let modified = false;

        // Sort by dateOfJoining for consistent ID assignment
        const sorted = [...employees].sort((a, b) => {
            const dateA = new Date(a.dateOfJoining);
            const dateB = new Date(b.dateOfJoining);
            return dateA - dateB;
        });

        sorted.forEach((emp, index) => {
            let empModified = false;

            // Add ID if missing
            if (!emp.id) {
                emp.id = 'emp_' + String(index + 1).padStart(4, '0');
                empModified = true;
            }

            // Add paymentMode if missing
            if (!emp.paymentMode) {
                emp.paymentMode = 'bank';
                empModified = true;
            }

            // Add bank object if missing
            if (!emp.bank) {
                emp.bank = {
                    beneficiaryName: "",
                    accountNo: "",
                    ifsc: "",
                    branchName: "",
                    address: ""
                };
                empModified = true;
            }

            // Add KYC fields if missing
            if (emp.pan === undefined) {
                emp.pan = "";
                empModified = true;
            }
            if (emp.aadhaar === undefined) {
                emp.aadhaar = "";
                empModified = true;
            }

            // Add address if missing
            if (!emp.address) {
                emp.address = {
                    permanent: "",
                    present: ""
                };
                empModified = true;
            }

            if (empModified) {
                modified = true;
            }
        });

        if (modified) {
            console.log('Migrating employees to Phase 2 schema...');
            await this.saveEmployees(sorted);
            console.log('Employee migration complete');
        }
    },

    async getActiveEmployees() {
        const employees = await this.getEmployees();
        const today = new Date();
        return employees.filter(emp => this.isActiveOnDate(emp, today));
    },

    /**
     * Check if an employee is active on a specific date
     * @param {Object} employee - Employee object with dateOfJoining and dateOfRelieving
     * @param {Date|string} date - Date to check (Date object or YYYY-MM-DD string)
     * @returns {boolean} - True if employee is active on that date
     * 
     * Rules:
     * - date >= dateOfJoining (midnight normalized)
     * - AND (dateOfRelieving == null OR date <= dateOfRelieving)
     */
    isActiveOnDate(employee, date) {
        if (!employee || !employee.dateOfJoining) {
            return false;
        }

        // Normalize date to midnight (remove time component)
        const checkDate = typeof date === 'string' ? new Date(date) : new Date(date);
        checkDate.setHours(0, 0, 0, 0);

        // Parse joining date
        const doj = new Date(employee.dateOfJoining);
        doj.setHours(0, 0, 0, 0);

        // Check if date is before joining
        if (checkDate < doj) {
            return false;
        }

        // Check if employee has relieving date
        if (employee.dateOfRelieving) {
            const dor = new Date(employee.dateOfRelieving);
            dor.setHours(0, 0, 0, 0);

            // Employee is active only if check date is on or before relieving date
            return checkDate <= dor;
        }

        // No relieving date means employee is still active
        return true;
    },

    /**
     * Calculate overtime hours from checkin/checkout times
     * @param {string} checkin - Check-in time in HH:MM format
     * @param {string} checkout - Check-out time in HH:MM format
     * @param {boolean} isOnDuty - Whether this is duty time (default: true)
     * @param {number} shiftHours - Standard shift duration in hours (default: 9)
     * @returns {number} - Overtime hours (rounded to 2 decimals)
     * 
     * Rules:
     * - If either time missing → return 0
     * - If checkout <= checkin, assume overnight shift (add 24h to checkout)
     * - hoursWorked = (checkout - checkin) in hours
     * - if isOnDuty: OT = max(0, hoursWorked - shiftHours)
     * - else: OT = hoursWorked
     */
    calcOT(checkin, checkout, isOnDuty = true, shiftHours = 9) {
        // Return 0 if either time is missing
        if (!checkin || !checkout) {
            return 0;
        }

        try {
            // Parse times (HH:MM format)
            const [checkinHour, checkinMin] = checkin.split(':').map(Number);
            const [checkoutHour, checkoutMin] = checkout.split(':').map(Number);

            // Create Date objects for calculation (use same day as base)
            const baseDate = new Date(2000, 0, 1); // Arbitrary date
            const checkinTime = new Date(baseDate);
            checkinTime.setHours(checkinHour, checkinMin, 0, 0);

            let checkoutTime = new Date(baseDate);
            checkoutTime.setHours(checkoutHour, checkoutMin, 0, 0);

            // Handle overnight shift (checkout earlier than checkin)
            if (checkoutTime <= checkinTime) {
                checkoutTime.setDate(checkoutTime.getDate() + 1); // Add 24 hours
            }

            // Calculate hours worked
            const millisDiff = checkoutTime - checkinTime;
            const hoursWorked = millisDiff / (1000 * 60 * 60);

            // Calculate OT
            let otHours;
            if (isOnDuty) {
                // For duty: OT is hours beyond shift duration
                otHours = Math.max(0, hoursWorked - shiftHours);
            } else {
                // For non-duty (like holidays): all hours are OT
                otHours = hoursWorked;
            }

            // Round to 2 decimals
            return Math.round(otHours * 100) / 100;

        } catch (error) {
            console.error('Error calculating OT:', error);
            return 0;
        }
    },

    // Employees active on specific date
    async getEmployeesActiveOnDate(dateInput) {
        const targetDate = this.parseDate(dateInput) || new Date();
        const employees = await this.getEmployees();
        return employees.filter(emp => this.isActiveOnDate(emp, targetDate));
    },

    // Helper to parse dates robustly (handles YYYY-MM-DD, DD-MM-YYYY, etc.)
    parseDate(dateStr) {
        if (!dateStr) return null;
        if (dateStr instanceof Date) return dateStr;

        // Try standard Date constructor first
        let date = new Date(dateStr);
        if (!isNaN(date.getTime())) return date;

        // Try DD-MM-YYYY or DD/MM/YYYY
        const parts = dateStr.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
        if (parts) {
            return new Date(parts[3], parts[2] - 1, parts[1]);
        }

        return null;
    },

    /**
     * Get Financial Year (April to March) from a date string
     * @param {string} dateStr 
     * @returns {string} Format: "2023-24"
     */
    getFinancialYear(dateInput, returnObject = false) {
        // If called without arguments, return current financial year object
        if (arguments.length === 0) {
            dateInput = new Date();
            returnObject = true;
        }

        let date = this.parseDate(dateInput);

        // If date is invalid or null, return empty string or null based on input
        if (!date || isNaN(date.getTime())) return dateInput ? '' : null;

        const year = date.getFullYear();
        const month = date.getMonth(); // 0-indexed, April is 3

        let startYear, endYear;
        if (month >= 3) {
            // April to Dec: current year - next year
            startYear = year;
            endYear = year + 1;
        } else {
            // Jan to March: prev year - current year
            startYear = year - 1;
            endYear = year;
        }

        const label = `${startYear}-${endYear.toString().slice(-2)}`;

        if (returnObject) {
            return {
                startYear,
                endYear,
                label
            };
        }

        return label;
    },

    /**
     * Indian FY: fyStartYear is the calendar year in which April falls (e.g. FY 2025–26 → 2025).
     * Returns the calendar year for a month index 0–11 used in GST / FY month pickers.
     */
    calendarYearForIndianFYMonth(fyStartYear, monthIndex) {
        const y = Number(fyStartYear);
        const m = Number(monthIndex);
        if (!Number.isFinite(y) || !Number.isFinite(m)) return y;
        return m >= 3 ? y : y + 1;
    },

    // Get employees who were active during a specific month
    async getEmployeesActiveInMonth(year, month) {
        const employees = await this.getEmployees();
        const monthStart = new Date(year, month, 1);
        const monthEnd = new Date(year, month + 1, 0); // Last day of month
        const attendance = await this.getAttendanceByMonth(year, month);
        const employeesWithAttendance = new Set(attendance.map(a => a.employee));

        return employees.filter(emp => {
            // Always include if they have attendance in this month
            if (employeesWithAttendance.has(emp.name)) return true;

            const doj = this.parseDate(emp.dateOfJoining);
            const dor = this.parseDate(emp.dateOfRelieving);

            // Employee is active in month if:
            // 1. They joined before or during the month (doj <= monthEnd)
            // 2. AND they haven't left OR they left after the month started (dor >= monthStart)

            if (!doj) return false; // Must have joining date

            const joinedBeforeOrDuringMonth = doj <= monthEnd;
            const leftAfterOrDuringMonth = !dor || dor >= monthStart;

            return joinedBeforeOrDuringMonth && leftAfterOrDuringMonth;
        });
    },

    /**
     * Add a salary revision record for an employee
     * @param {string} employeeName - Employee name
     * @param {number} newSalary - New salary amount
     * @param {string} reason - Reason for revision
     * @param {string} effectiveDate - Date when revision takes effect (YYYY-MM-DD)
     * @param {Object} employeeObj - Employee object (optional, for in-transaction updates)
     * @param {Object} meta - Extra metadata (effectiveMonth, adjustmentType, adjustmentMode, adjustmentValue)
     * @returns {Promise<boolean>} - Success status
     */
    async addSalaryRevision(employeeName, newSalary, reason, effectiveDate, employeeObj = null, meta = {}) {
        // Use provided employee object or fetch from database
        let employee = employeeObj;

        if (!employee) {
            const employees = await this.getEmployees();
            employee = employees.find(emp => emp.name === employeeName);
        }

        if (!employee) {
            console.error('Employee not found:', employeeName);
            return false;
        }

        // Initialize salaryRevisions array if it doesn't exist
        if (!employee.salaryRevisions) {
            employee.salaryRevisions = [];
        }

        // Get old salary
        const oldSalary = employee.baseSalary || 0;

        // Create revision record
        const revision = {
            id: 'rev_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9),
            date: effectiveDate || new Date().toISOString().split('T')[0],
            effectiveMonth: meta.effectiveMonth || ((effectiveDate || new Date().toISOString().split('T')[0]).slice(0, 7)),
            oldSalary: oldSalary,
            newSalary: newSalary,
            reason: reason || 'Salary revision',
            adjustmentType: meta.adjustmentType || 'manual',
            adjustmentMode: meta.adjustmentMode || 'amount',
            adjustmentValue: Number(meta.adjustmentValue || (newSalary - oldSalary)),
            changedBy: this.getDeviceId(),
            changedAt: new Date().toISOString()
        };

        // Add to revisions array
        employee.salaryRevisions.push(revision);

        // Update the base salary
        employee.baseSalary = newSalary;

        console.log(`Salary revision added for ${employeeName}: ₹${oldSalary} → ₹${newSalary}`);
        return true;
    },

    /**
     * Get all salary revisions for an employee
     * @param {string} employeeName - Employee name
     * @returns {Promise<Array>} - Array of revision records, sorted by date (newest first)
     */
    async getSalaryRevisionsForEmployee(employeeName) {
        const employees = await this.getEmployees();
        const employee = employees.find(emp => emp.name === employeeName);

        if (!employee || !employee.salaryRevisions) {
            return [];
        }

        // Sort by date (newest first). If same date, use changedAt to keep a stable "latest" order.
        return [...employee.salaryRevisions].sort((a, b) => {
            const bd = Date.parse(b.date || 0) || 0;
            const ad = Date.parse(a.date || 0) || 0;
            if (bd !== ad) return bd - ad;
            const bt = Date.parse(b.changedAt || 0) || 0;
            const at = Date.parse(a.changedAt || 0) || 0;
            return bt - at;
        });
    },

    /**
     * YYYY-MM-DD when a salary revision starts applying.
     * Uses revision.date when present; otherwise the first day of effectiveMonth.
     */
    _revisionEffectiveYmd(rev) {
        if (!rev) return '';
        const raw = String(rev.date || '').trim();
        const dayMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);
        if (dayMatch) return dayMatch[1];
        const em = String(rev.effectiveMonth || '').slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(em)) return `${em}-01`;
        return '';
    },

    /**
     * Basic salary in effect for a payroll month, from salaryRevisions.
     * Latest revision on or before the last day of (year, month) wins.
     * employee.baseSalary is the live/current rate and must not be used for past months.
     */
    getEffectiveBaseSalary(employee, year, month, fallbackMap) {
        const name = employee && employee.name;
        const live = parseFloat(employee?.baseSalary || (fallbackMap && name ? fallbackMap[name] : 0) || 0) || 0;
        const revisions = Array.isArray(employee?.salaryRevisions) ? employee.salaryRevisions : [];
        if (!revisions.length) return live;

        const y = Number(year);
        const m = Number(month);
        if (!Number.isFinite(y) || !Number.isFinite(m)) return live;

        const lastDay = new Date(y, m + 1, 0).getDate();
        const asOf = `${y}-${String(m + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

        const dated = revisions.map(rev => ({
            ymd: this._revisionEffectiveYmd(rev),
            ts: Date.parse(rev.changedAt || 0) || 0,
            newSalary: Number(rev.newSalary),
            oldSalary: Number(rev.oldSalary)
        })).filter(r => r.ymd);

        if (!dated.length) return live;

        dated.sort((a, b) => {
            if (a.ymd !== b.ymd) return a.ymd < b.ymd ? -1 : 1;
            return a.ts - b.ts;
        });

        let applied = null;
        for (let i = 0; i < dated.length; i++) {
            if (dated[i].ymd <= asOf) applied = dated[i];
            else break;
        }

        if (applied && Number.isFinite(applied.newSalary)) return applied.newSalary;
        const first = dated[0];
        if (first && Number.isFinite(first.oldSalary)) return first.oldSalary;
        return live;
    },

    /**
     * Sum earned basic + OT across attendance records using each month's effective basic.
     */
    accumulateSalaryFromAttendance(employee, records, settings, fallbackMap) {
        const salaryType = employee?.salaryType || 'monthly';
        const buckets = new Map();
        (records || []).forEach(record => {
            const d = new Date(record.date);
            if (Number.isNaN(d.getTime())) return;
            const year = d.getFullYear();
            const month = d.getMonth();
            const key = `${year}-${month}`;
            if (!buckets.has(key)) {
                buckets.set(key, {
                    year,
                    month,
                    present: 0,
                    paidLeave: 0,
                    holidays: 0,
                    hWorking: 0,
                    halfDays: 0,
                    standardOtHours: 0,
                    hWorkingOtHours: 0,
                    sOtHours: 0
                });
            }
            const b = buckets.get(key);
            const isHolidayRecordOt = record.overTime === 'H-Working' || record.overTime === 'Holiday working';
            let finalStatus = record.status;
            if (record.status === 'H-Working' && isHolidayRecordOt) finalStatus = 'Holiday';
            switch (finalStatus) {
                case 'Present': b.present++; break;
                case 'Paid Leave': b.paidLeave++; break;
                case 'Half Day': b.halfDays++; break;
                case 'Holiday': b.holidays++; break;
                case 'H-Working': b.hWorking++; break;
            }
            const hours = parseFloat(record.otHours || 0) || 0;
            const isSunday = this.isSunday(d);
            const isHoliday = this.isHolidaySync(d, settings && settings._holidayDateSet);
            if (record.status === 'H-Working') {
                if (isHolidayRecordOt) b.hWorkingOtHours += hours;
                else if (record.overTime === 'Yes') b.standardOtHours += hours;
            } else if (isSunday && !isHoliday && record.status === 'Present') {
                b.sOtHours += hours;
            } else {
                b.standardOtHours += hours;
            }
        });

        let totalBasePay = 0;
        let totalOTPay = 0;
        let standardOtPay = 0;
        let hOtPay = 0;
        buckets.forEach(b => {
            const baseSalary = this.getEffectiveBaseSalary(employee, b.year, b.month, fallbackMap);
            const daysInMonth = this.getDaysInMonth(b.year, b.month);
            const perDay = salaryType === 'daily' ? baseSalary : (daysInMonth ? baseSalary / daysInMonth : 0);
            const paidDays = salaryType === 'daily'
                ? b.present + b.hWorking + (b.halfDays * 0.5)
                : b.present + b.paidLeave + b.holidays + (b.halfDays * 0.5) + 2 * b.hWorking;
            totalBasePay += paidDays * perDay;
            const ot = this.calculateOTPay(
                b.standardOtHours + b.hWorkingOtHours + b.sOtHours,
                baseSalary,
                salaryType,
                {
                    hWorkingOtHours: b.hWorkingOtHours,
                    sOtHours: b.sOtHours,
                    returnBreakdown: true,
                    settings
                }
            );
            totalOTPay += ot.totalPay || 0;
            standardOtPay += ot.standardPay || 0;
            hOtPay += (ot.hWorkingPay || 0) + (ot.sOtPay || 0);
        });
        return { totalBasePay, totalOTPay, standardOtPay, hOtPay };
    },

    /**
     * Delete a salary revision by id and recalculate current base salary.
     * If the latest revision is removed, employee.baseSalary rolls back to the previous revision value.
     */
    async deleteSalaryRevision(employeeName, revisionId) {
        const employees = await this.getEmployees();
        const idx = employees.findIndex(emp => emp.name === employeeName);
        if (idx === -1) return false;
        const emp = employees[idx];
        const list = Array.isArray(emp.salaryRevisions) ? emp.salaryRevisions.slice() : [];
        const next = list.filter(r => String(r.id || '') !== String(revisionId || ''));
        if (next.length === list.length) return false;

        emp.salaryRevisions = next;
        if (next.length > 0) {
            const sorted = next.slice().sort((a, b) => {
                const ad = Date.parse(a.date || 0) || 0;
                const bd = Date.parse(b.date || 0) || 0;
                if (ad !== bd) return ad - bd;
                const at = Date.parse(a.changedAt || 0) || 0;
                const bt = Date.parse(b.changedAt || 0) || 0;
                return at - bt;
            });
            const latest = sorted[sorted.length - 1];
            emp.baseSalary = Number(latest.newSalary || 0);
            emp.salaryEffectiveDate = latest.date || null;
            emp.salaryEffectiveMonth = latest.effectiveMonth || (latest.date ? String(latest.date).slice(0, 7) : null);
            emp.salaryLastAdjustment = {
                type: latest.adjustmentType || 'manual',
                mode: latest.adjustmentMode || 'amount',
                value: Number(latest.adjustmentValue || 0),
                oldSalary: Number(latest.oldSalary || 0),
                newSalary: Number(latest.newSalary || 0),
                reason: latest.reason || 'Salary revision'
            };
        } else {
            // No revisions left → revert to a clean baseline
            emp.baseSalary = 0;
            emp.salaryEffectiveDate = null;
            emp.salaryEffectiveMonth = null;
            emp.salaryLastAdjustment = null;
        }
        employees[idx] = this.addTimestamp(emp);
        await this.saveEmployees(employees);
        return true;
    },

    /**
     * Migrate employees to add salaryRevisions array (Version 2.0)
     * Creates initial revision entry if employee has existing salary
     */
    async migrateToSalaryRevisions() {
        const employees = await this.getEmployees();
        if (employees.length === 0) return;

        let modified = false;

        employees.forEach(emp => {
            // Add salaryRevisions array if missing
            if (!emp.salaryRevisions) {
                emp.salaryRevisions = [];

                // If employee has existing salary, create initial revision entry
                if (emp.baseSalary && emp.baseSalary > 0) {
                    emp.salaryRevisions.push({
                        id: 'rev_init_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9),
                        date: emp.dateOfJoining || new Date().toISOString().split('T')[0],
                        oldSalary: 0,
                        newSalary: emp.baseSalary,
                        reason: 'Initial salary',
                        changedBy: 'system',
                        changedAt: new Date().toISOString()
                    });
                }

                modified = true;
            }
        });

        if (modified) {
            console.log('Migrating employees to Version 2.0 (salary revisions)...');
            await this.saveEmployees(employees);
            console.log('Salary revisions migration complete');
        }
    },

    // Attendance Operations
    async getAttendance() {
        const data = await this.loadData(this.KEYS.ATTENDANCE);
        return Array.isArray(data) ? data : [];
    },

    async saveAttendance(attendance, options = {}) {
        const stamped = this._stampAttendanceRecordsLocal(Array.isArray(attendance) ? attendance : []);
        await this._createAttendanceBackupBeforeSave(stamped);
        await this.saveData(this.KEYS.ATTENDANCE, stamped, options);
    },

    _getAttendanceBackupKey(slot) {
        return `gtes_attendance_backup_${slot}`;
    },

    _getAttendanceDateRange(records) {
        if (!Array.isArray(records) || records.length === 0) return { startDate: null, endDate: null };
        let minTs = Number.POSITIVE_INFINITY;
        let maxTs = Number.NEGATIVE_INFINITY;
        for (const r of records) {
            const t = Date.parse(r?.date || 0);
            if (!Number.isNaN(t) && t > 0) {
                if (t < minTs) minTs = t;
                if (t > maxTs) maxTs = t;
            }
        }
        if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) return { startDate: null, endDate: null };
        return {
            startDate: new Date(minTs).toISOString().slice(0, 10),
            endDate: new Date(maxTs).toISOString().slice(0, 10)
        };
    },

    _isAttendanceSame(a, b) {
        if (!Array.isArray(a) || !Array.isArray(b)) return false;
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            const x = a[i] || {};
            const y = b[i] || {};
            if ((x.id || '') !== (y.id || '')) return false;
            if ((x.updatedAt || '') !== (y.updatedAt || '')) return false;
            if ((x.date || '') !== (y.date || '')) return false;
        }
        return true;
    },

    async _createAttendanceBackupBeforeSave(nextAttendance) {
        try {
            const current = await this.getAttendance();
            if (!Array.isArray(current) || current.length === 0) return;
            if (this._isAttendanceSame(current, nextAttendance)) return;

            const manifestKey = this.KEYS.ATTENDANCE_BACKUP_MANIFEST;
            let manifest = await FileStorage.loadData(manifestKey);
            if (!manifest || typeof manifest !== 'object') manifest = {};
            const maxBackups = 3;
            const nextSlot = Number.isInteger(manifest.nextSlot) ? manifest.nextSlot : 1;
            const slot = Math.min(Math.max(nextSlot, 1), maxBackups);

            await FileStorage.saveData(this._getAttendanceBackupKey(slot), current);

            const range = this._getAttendanceDateRange(current);
            const snapshots = Array.isArray(manifest.snapshots) ? manifest.snapshots.filter(Boolean) : [];
            const pruned = snapshots.filter(s => s.slot !== slot);
            pruned.unshift({
                slot,
                createdAt: new Date().toISOString(),
                recordCount: current.length,
                startDate: range.startDate,
                endDate: range.endDate
            });
            manifest.snapshots = pruned.slice(0, maxBackups);
            manifest.nextSlot = (slot % maxBackups) + 1;
            await FileStorage.saveData(manifestKey, manifest);
        } catch (e) {
            console.warn('[Attendance Backup] Snapshot skipped:', e);
        }
    },

    async listAttendanceBackups() {
        const manifest = await FileStorage.loadData(this.KEYS.ATTENDANCE_BACKUP_MANIFEST);
        if (!manifest || !Array.isArray(manifest.snapshots)) return [];
        return [...manifest.snapshots].sort((a, b) => {
            const ta = Date.parse(a?.createdAt || 0) || 0;
            const tb = Date.parse(b?.createdAt || 0) || 0;
            return tb - ta;
        });
    },

    async restoreAttendanceBackup(slot) {
        const slotNum = parseInt(slot, 10);
        if (!Number.isInteger(slotNum) || slotNum < 1 || slotNum > 3) {
            throw new Error('Invalid backup slot. Valid slots: 1, 2, 3');
        }
        const backup = await FileStorage.loadData(this._getAttendanceBackupKey(slotNum));
        if (!Array.isArray(backup) || backup.length === 0) {
            throw new Error(`Attendance backup slot ${slotNum} is empty — restore stopped, current attendance kept.`);
        }
        const current = await this.getAttendance();
        const guard = this.evaluateDangerousReplace(
            this.KEYS.ATTENDANCE, backup, current, { allowIntentionalShrink: true });
        if (!guard.ok) throw new Error(guard.reasons.join(' '));
        // Pre-action backup of current attendance into the rotating slots.
        await this._createAttendanceBackupBeforeSave(backup);
        const ok = await this.saveData(this.KEYS.ATTENDANCE, backup,
            { skipPreSaveMerge: true, allowProtectedWipe: true });
        if (ok === false) throw new Error('Attendance restore was blocked by a data-safety guard.');
        return backup.length;
    },

    async getAttendanceByDateRange(startDate, endDate) {
        const attendance = await this.getAttendance();
        return attendance.filter(record => {
            const recordDate = new Date(record.date);
            return recordDate >= startDate && recordDate <= endDate;
        });
    },

    async getAttendanceByMonth(year, month) {
        const cacheKey = `${year}_${month}`;
        if (this._attendanceByMonthCache.has(cacheKey)) {
            return this._attendanceByMonthCache.get(cacheKey);
        }
        const attendance = await this.getAttendance();
        const out = [];
        for (let i = 0; i < attendance.length; i++) {
            const record = attendance[i];
            const recordDate = new Date(record.date);
            if (recordDate.getFullYear() === year && recordDate.getMonth() === month) {
                out.push(record);
            }
        }
        this._attendanceByMonthCache.set(cacheKey, out);
        return out;
    },

    async getAttendanceByEmployee(employeeName, startDate, endDate) {
        const attendance = await this.getAttendance();
        return attendance.filter(record => {
            const recordDate = new Date(record.date);
            return record.employee === employeeName &&
                recordDate >= startDate &&
                recordDate <= endDate;
        });
    },

    // Holiday Operations
    async getHolidays() {
        const data = await this.loadData(this.KEYS.HOLIDAYS);
        return data || [];
    },

    async saveHolidays(holidays) {
        await this.saveData(this.KEYS.HOLIDAYS, holidays);
    },

    /** Set of holiday date strings (YYYY-MM-DD) for synchronous checks. */
    holidayDateSet(holidays) {
        const set = new Set();
        (Array.isArray(holidays) ? holidays : []).forEach((h) => {
            if (h && h.date) set.add(this.formatDate(new Date(h.date)));
        });
        return set;
    },

    /**
     * Synchronous holiday check. Pass a prefetched holiday array/Set when
     * available; otherwise falls back to the already-loaded cache/local
     * mirror. Never returns a Promise (a Promise is always truthy, which
     * misclassified every Sunday as a holiday for OT).
     */
    isHolidaySync(date, holidaysOrSet) {
        if (!date || Number.isNaN(new Date(date).getTime())) return false;
        let set = null;
        if (holidaysOrSet instanceof Set) set = holidaysOrSet;
        else if (Array.isArray(holidaysOrSet)) set = this.holidayDateSet(holidaysOrSet);
        else {
            const cached = this.getData(this.KEYS.HOLIDAYS);
            set = this.holidayDateSet(Array.isArray(cached) ? cached : []);
        }
        return set.has(this.formatDate(new Date(date)));
    },

    async isHoliday(date) {
        const holidays = await this.getHolidays();
        return this.isHolidaySync(date, holidays);
    },

    isSunday(date) {
        return date.getDay() === 0;
    },

    async getHolidayReason(date) {
        if (this.isSunday(date)) {
            return 'Sunday';
        }
        const holidays = await this.getHolidays();
        const dateStr = this.formatDate(date);
        const holiday = holidays.find(h => this.formatDate(new Date(h.date)) === dateStr);
        return holiday ? holiday.reason : '';
    },

    // Advance Operations
    async getAdvances() {
        const data = await this.loadData(this.KEYS.ADVANCES);
        if (Array.isArray(data)) return data;
        // Legacy / corrupt payloads (e.g. object map) would break .sort/.push in the UI
        if (data != null && typeof data === 'object') {
            const vals = Object.values(data);
            if (vals.length && vals.every((x) => x && typeof x === 'object')) return vals;
        }
        return [];
    },

    async saveAdvances(advances) {
        const list = Array.isArray(advances) ? advances : [];
        return await this.saveData(this.KEYS.ADVANCES, list);
    },

    async getAdvancesByEmployee(employeeName, year, month) {
        const advances = await this.getAdvances();
        return advances.filter(adv => {
            if (adv.employee !== employeeName) return false;
            // If year is -1, return all advances for this employee
            if (year === -1) return true;

            const advDate = new Date(adv.date);
            return advDate.getFullYear() === year && advDate.getMonth() === month;
        });
    },

    // Get total advance for employee in a specific month (for display purposes)
    async getTotalAdvanceForEmployee(employeeName, year, month) {
        const advances = await this.getAdvancesByEmployee(employeeName, year, month);
        return advances.reduce((sum, adv) => sum + parseFloat(adv.amount || 0), 0);
    },

    // Get total advance for employee in financial year
    async getTotalAdvanceForEmployeeFY(employeeName, year, month) {
        const fy = this.getFinancialYear(new Date(year, month, 1), true);
        const fyStartDate = new Date(fy.startYear, 3, 1); // April 1
        const fyEndDate = new Date(fy.endYear, 2, 31); // March 31

        const advances = await this.getAdvances();
        const fyAdvances = advances.filter(adv => {
            if (adv.employee !== employeeName) return false;
            const advDate = new Date(adv.date);
            return advDate >= fyStartDate && advDate <= fyEndDate;
        });

        return fyAdvances.reduce((sum, adv) => sum + parseFloat(adv.amount || 0), 0);
    },

    // Get total advance balance for employee (all time)
    async getTotalAdvanceBalance(employeeName) {
        const advances = await this.getAdvances();
        return advances
            .filter(adv => adv.employee === employeeName)
            .reduce((sum, adv) => sum + parseFloat(adv.amount || 0), 0);
    },

    // Get cumulative debited advance amount for employee (up to a specific month)
    async getCumulativeDebitedAdvance(employeeName, year, month) {
        const settings = await this.getSettings();
        const debitedAdvances = settings.debitedAdvances || {};
        let totalDebited = 0;

        // Sum all debits up to and including the specified month
        for (const key of Object.keys(debitedAdvances)) {
            if (key.startsWith(`${employeeName}_`)) {
                const [empName, debYear, debMonth] = key.split('_');
                const debYearNum = parseInt(debYear);
                const debMonthNum = parseInt(debMonth);

                // Check if this debit is before or equal to the specified month
                if (debYearNum < year || (debYearNum === year && debMonthNum <= month)) {
                    // Only count if payout is done for that month
                    if (await this.isSalaryPayoutDone(debYearNum, debMonthNum)) {
                        totalDebited += parseFloat(debitedAdvances[key] || 0);
                    }
                }
            }
        }

        return totalDebited;
    },

    // Get debited advance amount for employee in a specific month
    async getDebitedAdvance(employeeName, year, month) {
        const settings = await this.getSettings();
        const debitedAdvances = settings.debitedAdvances || {};
        const key = `${employeeName}_${year}_${month}`;
        return parseFloat(debitedAdvances[key] || 0);
    },

    // Save debited advance amount
    async saveDebitedAdvance(employeeName, year, month, amount) {
        const settings = await this.getSettings();
        if (!settings.debitedAdvances) {
            settings.debitedAdvances = {};
        }
        const key = `${employeeName}_${year}_${month}`;
        settings.debitedAdvances[key] = amount;
        await this.saveSettings(settings);
    },

    // Save waived advance amount (Free Funds)
    async saveWaivedAdvance(employeeName, year, month, amount) {
        const settings = await this.getSettings();
        if (!settings.waivedAdvances) {
            settings.waivedAdvances = {};
        }
        const key = `${employeeName}_${year}_${month}`;
        settings.waivedAdvances[key] = amount;
        await this.saveSettings(settings);
    },

    // Get waived advance amount
    async getWaivedAdvance(employeeName, year, month) {
        const settings = await this.getSettings();
        const waivedAdvances = settings.waivedAdvances || {};
        const key = `${employeeName}_${year}_${month}`;
        return parseFloat(waivedAdvances[key] || 0);
    },

    // Get cumulative waived advance amount for employee (up to a specific month)
    async getCumulativeWaivedAdvance(employeeName, year, month) {
        const settings = await this.getSettings();
        const waivedAdvances = settings.waivedAdvances || {};
        let totalWaived = 0;

        // Sum all waivers up to and including the specified month
        Object.keys(waivedAdvances).forEach(key => {
            if (key.startsWith(`${employeeName}_`)) {
                const [empName, wavYear, wavMonth] = key.split('_');
                const wavYearNum = parseInt(wavYear);
                const wavMonthNum = parseInt(wavMonth);

                // Check if this waiver is before or equal to the specified month
                if (wavYearNum < year || (wavYearNum === year && wavMonthNum <= month)) {
                    totalWaived += parseFloat(waivedAdvances[key] || 0);
                }
            }
        });

        return totalWaived;
    },

    // Get remaining advance balance (total - cumulative debited - cumulative waived) for financial year
    async getRemainingAdvanceBalance(employeeName, year, month) {
        const fy = this.getFinancialYear();
        const fyStartYear = fy.startYear;
        const fyEndYear = fy.endYear;

        // Get all advances given in the current financial year (April to March)
        const fyStartDate = new Date(fyStartYear, 3, 1); // April 1
        const fyEndDate = new Date(fyEndYear, 2, 31); // March 31

        const advances = await this.getAdvances();
        const fyAdvances = advances.filter(adv => {
            if (adv.employee !== employeeName) return false;
            const advDate = new Date(adv.date);
            return advDate >= fyStartDate && advDate <= fyEndDate;
        });

        const totalFyAdvance = fyAdvances.reduce((sum, adv) => sum + parseFloat(adv.amount || 0), 0);

        // Get cumulative debited amount for the financial year up to the specified month
        const cumulativeDebited = await this.getCumulativeDebitedAdvance(employeeName, year, month);

        // Get cumulative waived amount for the financial year up to the specified month
        const cumulativeWaived = await this.getCumulativeWaivedAdvance(employeeName, year, month);

        // Calculate remaining balance for current FY
        const remainingFyBalance = Math.max(totalFyAdvance - cumulativeDebited - cumulativeWaived, 0);

        // If we're in a new financial year, check for carry forward from previous FY
        if (year > fyEndYear || (year === fyEndYear && month > 2)) {
            // We're in a new FY, need to check previous FY balance
            const prevFy = this.getFinancialYear(new Date(year, month, 1), true);
            const prevFyStartYear = prevFy.startYear;
            const prevFyEndYear = prevFy.endYear;

            // Get advances from previous FY
            const prevFyStartDate = new Date(prevFyStartYear, 3, 1);
            const prevFyEndDate = new Date(prevFyEndYear, 2, 31);

            const prevFyAdvances = advances.filter(adv => {
                if (adv.employee !== employeeName) return false;
                const advDate = new Date(adv.date);
                return advDate >= prevFyStartDate && advDate <= prevFyEndDate;
            });

            const totalPrevFyAdvance = prevFyAdvances.reduce((sum, adv) => sum + parseFloat(adv.amount || 0), 0);

            // Get debited amount for previous FY (up to March)
            const prevFyDebited = await this.getCumulativeDebitedAdvance(employeeName, prevFyEndYear, 2);

            // Get waived amount for previous FY (up to March)
            const prevFyWaived = await this.getCumulativeWaivedAdvance(employeeName, prevFyEndYear, 2);

            const prevFyRemaining = Math.max(totalPrevFyAdvance - prevFyDebited - prevFyWaived, 0);

            // Carry forward previous FY balance
            return remainingFyBalance + prevFyRemaining;
        }

        return remainingFyBalance;
    },



    // Settings Operations
    async getSettings() {
        const data = await this.loadData(this.KEYS.SETTINGS);
        const parsed = data || this.DEFAULT_SETTINGS;
        // Ensure new properties exist for backward compatibility
        if (!parsed.salaryPayouts) {
            parsed.salaryPayouts = {};
        }
        return parsed;
    },

    async saveSettings(settings) {
        await this.saveData(this.KEYS.SETTINGS, settings);
    },

    // Mark salary payout as completed for a specific month (year, monthIndex 0-11)


    // Cancel salary payout for a specific month for selected employees
    async cancelSalaryPayout(year, month, employeeNames) {
        const settings = await this.getSettings();
        const key = `${year}_${month}`;

        // 1. Remove debited advances for selected employees (including 0-amount records)
        if (settings.debitedAdvances) {
            employeeNames.forEach(empName => {
                const k = `${empName}_${year}_${month}`;
                if (Object.prototype.hasOwnProperty.call(settings.debitedAdvances, k)) {
                    delete settings.debitedAdvances[k];
                }
            });
        }

        // 2. Remove waived advances for selected employees (including 0-amount records)
        if (settings.waivedAdvances) {
            employeeNames.forEach(empName => {
                const k = `${empName}_${year}_${month}`;
                if (Object.prototype.hasOwnProperty.call(settings.waivedAdvances, k)) {
                    delete settings.waivedAdvances[k];
                }
            });
        }

        // 3. Update Payout record
        if (settings.salaryPayouts && settings.salaryPayouts[key]) {
            const payout = settings.salaryPayouts[key];

            // Remove from employee list
            if (Array.isArray(payout.employees)) {
                payout.employees = payout.employees.filter(name => !employeeNames.includes(name));
            }

            // Remove from individualPayouts
            if (payout.individualPayouts) {
                employeeNames.forEach(name => {
                    delete payout.individualPayouts[name];
                });
            }

            // Re-calculate totalPaid
            if (payout.individualPayouts) {
                payout.totalPaid = Object.values(payout.individualPayouts).reduce((sum, val) => sum + val, 0);
            } else {
                // Fallback for legacy records
                payout.totalPaid = 0;
            }

            // Re-calculate 'done' status
            const activeEmployees = await this.getEmployeesActiveInMonth(year, month);
            const monthlyEmployees = activeEmployees.filter(emp => (emp.salaryType || 'monthly') === 'monthly');
            const allMonthlyPaid = monthlyEmployees.length > 0 && monthlyEmployees.every(emp => payout.employees.includes(emp.name));

            payout.done = allMonthlyPaid;

            // If NO employees left, just remove the whole record
            if (payout.employees.length === 0) {
                delete settings.salaryPayouts[key];
            }
        }

        await this.saveSettings(settings);
        console.log(`Canceled salary payout for ${employeeNames.length} employees in ${year}-${month}`);
    },

    // Check if salary payout is completed for a specific month
    async isSalaryPayoutDone(year, month) {
        const settings = await this.getSettings();
        const payouts = settings.salaryPayouts || {};
        const key = `${year}_${month}`;
        const record = payouts[key];
        return !!(record && record.done);
    },

    // Check if ANY employee has a salary payout for the month
    async hasAnySalaryPayout(year, month) {
        const settings = await this.getSettings();

        // Check debited advances
        if (settings.debitedAdvances) {
            const hasDebits = Object.keys(settings.debitedAdvances).some(key => key.endsWith(`_${year}_${month}`));
            if (hasDebits) return true;
        }

        // Check waived advances
        if (settings.waivedAdvances) {
            const hasWaivers = Object.keys(settings.waivedAdvances).some(key => key.endsWith(`_${year}_${month}`));
            if (hasWaivers) return true;
        }

        return false;
    },

    // Get salary payout details for a specific month
    async getSalaryPayoutDetails(year, month) {
        const settings = await this.getSettings();
        const payouts = settings.salaryPayouts || {};
        const key = `${year}_${month}`;
        return payouts[key] || null;
    },

    async getOTRate() {
        const settings = await this.getSettings();
        return settings.otRate || this.DEFAULT_SETTINGS.otRate;
    },

    // Utility Functions
    /**
     * Validate IFSC code format
     * Format: First 4 alpha, 5th is 0, last 6 alphanumeric
     * Example: SBIN0001234
     */
    validateIFSC(ifsc) {
        if (!ifsc) return { valid: false, message: "IFSC code is required" };
        const pattern = /^[A-Z]{4}0[A-Z0-9]{6}$/;
        if (!pattern.test(ifsc)) {
            return { valid: false, message: "Invalid IFSC format (e.g., SBIN0001234)" };
        }
        return { valid: true };
    },

    /**
     * Validate PAN number format
     * Format: 5 alpha, 4 numeric, 1 alpha
     * Example: ABCDE1234F
     */
    validatePAN(pan) {
        if (!pan) return { valid: true }; // PAN is optional
        const pattern = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
        if (!pattern.test(pan)) {
            return { valid: false, message: "Invalid PAN format (e.g., ABCDE1234F)" };
        }
        return { valid: true };
    },

    /**
     * Validate Aadhaar number
     * Format: 12 digits
     */
    validateAadhaar(aadhaar) {
        if (!aadhaar) return { valid: true }; // Aadhaar is optional
        const pattern = /^[0-9]{12}$/;
        if (!pattern.test(aadhaar)) {
            return { valid: false, message: "Aadhaar must be exactly 12 digits" };
        }
        return { valid: true };
    },

    /**
     * Validate employee bank details (when paymentMode = 'bank')
     */
    validateBankDetails(employee) {
        if (employee.paymentMode !== 'bank') {
            return { valid: true }; // Bank details not required for cash/cheque
        }

        const errors = [];
        const bank = employee.bank || {};

        if (!bank.beneficiaryName || !bank.beneficiaryName.trim()) {
            errors.push("Beneficiary name is required for bank payment");
        }
        if (!bank.accountNo || !bank.accountNo.trim()) {
            errors.push("Account number is required for bank payment");
        }
        if (!bank.branchName || !bank.branchName.trim()) {
            errors.push("Branch name is required for bank payment");
        }
        if (!bank.address || !bank.address.trim()) {
            errors.push("Bank branch address is required for bank payment");
        }

        // Validate IFSC
        const ifscValidation = this.validateIFSC(bank.ifsc);
        if (!ifscValidation.valid) {
            errors.push(ifscValidation.message);
        }

        return {
            valid: errors.length === 0,
            errors: errors
        };
    },

    formatDate(date) {
        if (!date) return '';
        const d = new Date(date);
        const year = d.getFullYear();
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    },

    formatDateDisplay(date) {
        if (!date) return '';
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const raw = String(date).trim();
        const ymd = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (ymd) {
            const monthIdx = Number(ymd[2]) - 1;
            if (monthIdx >= 0 && monthIdx <= 11) {
                return `${Number(ymd[3])} ${months[monthIdx]} ${ymd[1]}`;
            }
        }
        const d = new Date(date);
        if (Number.isNaN(d.getTime())) return '';
        return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
    },

    formatMonthYear(year, month) {
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        return `${months[month]}-${year}`;
    },

    // Format time from 24h to 12h AM/PM format
    formatTimeDisplay(time24) {
        if (!time24) return '-';
        const [hour, minute] = time24.split(':').map(Number);
        let displayHour = hour;
        let period = 'AM';

        if (hour === 0) {
            displayHour = 12;
            period = 'AM';
        } else if (hour === 12) {
            displayHour = 12;
            period = 'PM';
        } else if (hour > 12) {
            displayHour = hour - 12;
            period = 'PM';
        }

        return `${displayHour}:${String(minute).padStart(2, '0')} ${period}`;
    },

    parseMonthYear(monthYearStr) {
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const parts = monthYearStr.split('-');
        if (parts.length !== 2) return null;
        const month = months.indexOf(parts[0]);
        const year = parseInt(parts[1]);
        if (month === -1 || isNaN(year)) return null;
        return { year, month };
    },



    getDaysInMonth(year, month) {
        return new Date(year, month + 1, 0).getDate();
    },

    // Generate time slots (30-minute intervals) with AM/PM
    generateTimeSlots() {
        const slots = [];
        for (let hour = 0; hour < 24; hour++) {
            for (let minute = 0; minute < 60; minute += 30) {
                let displayHour = hour;
                let period = 'AM';

                if (hour === 0) {
                    displayHour = 12;
                    period = 'AM';
                } else if (hour === 12) {
                    displayHour = 12;
                    period = 'PM';
                } else if (hour > 12) {
                    displayHour = hour - 12;
                    period = 'PM';
                }

                const timeStr24 = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
                const timeStr12 = `${displayHour}:${String(minute).padStart(2, '0')} ${period}`;
                slots.push({ value: timeStr24, display: timeStr12 });
            }
        }
        return slots;
    },

    // Calculate hours between two times (supports overnight, handles 24h format)
    calculateHours(checkIn, checkOut) {
        if (!checkIn || !checkOut) return 0;

        // Parse time - handle both 24h format (HH:MM) and 12h format (H:MM AM/PM)
        let inHour, inMin, outHour, outMin;

        // Check if it's 12h format (contains AM/PM)
        if (checkIn.includes('AM') || checkIn.includes('PM')) {
            const inParts = checkIn.match(/(\d+):(\d+)\s*(AM|PM)/i);
            if (inParts) {
                inHour = parseInt(inParts[1]);
                inMin = parseInt(inParts[2]);
                const inPeriod = inParts[3].toUpperCase();
                if (inPeriod === 'PM' && inHour !== 12) inHour += 12;
                if (inPeriod === 'AM' && inHour === 12) inHour = 0;
            } else return 0;
        } else {
            [inHour, inMin] = checkIn.split(':').map(Number);
        }

        if (checkOut.includes('AM') || checkOut.includes('PM')) {
            const outParts = checkOut.match(/(\d+):(\d+)\s*(AM|PM)/i);
            if (outParts) {
                outHour = parseInt(outParts[1]);
                outMin = parseInt(outParts[2]);
                const outPeriod = outParts[3].toUpperCase();
                if (outPeriod === 'PM' && outHour !== 12) outHour += 12;
                if (outPeriod === 'AM' && outHour === 12) outHour = 0;
            } else return 0;
        } else {
            [outHour, outMin] = checkOut.split(':').map(Number);
        }

        let inMinutes = inHour * 60 + inMin;
        let outMinutes = outHour * 60 + outMin;

        // Handle overnight shift
        if (outMinutes < inMinutes) {
            outMinutes += 24 * 60; // Add 24 hours
        }

        return (outMinutes - inMinutes) / 60;
    },

    // Calculate OT Hours based on new rules
    calculateOTHours(workedHours, status, overTime, isHoliday = false, isSunday = false) {
        // Rule 0: If Over-Time is "H-Working" - Full worked hours as OT (Holiday Working)
        // This takes priority - working on holiday means full hours count as OT
        if (overTime === 'H-Working' || overTime === 'Holiday working') {
            return workedHours; // Full hours for holiday working
        }

        // Rule 0.5: If Over-Time is explicitly "No", return 0 (except for H-Working status)
        // UPDATE: Even for H-Working, if OT is "No", it should be 0 OT (but will be double pay in salary calc)
        if (overTime === 'No') {
            return 0;
        }

        // Rule 1: Unpaid Leave / Paid Leave / Sick Leave / Holiday (not working) - OT = 0
        if (status === 'Unpaid Leave' || status === 'Paid Leave' || status === 'Sick Leave' || (status === 'Holiday' && overTime !== 'H-Working')) {
            return 0;
        }

        // Rule 2: Working on Holiday or Sunday (H-Working status)
        if (status === 'H-Working' || (isHoliday && status === 'Present') || (isSunday && status === 'Present')) {
            // If OT is "Yes", calculate as normal working day (Total - 9)
            if (overTime === 'Yes') {
                return Math.max(workedHours - 9, 0);
            }
            // If OT is "H-Working" (handled above) -> Full hours
            // If OT is "No" (handled above) -> 0

            // Default fallback if OT not specified but status is H-Working:
            // Assume full hours if not specified? Or assume normal rules?
            // Let's assume full hours for backward compatibility if OT is undefined,
            // BUT if OT is explicitly "Yes", we use the new rule.
            return workedHours;
        }

        // Rule 3: Half Day - Normally 0, but can have OT if extra hours (4.5 hours is half day)
        if (status === 'Half Day') {
            // Only calculate OT if overTime is not "No"
            if (overTime === 'No') {
                return 0;
            }
            const halfDayHours = 4.5;
            return Math.max(workedHours - halfDayHours, 0);
        }

        // Rule 4: Normal working day - OT = MAX(Worked Hours - 9, 0)
        if (status === 'Present') {
            if (overTime === 'Yes') {
                return Math.max(workedHours - 9, 0);
            }
            // If overTime is "No", return 0
            if (overTime === 'No') {
                return 0;
            }
            // If overTime is not explicitly set, still calculate if hours > 9 (for backward compatibility)
            return Math.max(workedHours - 9, 0);
        }

        return 0;
    },

    // Calculate Per Hour Salary for OT Pay calculation
    // Always uses fixed 30 days for OT rate calculation
    calculatePerHourSalary(baseSalary, salaryType = 'monthly') {
        let perDaySalary;

        if (salaryType === 'daily') {
            perDaySalary = baseSalary;
        } else {
            // Monthly salary divided by fixed 30 days for OT calculation
            perDaySalary = baseSalary / 30;
        }

        // Per hour salary = Per day salary ÷ 8 hours
        return perDaySalary / 8;
    },

    calculateHWorkingPerHour(perDaySalary) {
        if (!perDaySalary) return 0;
        return perDaySalary / 9;
    },

    // Calculate OT Pay based on selected method
    // OT rate always uses fixed 30 days for monthly employees
    calculateOTPay(otHours, baseSalary, salaryType = 'monthly', options = {}) {
        const {
            hWorkingOtHours = 0,
            sOtHours = 0,
            returnBreakdown = false
        } = options;

        if (otHours <= 0) {
            return returnBreakdown ? {
                totalPay: 0,
                standardHours: 0,
                standardRate: 0,
                standardPay: 0,
                hWorkingHours: 0,
                hWorkingRate: 0,
                hWorkingPay: 0,
                sOtHours: 0,
                sOtRate: 0,
                sOtPay: 0
            } : 0;
        }

        const standardOtHours = Math.max(otHours - hWorkingOtHours - sOtHours, 0);
        // Use provided settings or fall back to defaults (cannot await here as function is sync)
        const settings = options.settings || this.DEFAULT_SETTINGS;
        const sOtMethod = settings.otCalculationMethod || 'salaryBased8'; // Use S-OT method for standard OT too

        // OT rate ALWAYS uses fixed 30 days, not actual days in month
        const daySalary = salaryType === 'daily' ? baseSalary : baseSalary / 30;

        // Standard OT uses S-OT calculation method
        let standardRate = 0;
        if (standardOtHours > 0) {
            if (sOtMethod === 'fixedRate') {
                standardRate = settings.otRate || this.DEFAULT_SETTINGS.otRate;
            } else if (sOtMethod === 'salaryBased9') {
                standardRate = daySalary / 9;
            } else {
                standardRate = daySalary / 8;
            }
        }
        const standardPay = standardOtHours * standardRate;

        // H-OT Calculation Logic
        const hOtMethod = settings.hOtCalculationMethod || 'salaryBased8'; // Default to /8
        let hWorkingRate = 0;

        if (hWorkingOtHours > 0) {
            if (hOtMethod === 'fixedRate') {
                // Use the same fixed rate as normal OT
                hWorkingRate = settings.otRate || this.DEFAULT_SETTINGS.otRate;
            } else if (hOtMethod === 'salaryBased9') {
                // Salary / 30 / 9
                hWorkingRate = daySalary / 9;
            } else {
                // Default: salaryBased8 (Salary / 30 / 8)
                hWorkingRate = daySalary / 8;
            }
        }

        const hWorkingPay = hWorkingOtHours * hWorkingRate;

        // S-OT Calculation Logic (reuse sOtMethod from above)
        let sOtRate = 0;

        if (sOtHours > 0) {
            if (sOtMethod === 'fixedRate') {
                sOtRate = settings.otRate || this.DEFAULT_SETTINGS.otRate;
            } else if (sOtMethod === 'salaryBased9') {
                sOtRate = daySalary / 9;
            } else {
                sOtRate = daySalary / 8;
            }
        }

        const sOtPay = sOtHours * sOtRate;

        const totalPay = standardPay + hWorkingPay + sOtPay;

        if (returnBreakdown) {
            return {
                totalPay,
                standardHours: standardOtHours,
                standardRate,
                standardPay,
                hWorkingHours: hWorkingOtHours,
                hWorkingRate,
                hWorkingPay,
                sOtHours,
                sOtRate,
                sOtPay
            };
        }

        return totalPay;
    },

    // Get OT calculation method
    getOTCalculationMethod() {
        const settings = this.getSettings();
        return settings.otCalculationMethod || this.DEFAULT_SETTINGS.otCalculationMethod;
    },

    // Export all data for backup
    exportAllData() {
        return {
            employees: this.getEmployees(),
            attendance: this.getAttendance(),
            holidays: this.getHolidays(),
            advances: this.getAdvances(),
            settings: this.getSettings(),
            exportDate: new Date().toISOString()
        };
    },

    // Import data from backup
    importData(data) {
        if (data.employees) this.saveEmployees(data.employees);
        if (data.attendance) this.saveAttendance(data.attendance);
        if (data.holidays) this.saveHolidays(data.holidays);
        if (data.advances) this.saveAdvances(data.advances);
        if (data.settings) this.saveSettings(data.settings);
    },

    // ========================================
    // PHASE 3: Salary Payout Tracking
    // ========================================

    /**
     * Check if salary payout has been done for a specific month
     * @param {number} year - The year
     * @param {number} month - The month (0-11)
     * @returns {Promise<boolean>} True if payout is done
     */
    async isSalaryPayoutDone(year, month) {
        const settings = await this.getSettings();
        const payouts = settings.salaryPayouts || {};
        const key = `${year}_${month}`;
        return payouts[key]?.done === true;
    },

    /**
     * Check if ANY salary payout exists for a specific month (even if partial)
     * @param {number} year - The year
     * @param {number} month - The month (0-11)
     * @returns {Promise<boolean>} True if any payout exists
     */
    async hasAnySalaryPayout(year, month) {
        const settings = await this.getSettings();
        const payouts = settings.salaryPayouts || {};
        const key = `${year}_${month}`;
        // Return true if the record exists and has employees
        return !!(payouts[key] && payouts[key].employees && payouts[key].employees.length > 0);
    },

    /**
     * Get salary payout details for a specific month
     * @param {number} year - The year
     * @param {number} month - The month (0-11)
     * @returns {Promise<Object|null>} Payout details or null
     */
    async getSalaryPayoutDetails(year, month) {
        const settings = await this.getSettings();
        const payouts = settings.salaryPayouts || {};
        const key = `${year}_${month}`;
        return payouts[key] || null;
    },

    /**
     * Mark salary payout as done for a specific month
     * @param {number} year - The year
     * @param {number} month - The month (0-11)
     * @param {Object} details - Payout details
     */
    async markSalaryPayoutDone(year, month, details) {
        const settings = await this.getSettings();
        if (!settings.salaryPayouts) {
            settings.salaryPayouts = {};
        }

        const key = `${year}_${month}`;
        const existing = settings.salaryPayouts[key] || {
            done: false,
            employees: [],
            individualPayouts: {},
            totalPaid: 0
        };

        // Merge employees (avoid duplicates)
        const newEmployees = details.employees || [];
        const mergedEmployees = [...new Set([...(existing.employees || []), ...newEmployees])];

        // Store individual payouts for accurate total tracking
        if (!existing.individualPayouts) existing.individualPayouts = {};

        // We can't easily know individual amounts from the old 'totalPaid' if 'individualPayouts' was missing
        // So we update what we have.
        if (details.payoutData && Array.isArray(details.payoutData)) {
            // If full payout data provided, use it to update individual mapping
            details.payoutData.forEach(item => {
                existing.individualPayouts[item.name] = item.netSalary || 0;
            });
        } else if (details.employees && details.totalPaid != null && details.employees.length === 1) {
            // If only one employee provided, we can map it
            existing.individualPayouts[details.employees[0]] = details.totalPaid;
        }

        // Re-calculate totalPaid from individual mapping if possible
        const totalPaid = Object.values(existing.individualPayouts).reduce((sum, val) => sum + val, 0) || details.totalPaid || existing.totalPaid;

        // Check if all Monthly employees are paid
        const activeEmployees = await this.getEmployeesActiveInMonth(year, month);
        const monthlyEmployees = activeEmployees.filter(emp => (emp.salaryType || 'monthly') === 'monthly');
        const allMonthlyPaid = monthlyEmployees.length > 0 && monthlyEmployees.every(emp => mergedEmployees.includes(emp.name));

        settings.salaryPayouts[key] = {
            done: allMonthlyPaid,
            creditDate: details.creditDate || existing.creditDate || null,
            generatedAt: new Date().toISOString(),
            employees: mergedEmployees,
            individualPayouts: existing.individualPayouts,
            totalPaid: totalPaid
        };

        await this.saveSettings(settings);
        console.log(`Updated salary payout for ${year}-${month}. Done: ${allMonthlyPaid}`);
    },

    _payoutNameEquals(a, b) {
        return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
    },

    _parseEmployeeMonthKey(key) {
        const m = String(key || '').match(/^(.*)_(\d{4})_(\d{1,2})$/);
        if (!m) return null;
        return { name: m[1], year: Number(m[2]), month: Number(m[3]) };
    },

    _attendanceYearMonthKey(record) {
        const raw = String((record && record.date) || '').trim();
        const ymd = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (ymd) return `${Number(ymd[1])}_${Number(ymd[2]) - 1}`;
        const d = new Date(record && record.date);
        if (Number.isNaN(d.getTime())) return '';
        return `${d.getFullYear()}_${d.getMonth()}`;
    },

    _monthIndex(year, month) {
        return Number(year) * 12 + Number(month);
    },

    _fromMonthIndex(idx) {
        return { year: Math.floor(idx / 12), month: idx % 12 };
    },

    employeeIncludedInPayoutRecord(record, employeeName) {
        if (!record || !employeeName) return false;
        const names = Array.isArray(record.employees) ? record.employees : [];
        if (names.some(n => this._payoutNameEquals(n, employeeName))) return true;
        if (record.individualPayouts) {
            return Object.keys(record.individualPayouts).some(n => this._payoutNameEquals(n, employeeName));
        }
        return false;
    },

    /**
     * Months the company ran payroll: payout headers, debit/waiver keys,
     * plus single-month holes between two paid months (e.g. Jan 2026 between Dec and Feb).
     */
    getCompanyPayrollMonthKeys(settings) {
        const settingsObj = settings || {};
        const keys = new Set();
        Object.keys(settingsObj.salaryPayouts || {}).forEach(k => {
            if (/^\d{4}_\d{1,2}$/.test(k)) keys.add(k);
        });
        const addAdvanceKeys = (bag) => {
            Object.keys(bag || {}).forEach(k => {
                const parsed = this._parseEmployeeMonthKey(k);
                if (!parsed || parsed.month < 0 || parsed.month > 11) return;
                keys.add(`${parsed.year}_${parsed.month}`);
            });
        };
        addAdvanceKeys(settingsObj.debitedAdvances);
        addAdvanceKeys(settingsObj.waivedAdvances);

        const idxs = [...keys].map(k => {
            const [y, m] = k.split('_').map(Number);
            return this._monthIndex(y, m);
        }).sort((a, b) => a - b);
        if (idxs.length) {
            for (let i = idxs[0]; i <= idxs[idxs.length - 1]; i++) {
                const hole = this._fromMonthIndex(i);
                keys.add(`${hole.year}_${hole.month}`);
            }
        }
        return keys;
    },

    /**
     * Credit date for a payroll month. Uses the stored date when present;
     * otherwise the typical next-month payday from other payouts (usually the 7th).
     */
    inferSalaryCreditDate(year, month, settings) {
        const payouts = (settings && settings.salaryPayouts) || {};
        const stored = payouts[`${year}_${month}`] && payouts[`${year}_${month}`].creditDate;
        if (stored) return stored;

        const days = [];
        Object.entries(payouts).forEach(([key, rec]) => {
            if (!rec || !rec.creditDate) return;
            const parts = String(key).split('_');
            if (parts.length !== 2) return;
            const y = Number(parts[0]);
            const m = Number(parts[1]);
            const cred = String(rec.creditDate).slice(0, 10);
            const match = cred.match(/^(\d{4})-(\d{2})-(\d{2})$/);
            if (!match) return;
            const next = new Date(y, m + 1, 1);
            if (Number(match[1]) === next.getFullYear() && Number(match[2]) === next.getMonth() + 1) {
                days.push(Number(match[3]));
            }
        });
        days.sort((a, b) => a - b);
        const typicalDay = days.length ? days[Math.floor(days.length / 2)] : 7;
        const lastDay = new Date(year, month + 2, 0).getDate();
        const day = Math.min(Math.max(typicalDay, 1), lastDay);
        const next = new Date(year, month + 1, day);
        return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    },

    /**
     * Salary payslip months for one employee.
     * Uses payout lists, debit/waiver records, and attendance in gap months
     * (Jan 2026 between Dec and Feb) so lost payout headers still appear.
     */
    getEmployeeSalaryPayslipEntries(employeeName, settings, attendanceRecords) {
        const settingsObj = settings || {};
        const map = new Map();
        const payouts = settingsObj.salaryPayouts || {};

        Object.entries(payouts).forEach(([key, rec]) => {
            const parts = String(key).split('_');
            if (parts.length !== 2) return;
            const year = Number(parts[0]);
            const month = Number(parts[1]);
            if (!Number.isFinite(year) || !Number.isFinite(month) || month < 0 || month > 11) return;
            if (!this.employeeIncludedInPayoutRecord(rec, employeeName)) return;
            let amount = null;
            if (rec.individualPayouts) {
                const hit = Object.entries(rec.individualPayouts).find(([n]) => this._payoutNameEquals(n, employeeName));
                if (hit) amount = hit[1];
            }
            map.set(`${year}_${month}`, {
                year,
                month,
                creditDate: rec.creditDate || this.inferSalaryCreditDate(year, month, settingsObj),
                amount,
                source: 'payout'
            });
        });

        const addFromAdvanceMap = (bag) => {
            Object.keys(bag || {}).forEach(k => {
                const parsed = this._parseEmployeeMonthKey(k);
                if (!parsed || !this._payoutNameEquals(parsed.name, employeeName)) return;
                if (!Number.isFinite(parsed.year) || parsed.month < 0 || parsed.month > 11) return;
                const id = `${parsed.year}_${parsed.month}`;
                if (map.has(id)) return;
                map.set(id, {
                    year: parsed.year,
                    month: parsed.month,
                    creditDate: this.inferSalaryCreditDate(parsed.year, parsed.month, settingsObj),
                    amount: null,
                    source: 'advance'
                });
            });
        };
        addFromAdvanceMap(settingsObj.debitedAdvances);
        addFromAdvanceMap(settingsObj.waivedAdvances);

        const companyMonths = this.getCompanyPayrollMonthKeys(settingsObj);
        const empMonths = new Set();
        (attendanceRecords || []).forEach(rec => {
            if (!this._payoutNameEquals(rec.employee, employeeName)) return;
            const ym = this._attendanceYearMonthKey(rec);
            if (ym) empMonths.add(ym);
        });
        companyMonths.forEach(id => {
            if (!empMonths.has(id) || map.has(id)) return;
            const [year, month] = id.split('_').map(Number);
            map.set(id, {
                year,
                month,
                creditDate: this.inferSalaryCreditDate(year, month, settingsObj),
                amount: null,
                source: 'gap'
            });
        });

        map.forEach(entry => {
            if (!entry.creditDate) {
                entry.creditDate = this.inferSalaryCreditDate(entry.year, entry.month, settingsObj);
            }
        });

        return Array.from(map.values()).sort((a, b) => (b.year - a.year) || (b.month - a.month));
    },

    /**
     * Recreate missing month payout headers (e.g. Jan 2026, Apr 2026) when
     * attendance or advance records show the month was processed but salaryPayouts was lost.
     */
    async healMissingSalaryPayoutRecords() {
        const settings = await this.getSettings();
        if (!settings.salaryPayouts) settings.salaryPayouts = {};
        const attendance = await this.getAttendance();
        const monthNames = new Map();

        const addName = (id, name) => {
            if (!name || !id) return;
            if (!monthNames.has(id)) monthNames.set(id, new Set());
            monthNames.get(id).add(name);
        };

        Object.entries(settings.salaryPayouts).forEach(([id, rec]) => {
            (rec && rec.employees || []).forEach(n => addName(id, n));
        });
        ['debitedAdvances', 'waivedAdvances'].forEach(bag => {
            Object.keys(settings[bag] || {}).forEach(k => {
                const parsed = this._parseEmployeeMonthKey(k);
                if (!parsed) return;
                addName(`${parsed.year}_${parsed.month}`, parsed.name);
            });
        });
        (attendance || []).forEach(rec => {
            const ym = this._attendanceYearMonthKey(rec);
            if (ym) addName(ym, rec.employee);
        });

        const spanKeys = this.getCompanyPayrollMonthKeys(settings);
        let changed = false;
        spanKeys.forEach(id => {
            const names = [...(monthNames.get(id) || [])];
            if (!names.length) return;
            const [year, month] = id.split('_').map(Number);
            const existing = settings.salaryPayouts[id];
            const creditDate = (existing && existing.creditDate)
                || this.inferSalaryCreditDate(year, month, settings);
            if (existing) {
                if (!existing.creditDate) {
                    existing.creditDate = creditDate;
                    changed = true;
                }
                return;
            }

            settings.salaryPayouts[id] = {
                done: true,
                creditDate,
                generatedAt: new Date().toISOString(),
                employees: names,
                individualPayouts: {},
                totalPaid: 0
            };
            changed = true;
        });

        if (changed) await this.saveSettings(settings);
        return changed;
    },

    async ensureSalaryPayoutRecordsHealed() {
        if (this._payoutHealDone) return;
        this._payoutHealDone = true;
        try {
            await this.healMissingSalaryPayoutRecords();
        } catch (err) {
            this._payoutHealDone = false;
            console.warn('Could not restore missing salary payout months', err);
        }
    },

    /**
     * Check if a specific employee has been paid in a month
     */
    async isEmployeePaidInMonth(employeeName, year, month) {
        const settings = await this.getSettings();
        const attendance = await this.getAttendance();
        return this.getEmployeeSalaryPayslipEntries(employeeName, settings, attendance)
            .some(entry => entry.year === Number(year) && entry.month === Number(month));
    },

    /**
     * Validate bank details for all employees with bank payment mode
     * @param {Array} employees - Array of employee objects
     * @returns {Object} Validation result with errors array
     */
    validateBankDetailsForPayout(employees) {
        const errors = [];

        employees.forEach(emp => {
            if (emp.paymentMode === 'bank') {
                const validation = this.validateBankDetails(emp);
                if (!validation.valid) {
                    errors.push({
                        employee: emp.name,
                        errors: validation.errors
                    });
                }
            }
        });

        return {
            valid: errors.length === 0,
            errors: errors
        };
    },

    // Bonus Payout Operations
    async getBonusPayouts() {
        const data = await this.loadData(this.KEYS.BONUS_PAYOUTS);
        return data || [];
    },

    async saveBonusPayouts(payouts) {
        await this.saveData(this.KEYS.BONUS_PAYOUTS, payouts);
    },

    // Email Log Operations
    async getEmailLogs() {
        const data = await this.loadData(this.KEYS.EMAIL_LOGS);
        return data || [];
    },

    async saveEmailLog(log) {
        const logs = await this.getEmailLogs();
        logs.push(this.addTimestamp(log));
        await this.saveData(this.KEYS.EMAIL_LOGS, logs);
    }

};

// --- New Managers for BookKeeper Integration ---

const ExpenseManager = {
    getAllExpenses() {
        const expenses = DataManager.getData(DataManager.KEYS.EXPENSES) || DataManager.getData('gtes_expenses') || [];
        const allVouchers = DataManager.getData(DataManager.KEYS.VOUCHERS) || [];
        return expenses;
    },

    getAllCategories() {
        return DataManager.getData(DataManager.KEYS.EXPENSE_CATEGORIES) || [];
    },

    saveExpense(expense) {
        const expenses = this.getAllExpenses();
        if (expense.id) {
            const index = expenses.findIndex(e => e.id === expense.id);
            if (index !== -1) {
                expenses[index] = { ...expenses[index], ...expense, updatedAt: new Date().toISOString() };
            }
        } else {
            expense.id = 'exp_' + Date.now();
            expense.createdAt = new Date().toISOString();
            expenses.push(expense);
        }
        return DataManager.saveDataSync(DataManager.KEYS.EXPENSES, expenses);
    },

    async deleteExpense(id) {
        const expenses = this.getAllExpenses();
        const exp = expenses.find((e) => e.id === id);
        if (exp) {
            const bin = DataManager.getData(DataManager.KEYS.RECYCLE_BIN) || [];
            bin.push({
                ...exp,
                _deletedAt: new Date().toISOString(),
                _recordType: 'expense'
            });
            await DataManager.saveData(DataManager.KEYS.RECYCLE_BIN, bin, { skipPreSaveMerge: true });
        }
        const filtered = expenses.filter((e) => e.id !== id);
        await DataManager.saveData(DataManager.KEYS.EXPENSES, filtered, { skipPreSaveMerge: true });
        return true;
    },

    async restoreExpense(id) {
        const bin = DataManager.getData(DataManager.KEYS.RECYCLE_BIN) || [];
        const index = bin.findIndex((item) => item.id === id && item._recordType === 'expense');
        if (index === -1) throw new Error('Record not found in Recycle Bin');

        const record = { ...bin[index] };
        delete record._deletedAt;
        delete record._recordType;

        const expenses = this.getAllExpenses();
        expenses.push(record);
        const newBin = bin.filter((_, i) => i !== index);

        await DataManager.saveData(DataManager.KEYS.EXPENSES, expenses);
        await DataManager.saveData(DataManager.KEYS.RECYCLE_BIN, newBin, { skipPreSaveMerge: true });
        return record;
    },

    addCategory(name, type = 'indirect') {
        const categories = this.getAllCategories();
        const newCat = {
            id: 'cat_' + Date.now(),
            name,
            type
        };
        categories.push(newCat);
        return DataManager.saveDataSync(DataManager.KEYS.EXPENSE_CATEGORIES, categories);
    },

    // Get total expenses between dates
    getTotalExpenses(startDate, endDate) {
        const expenses = this.getAllExpenses();
        return expenses
            .filter(e => {
                const d = new Date(e.date);
                return d >= startDate && d <= endDate;
            })
            .reduce((sum, e) => sum + (parseFloat(e.amount) || 0), 0);
    },

    // Get expenses by category for a period
    getExpensesByCategory(startDate, endDate) {
        const expenses = this.getAllExpenses();
        const categoryMap = {};

        expenses.forEach(e => {
            const d = new Date(e.date);
            if (d >= startDate && d <= endDate) {
                const cat = e.category || 'Uncategorized';
                categoryMap[cat] = (categoryMap[cat] || 0) + (parseFloat(e.amount) || 0);
            }
        });

        return categoryMap;
    }
};

const EstimateManager = {
    getAllEstimates() {
        return DataManager.getData(DataManager.KEYS.ESTIMATES) || [];
    },

    getEstimate(id) {
        return this.getAllEstimates().find(e => e.id === id);
    },

    saveEstimate(estimate) {
        const estimates = this.getAllEstimates();
        if (estimate.id) {
            const index = estimates.findIndex(e => e.id === estimate.id);
            if (index !== -1) {
                estimates[index] = { ...estimates[index], ...estimate, updatedAt: new Date().toISOString() };
            }
        } else {
            estimate.id = this.generateEstimateNumber();
            estimate.createdAt = new Date().toISOString();
            estimate.status = 'pending'; // pending, accepted, rejected, converted
            estimates.push(estimate);
        }
        return DataManager.saveDataSync(DataManager.KEYS.ESTIMATES, estimates);
    },

    deleteEstimate(id) {
        const estimates = this.getAllEstimates().filter(e => e.id !== id);
        return DataManager.saveDataSync(DataManager.KEYS.ESTIMATES, estimates);
    },

    generateEstimateNumber() {
        const estimates = this.getAllEstimates();
        const currentYear = new Date().getFullYear();
        const count = estimates.filter(e => e.id.startsWith(`EST-${currentYear}`)).length + 1;
        return `EST-${currentYear}-${String(count).padStart(3, '0')}`;
    },

    updateStatus(id, status) {
        const estimates = this.getAllEstimates();
        const index = estimates.findIndex(e => e.id === id);
        if (index !== -1) {
            estimates[index].status = status;
            return DataManager.saveDataSync(DataManager.KEYS.ESTIMATES, estimates);
        }
        return false;
    }
};

const RecurringInvoiceManager = {
    getAll() {
        return DataManager.getData(DataManager.KEYS.RECURRING_INVOICES) || [];
    },

    save(recurring) {
        const list = this.getAll();
        if (recurring.id) {
            const index = list.findIndex(r => r.id === recurring.id);
            if (index !== -1) list[index] = { ...list[index], ...recurring, updatedAt: new Date().toISOString() };
        } else {
            recurring.id = 'rec_' + Date.now();
            recurring.createdAt = new Date().toISOString();
            recurring.lastGenerated = null;
            list.push(recurring);
        }
        return DataManager.saveDataSync(DataManager.KEYS.RECURRING_INVOICES, list);
    },

    delete(id) {
        const list = this.getAll().filter(r => r.id !== id);
        return DataManager.saveDataSync(DataManager.KEYS.RECURRING_INVOICES, list);
    },

    // Check and generate due invoices
    async checkAndGenerate() {
        const list = this.getAll();
        const today = new Date();
        const generated = [];

        for (const rec of list) {
            if (rec.status !== 'active') return;

            let shouldGenerate = false;
            const lastRun = rec.lastGenerated ? new Date(rec.lastGenerated) : null;
            const nextRun = lastRun ? new Date(lastRun) : new Date(rec.startDate);

            // Simple logic: if nextRun <= today
            if (rec.frequency === 'monthly') {
                if (!lastRun || (today.getMonth() !== lastRun.getMonth())) {
                    // Check if today is past the day-of-month
                    if (today.getDate() >= new Date(rec.startDate).getDate()) {
                        shouldGenerate = true;
                    }
                }
            }

            if (shouldGenerate) {
                console.log('Generating recurring invoice for:', rec.customerName);

                if (typeof window.InvoiceManager !== 'undefined') {
                    try {
                        const newInv = {
                            type: 'without-bill',
                            customerName: rec.customerName,
                            date: today.toISOString().split('T')[0],
                            items: [{
                                description: 'Recurring Service - ' + rec.frequency,
                                quantity: 1,
                                unit: 'service',
                                rate: rec.amount,
                                amount: rec.amount
                            }],
                            subtotal: rec.amount,
                            total: rec.amount,
                            status: 'pending'
                        };

                        await window.InvoiceManager.createInvoice(newInv);
                        console.log('Invoice created successfully');

                        rec.lastGenerated = today.toISOString();
                        generated.push(rec);
                    } catch (err) {
                        console.error('Error generating recurring invoice:', err);
                    }
                } else {
                    console.warn('InvoiceManager not available');
                }
            }
        }

        if (generated.length > 0) {
            this.saveAll(list);
        }
        return generated;
    },

    saveAll(list) {
        return DataManager.saveDataSync(DataManager.KEYS.RECURRING_INVOICES, list);
    }
};

// Export/Initialize
if (typeof module !== 'undefined' && typeof module.exports !== 'undefined') {
    module.exports = DataManager;
} else {
    // Initialize on load (browser/renderer only)
    DataManager.init();
}

