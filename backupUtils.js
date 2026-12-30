'use strict';
const path = require('path');

// OneDrive conflict copies (invoices-MJ-9.json, invoices-Office-2.json),
// ai-rag caches and temp files are not source data; including them bloated
// backups and one unreadable copy used to abort the whole daily backup.
function isBackupExcludedFile(file) {
    const name = String(file || '');
    if (!name.toLowerCase().endsWith('.json')) return true;
    if (/^ai-rag[_-]/i.test(name)) return true;
    if (/-(MJ|Office)(-\d+)?\.json$/i.test(name)) return true;
    if (/\.tmp\.json$/i.test(name)) return true;
    return false;
}

// Read every data file; a single bad/empty/locked file is skipped and
// reported instead of failing the entire backup.
async function collectBackupData(dataFolder, fsImpl, log) {
    const files = await fsImpl.readdir(dataFolder);
    const fullBackup = {};
    const skipped = [];
    let fileCount = 0;
    for (const file of files) {
        if (isBackupExcludedFile(file)) continue;
        try {
            const data = await fsImpl.readFile(path.join(dataFolder, file), 'utf8');
            if (!data || !data.trim()) throw new Error('empty file');
            fullBackup[path.parse(file).name] = JSON.parse(data);
            fileCount++;
        } catch (e) {
            skipped.push({ file, error: e && e.message ? e.message : String(e) });
            if (log) log(`[backup] skipped ${file}: ${skipped[skipped.length - 1].error}`);
        }
    }
    return { fullBackup, fileCount, skipped };
}

// Write via temp file + rename so a crash/quit mid-write never leaves a
// truncated backup that looks valid.
async function writeBackupAtomic(fsImpl, filePath, contents) {
    const tmpPath = `${filePath}.tmp`;
    try {
        await fsImpl.writeFile(tmpPath, contents, 'utf8');
        await fsImpl.rename(tmpPath, filePath);
    } catch (e) {
        try { await fsImpl.unlink(tmpPath); } catch (_) { /* temp may not exist */ }
        throw e;
    }
}

module.exports = { isBackupExcludedFile, collectBackupData, writeBackupAtomic };
