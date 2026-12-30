'use strict';
const assert = require('assert');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { isBackupExcludedFile, collectBackupData, writeBackupAtomic } = require('../backupUtils');

(async () => {
    // Exclusions: conflict copies, ai-rag, temp; normal data kept
    assert.strictEqual(isBackupExcludedFile('invoices-MJ-9.json'), true);
    assert.strictEqual(isBackupExcludedFile('invoices-Office-2.json'), true);
    assert.strictEqual(isBackupExcludedFile('ai-rag_invoices.json'), true);
    assert.strictEqual(isBackupExcludedFile('invoices.json'), false);
    assert.strictEqual(isBackupExcludedFile('gtes_users.json'), false);
    assert.strictEqual(isBackupExcludedFile('notes.txt'), true);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtes-backup-'));
    await fs.writeFile(path.join(dir, 'invoices.json'), JSON.stringify([{ id: 1 }]));
    await fs.writeFile(path.join(dir, 'vouchers.json'), JSON.stringify([{ id: 2 }]));
    await fs.writeFile(path.join(dir, 'broken.json'), '{not json');
    await fs.writeFile(path.join(dir, 'empty.json'), '');
    await fs.writeFile(path.join(dir, 'invoices-MJ-9.json'), JSON.stringify([{ id: 99 }]));
    await fs.writeFile(path.join(dir, 'ai-rag_invoices.json'), '[]');

    const { fullBackup, fileCount, skipped } = await collectBackupData(dir, fs, () => {});
    assert.strictEqual(fileCount, 2);
    assert.deepStrictEqual(Object.keys(fullBackup).sort(), ['invoices', 'vouchers']);
    assert.strictEqual(skipped.length, 2);
    assert.deepStrictEqual(skipped.map(s => s.file).sort(), ['broken.json', 'empty.json']);

    // Atomic write: final file present, no temp left
    const out = path.join(dir, 'backup_full_test.json');
    await writeBackupAtomic(fs, out, JSON.stringify(fullBackup));
    assert.strictEqual(JSON.parse(await fs.readFile(out, 'utf8')).invoices[0].id, 1);
    await assert.rejects(fs.stat(out + '.tmp'));

    console.log('dailyBackup.test.js: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
