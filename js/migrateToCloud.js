/**
 * Deep Cloud Migrator (v2.0)
 * Handles high-fidelity synchronization of all database files to Firebase.
 * Including special handling for large files (Employees, Inventory Transactions).
 *
 * Safety: Export/Import are replace-all operations, so both directions go
 * through DataManager.guardDangerousReplace — record counts are shown in a
 * confirm dialog, a snapshot of the side being overwritten is saved first,
 * and empty/stale data (including any plain-bill drop) is blocked with no
 * data changed. Writes go through DataManager.saveData (never a direct
 * FileStorage.saveData bypass, never a cache-or-[] fallback).
 */

if (!window.DeepCloudMigrator) {
    const DeepCloudMigrator = {
        // Core database files to sync
    DB_FILES: [
        'invoices',
        'vouchers',
        'customers',
        'inventory',
        'inventoryTransactions',
        'gtes_employees',
        'gtes_tasks',
        'gtes_attendance',
        'gtes_expenses',
        'gtes_settings',
        'gtes_users',
        'gtes_advances',
        'gtes_holidays',
        'gtes_services',
        'gtes_recycle_bin'
    ],

    /** Pure local copy (disk on Electron, cache/localStorage on web). Null = missing, never []. */
    async _readLocal(key) {
        if (typeof window.electronAPI !== 'undefined' && window.electronAPI
            && typeof window.electronAPI.loadData === 'function') {
            try {
                const result = await window.electronAPI.loadData(key);
                if (result && result.success) {
                    if (result.isRaw && typeof result.data === 'string') {
                        try { return JSON.parse(result.data); } catch (_) { return null; }
                    }
                    return result.data == null ? null : result.data;
                }
            } catch (e) {
                console.warn(`[Migrator] Local read failed for ${key}:`, e);
            }
        }
        const cached = DataManager.getData(key);
        if (cached != null) return cached;
        const loaded = await DataManager.loadData(key);
        return loaded == null ? null : loaded;
    },

    /** Pure cloud copy when RTDB is reachable; FileStorage fallback otherwise. */
    async _readCloud(key) {
        if (typeof window.db !== 'undefined' && window.db && typeof window.db.ref === 'function') {
            const snapshot = await window.db.ref(key).once('value');
            if (!snapshot.exists()) return null;
            const val = snapshot.val();
            if (val != null && !Array.isArray(val) && typeof val === 'object'
                && typeof DataManager.coerceJsonArray === 'function'
                && typeof DataManager._keysStoredAsArrays === 'function'
                && DataManager._keysStoredAsArrays().has(key)) {
                return DataManager.coerceJsonArray(val);
            }
            if (key === 'gtes_users' && typeof DataManager._normalizeGtesUsersPayload === 'function') {
                return DataManager._normalizeGtesUsersPayload(val);
            }
            return val;
        }
        const data = await FileStorage.loadData(key);
        return data == null ? null : data;
    },

    async _guardedPlan(direction, keys) {
        const entries = [];
        const payloads = {};
        const existingDatasets = {};
        for (const key of keys) {
            const local = await this._readLocal(key);
            const cloud = await this._readCloud(key);
            const incoming = direction === 'export' ? local : cloud;
            const existing = direction === 'export' ? cloud : local;
            if (incoming == null && existing == null) continue;
            if (direction === 'import' && incoming == null) continue;
            entries.push({ key, label: key, incoming: incoming == null ? [] : incoming, existing: existing == null ? [] : existing });
            payloads[key] = incoming;
            existingDatasets[key] = existing == null ? [] : existing;
        }
        if (!entries.length) {
            App.showNotification('Nothing to transfer: no data found on either side.', 'warning');
            return null;
        }
        const title = direction === 'export'
            ? '⚠️ EXPORT: overwrite ALL Cloud data with this device\'s local data?'
            : '⚠️ IMPORT: overwrite ALL local data on this device with Cloud data?';
        const gate = await DataManager.guardDangerousReplace({
            title,
            entries,
            reason: direction === 'export' ? 'before_cloud_export' : 'before_cloud_import',
            snapshotKeys: entries.map((e) => e.key),
            snapshotDatasets: existingDatasets,
        });
        if (!gate.ok) {
            if (gate.cancelled) App.showNotification('Transfer cancelled. No data was changed.', 'info');
            return null;
        }
        const counts = {};
        gate.evaluations.forEach((e) => { counts[e.key] = e; });
        entries.forEach((e) => { e.incomingCount = counts[e.key].incomingCount; });
        return { entries, payloads };
    },

    async _runPlan(direction, plan) {
        let successCount = 0;
        let failCount = 0;
        const failedKeys = [];
        for (const entry of plan.entries) {
            const key = entry.key;
            try {
                console.log(`[Migrator]: ${direction === 'export' ? 'Pushing local' : 'Pulling cloud'} data for ${key} (${entry.incomingCount} record(s))...`);
                const ok = await DataManager.saveData(key, plan.payloads[key]);
                if (ok === false) throw new Error('Save blocked by data-safety guard');
                successCount++;
            } catch (error) {
                console.error(`[Migrator]: ❌ ${direction} failed for ${key}:`, error);
                failCount++;
                failedKeys.push(key);
            }
        }
        if (typeof FileStorage !== 'undefined' && FileStorage.flushPendingCloudWrites) {
            await FileStorage.flushPendingCloudWrites(5000);
        }
        return { successCount, failCount, failedKeys };
    },

    async importAll() {
        const plan = await this._guardedPlan('import', this.DB_FILES);
        if (!plan) return { ok: false };
        console.log("🚀 Starting Cloud Import (Pull)...");
        App.showNotification("Importing from Cloud...", "info");
        const { successCount, failCount, failedKeys } = await this._runPlan('import', plan);
        if (failCount === 0) {
            App.showNotification(`✅ Cloud Import Complete: ${successCount} modules downloaded.`, "success");
            setTimeout(() => window.location.reload(), 1500);
        } else {
            App.showNotification(`⚠️ Import partial: ${successCount} ok, ${failCount} failed (${failedKeys.join(', ')}).`, "warning");
        }
        return { ok: failCount === 0, successCount, failCount, failedKeys };
    },

    async importFile(key) {
        const plan = await this._guardedPlan('import', [key]);
        if (!plan) return false;
        const { failCount } = await this._runPlan('import', plan);
        return failCount === 0;
    },

    async exportAll() {
        const plan = await this._guardedPlan('export', this.DB_FILES);
        if (!plan) return { ok: false };
        console.log("🚀 Starting Cloud Export (Push)...");
        App.showNotification("Exporting to Cloud...", "info");
        const { successCount, failCount, failedKeys } = await this._runPlan('export', plan);
        if (failCount === 0) {
            App.showNotification(`✅ Cloud Export Complete: ${successCount} modules uploaded.`, "success");
        } else {
            console.error(`[Migrator]: Partial Export Failed. Failed Keys:`, failedKeys);
            App.showNotification(`⚠️ Export partial: ${successCount} ok, ${failCount} failed (${failedKeys.join(', ')}).`, "warning");
        }
        return { ok: failCount === 0, successCount, failCount, failedKeys };
    },

    async exportFile(key) {
        const plan = await this._guardedPlan('export', [key]);
        if (!plan) return false;
        const { failCount } = await this._runPlan('export', plan);
        return failCount === 0;
    }
};

window.DeepCloudMigrator = DeepCloudMigrator;
}
