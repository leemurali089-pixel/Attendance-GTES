/**
 * MJS Prime Logic — Real Gemini AI assistant (read-only first).
 *
 * Safety rules (Lee's hard rules):
 * - API key comes ONLY from app settings (entered by Lee on this device,
 *   stored in local settings). Never hardcoded, never sent anywhere except
 *   Google's Gemini API.
 * - Answers are grounded in a read-only summary built from existing app
 *   data functions. The model is told never to invent figures.
 * - The ONLY write this assistant can propose is creating a follow-up task,
 *   and only after an on-screen Yes confirm. It runs through the existing
 *   ErpFunctions.createTaskDirect -> DataManager.saveData path, so all
 *   preserve-all / danger guards stay in force. No delete/wipe path exists.
 */
const GeminiAssistant = {
    DEFAULT_MODEL: 'gemini-2.5-flash',
    _pendingWrite: null,

    getSettings() {
        if (typeof MemoryManager !== 'undefined' && MemoryManager.getSettings) {
            return MemoryManager.getSettings() || {};
        }
        return {};
    },

    getApiKey() {
        return String(this.getSettings().geminiApiKey || '').trim();
    },

    getModel() {
        const m = String(this.getSettings().geminiModel || '').trim();
        return /^[a-z0-9.\-]+$/i.test(m) ? m : this.DEFAULT_MODEL;
    },

    isConfigured() {
        return this.getApiKey().length > 10;
    },

    /** Pure summary builder (unit-testable). Read-only aggregates only. */
    _summarize(invoices, tasks, employees, customers) {
        const inv = Array.isArray(invoices) ? invoices : [];
        const plain = inv.filter((i) => i && (i.billType === 'plain' || i.type === 'without-bill'));
        const gst = inv.filter((i) => i && !(i.billType === 'plain' || i.type === 'without-bill'));
        const bal = (i) => parseFloat(i && (i.balance ?? i.pending ?? 0)) || 0;
        const open = inv.filter((i) => bal(i) > 0.05);
        const totalOutstanding = open.reduce((s, i) => s + bal(i), 0);
        const byCustomer = {};
        for (const i of open) {
            const name = String(i.customerName || 'Unknown');
            byCustomer[name] = (byCustomer[name] || 0) + bal(i);
        }
        const topOutstanding = Object.entries(byCustomer)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 15)
            .map(([customer, amount]) => ({ customer, outstanding: Math.round(amount) }));
        const taskList = Array.isArray(tasks) ? tasks : [];
        const openTasks = taskList.filter((t) => t && (t.status === 'open' || t.status === 'pending'));
        return {
            invoiceCount: inv.length,
            plainInvoiceCount: plain.length,
            gstInvoiceCount: gst.length,
            openInvoiceCount: open.length,
            totalOutstanding: Math.round(totalOutstanding),
            topOutstanding,
            customerCount: Array.isArray(customers) ? customers.length : 0,
            employeeCount: Array.isArray(employees) ? employees.length : 0,
            openTaskCount: openTasks.length,
            openTasks: openTasks.slice(0, 10).map((t) => ({
                narration: String(t.narration || '').slice(0, 120),
                partyName: String(t.partyName || ''),
                followupDate: t.followupDate || null
            }))
        };
    },

    async buildDataSummary() {
        let invoices = [];
        try {
            if (typeof InvoiceManager !== 'undefined') {
                invoices = InvoiceManager.getInvoicesWithBalance
                    ? await InvoiceManager.getInvoicesWithBalance()
                    : (InvoiceManager.getAllInvoices ? InvoiceManager.getAllInvoices() : []);
            }
        } catch (_) { invoices = []; }
        let tasks = [], employees = [], customers = [];
        try {
            if (typeof DataManager !== 'undefined' && DataManager.getData) {
                tasks = DataManager.getData(DataManager.KEYS.TASKS) || [];
                employees = DataManager.getData(DataManager.KEYS.EMPLOYEES) || [];
                customers = DataManager.getData('customers') || [];
            }
        } catch (_) { /* summary stays partial, never blocks the app */ }
        return this._summarize(invoices, tasks, employees, customers);
    },

    _systemInstruction(summary) {
        return [
            'You are the AI assistant inside MJS Prime Logic, a billing/attendance app for Gas Tech Engineering Service.',
            'Answer ONLY from the DATA SUMMARY below. Never invent figures, names, or dates.',
            'If the summary does not contain the answer, say so plainly and suggest which screen to check.',
            'Reply in the same language the user used: Tamil script, Tanglish (Tamil in English letters), or English.',
            'Use Indian number format (lakh/crore) for amounts. Keep answers short and clear.',
            'You cannot create, edit, or delete bills, payments, customers, or salary records.',
            'The only write possible is a follow-up task, and only after the user confirms on screen.',
            'DATA SUMMARY (read-only, from the app right now):',
            JSON.stringify(summary)
        ].join('\n');
    },

    /** Detect the one confirm-gated write: create a follow-up task. */
    detectTaskWrite(text) {
        const t = String(text || '').trim();
        const m = t.match(/^(?:add|create|set|pod[u]?|vaikk?|create pannu|add pannu)\s+(?:a\s+)?task[:\s-]*(.+)$/i)
            || t.match(/^task\s+(?:add|create|pod[u]?)\s*[:\-]?\s*(.+)$/i);
        if (!m || !m[1] || m[1].trim().length < 3) return null;
        return { type: 'create_task', narration: m[1].trim().slice(0, 200) };
    },

    hasPendingWrite() {
        return !!this._pendingWrite;
    },

    proposeWrite(write) {
        this._pendingWrite = write;
        return {
            success: false,
            needConfirm: true,
            message: `Task create pannalama? "${write.narration}" — Yes / No sollunga. (Create this task? Tap Yes to confirm.)`
        };
    },

    async confirmPendingWrite(yes) {
        const write = this._pendingWrite;
        this._pendingWrite = null;
        if (!write) return { success: false, message: 'No pending task to confirm.' };
        if (!yes) return { success: true, message: 'Cancelled. No changes made.' };
        if (write.type !== 'create_task') {
            return { success: false, message: 'That write is not allowed from AI. No changes made.' };
        }
        if (typeof ErpFunctions === 'undefined' || !ErpFunctions.createTaskDirect) {
            return { success: false, message: 'Task function unavailable. No changes made.' };
        }
        const r = await ErpFunctions.createTaskDirect({ narration: write.narration });
        return { success: true, message: `Task created: "${write.narration}" (${r.taskId}).` };
    },

    async ask(question) {
        const q = String(question || '').trim();
        if (!q) return { success: false, message: 'Kelvi type pannunga. (Type a question.)' };
        if (!this.isConfigured()) {
            return {
                success: false,
                needKey: true,
                message: 'Gemini AI key set pannala. AI panel → heart icon (Voice Health) → "Gemini API key" paste panni Save Keys pannunga. Key unga device-la mattum irukkum. (Add your Gemini API key in Voice Health settings to enable real AI answers.)'
            };
        }
        const summary = await this.buildDataSummary();
        const url = 'https://generativelanguage.googleapis.com/v1beta/models/'
            + encodeURIComponent(this.getModel()) + ':generateContent';
        let resp;
        try {
            resp = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': this.getApiKey()
                },
                body: JSON.stringify({
                    systemInstruction: { parts: [{ text: this._systemInstruction(summary) }] },
                    contents: [{ role: 'user', parts: [{ text: q }] }],
                    generationConfig: { temperature: 0.2, maxOutputTokens: 800 }
                })
            });
        } catch (_) {
            return { success: false, message: 'Gemini reach panna mudiyala — internet check pannunga. (Could not reach Gemini; check internet.)' };
        }
        if (!resp.ok) {
            const hint = resp.status === 400 || resp.status === 403
                ? 'Gemini key sariya irukka nu Voice Health-la check pannunga.'
                : resp.status === 429
                    ? 'Gemini limit mudinjuduchu, konja neram kalichu try pannunga.'
                    : 'Gemini error (' + resp.status + '). Konja neram kalichu try pannunga.';
            return { success: false, message: hint };
        }
        let data = null;
        try { data = await resp.json(); } catch (_) { data = null; }
        const parts = data && data.candidates && data.candidates[0]
            && data.candidates[0].content && data.candidates[0].content.parts;
        const text = Array.isArray(parts)
            ? parts.map((p) => p.text || '').join('').trim()
            : '';
        if (!text) return { success: false, message: 'Gemini answer varala. Marupadiyum kelunga. (No answer from Gemini; please ask again.)' };
        return { success: true, message: text, source: 'gemini' };
    }
};

if (typeof window !== 'undefined') window.GeminiAssistant = GeminiAssistant;
if (typeof module !== 'undefined' && module.exports) module.exports = GeminiAssistant;
