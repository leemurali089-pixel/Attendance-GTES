/**
 * Invoice Management Module
 * Handles GST and Non-GST Invoices
 */

const InvoiceManager = {
    _isCreditNoteDoc(inv) {
        if (!inv) return false;
        const t = String(inv.type || '').toLowerCase();
        if (t.includes('credit') && t.includes('note')) return true;
        if (t.includes('sales') && t.includes('return')) return true;
        if (inv.isCreditNote === true) return true;
        const bk = String(inv.bookkeeperVchType || inv.v_type || '').toLowerCase();
        if (bk.includes('credit note') || bk.includes('sales return')) return true;
        const no = String(inv.invoiceNo || inv.id || '').toUpperCase();
        // Book Keeper / Tally style numbers: GTES/26-27/CR01, INV/CN12, etc.
        if (/\/(CR|CN)\d+(\b|\/|$)/.test(no)) return true;
        if (/^(CR|CN)[-/]?\d+/.test(no)) return true;
        return false;
    },
    async init() {
        await DataManager.init();
        console.log('InvoiceManager initialized');
    },

    /**
     * Generate next invoice number based on type
     * With Bill: INV-WB-0001
     * Without Bill: INV-NB-0001
     */
    generateInvoiceNumber(type) {
        const isGST = type === 'with-bill' || type === 'gst-invoice' || type === 'sales-gst';
        const prefix = isGST ? 'INV-WB' : 'INV-NB';
        const invoices = DataManager.getData('invoices') || [];
        
        let maxNum = 0;
        invoices.forEach(inv => {
            const invIsGST = inv.type === 'with-bill' || inv.type === 'gst-invoice' || inv.type === 'sales-gst';
            if (invIsGST === isGST) {
                // Check both internal ID and display invoiceNo for the maximum number
                [inv.id, inv.invoiceNo].forEach(val => {
                    if (val && val.startsWith(prefix)) {
                        const parts = val.split('-');
                        const lastNumStr = parts[parts.length - 1];
                        if (lastNumStr && !isNaN(parseInt(lastNumStr))) {
                            maxNum = Math.max(maxNum, parseInt(lastNumStr));
                        }
                    }
                });
            }
        });

        const nextNum = maxNum + 1;
        return `${prefix}-${nextNum.toString().padStart(4, '0')}`;
    },

    /**
     * Next purchase bill number (GST vs non-GST prefixes), from expenses only.
     */
    generatePurchaseBillNumber(isGst) {
        const prefix = isGst ? 'PUR-WB' : 'PUR-NB';
        const expenses = DataManager.getData(DataManager.KEYS.EXPENSES) || DataManager.getData('gtes_expenses') || [];
        let maxNum = 0;
        const esc = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`^${esc}-(\\d+)$`, 'i');
        expenses.forEach((exp) => {
            const b = String(exp.billNo || exp.invoiceNo || '');
            const m = b.match(re);
            if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
        });
        const next = maxNum + 1;
        return `${prefix}-${next.toString().padStart(4, '0')}`;
    },

    _fyShortLabel(fyKey) {
        const m = String(fyKey || '').match(/^(\d{4})-(\d{2})$/);
        if (!m) return '26-27';
        return `${m[1].slice(-2)}-${m[2]}`;
    },

    generateCreditNoteNumber() {
        const invoices = DataManager.getData('invoices') || [];
        const fy = (typeof DataManager !== 'undefined' && DataManager.getFinancialYear)
            ? DataManager.getFinancialYear(new Date())
            : '2026-27';
        const fyTag = this._fyShortLabel(fy);
        let maxNum = 0;
        invoices.forEach((inv) => {
            const no = String(inv.invoiceNo || inv.id || '');
            const m = no.match(new RegExp(`GTES/${fyTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/CR(\\d+)`, 'i'));
            if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
            const m2 = no.match(/\/CR(\d+)(\b|\/|$)/i);
            if (m2) maxNum = Math.max(maxNum, parseInt(m2[1], 10));
        });
        return `GTES/${fyTag}/CR${String(maxNum + 1).padStart(2, '0')}`;
    },

    generateDebitNoteNumber() {
        const expenses = DataManager.getData(DataManager.KEYS.EXPENSES) || DataManager.getData('gtes_expenses') || [];
        let maxNum = 0;
        expenses.forEach((exp) => {
            const t = String(exp.type || '').toLowerCase();
            const isDn = exp?.isDebitNote === true || (t.includes('debit') && t.includes('note'));
            if (!isDn) return;
            const b = String(exp.billNo || exp.id || '');
            const m = b.match(/^PRR(\d+)$/i);
            if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
        });
        return `PRR${maxNum + 1}`;
    },

    /**
     * Create new invoice
     */
    async createInvoice(invoiceData) {
        const invoices = DataManager.getData('invoices') || [];

        const rawName = (invoiceData.customerName || '').trim();
        if (!rawName) {
            throw new Error('Customer or vendor name is required. Link the invoice to a saved account.');
        }
        const customers = DataManager.getData('customers') || [];
        const cid = (invoiceData.customerId || '').toString().trim();
        let party = cid ? customers.find(c => c.id === cid) : null;
        if (!party) {
            party = customers.find(c => (c.name || '').trim().toLowerCase() === rawName.toLowerCase());
        }
        if (!party) {
            throw new Error('Invoice must be linked to a saved customer or vendor in your accounts list.');
        }
        invoiceData.customerId = party.id;
        invoiceData.customerName = party.name;
        if (!invoiceData.customerAddress && party.address) {
            invoiceData.customerAddress = party.address;
        }

        // Validate challan if provided
        if (invoiceData.challanId) {
            const deliveryManager = (typeof DeliveryManager !== 'undefined') ? DeliveryManager : null;
            if (deliveryManager && !deliveryManager.getChallan(invoiceData.challanId)) {
                throw new Error('Invalid Challan ID');
            }
        }

        let finalId = invoiceData.id || invoiceData.invoiceNo || this.generateInvoiceNumber(invoiceData.type);
        
        // Ensure perfect uniqueness of ID
        let collisionCount = 1;
        while (invoices.some(i => i.id === finalId)) {
            console.warn(`Invoice ID ${finalId} already exists in database. Generating a new ID...`);
            // Attempt to fetch a new number
            let proposedId = this.generateInvoiceNumber(invoiceData.type);
            
            // If the generator also suggested an existing one (which shouldn't happen, but safely guard against it)
            if (finalId === proposedId || invoices.some(i => i.id === proposedId)) {
                proposedId = `${proposedId}-${collisionCount++}`;
            }
            
            finalId = proposedId;
        }

        console.log('InvoiceManager.createInvoice - Final ID:', finalId, 'Source ID:', invoiceData.id, 'Source No:', invoiceData.invoiceNo);
        
        let normalizedType = invoiceData.type;
        if (normalizedType === 'sales-gst' || normalizedType === 'gst-invoice') normalizedType = 'with-bill';
        if (normalizedType === 'sales-non-gst' || normalizedType === 'non-gst-invoice') normalizedType = 'without-bill';

        const invoice = {
            id: finalId,
            invoiceNo: invoiceData.invoiceNo && invoiceData.invoiceNo !== invoiceData.id ? invoiceData.invoiceNo : finalId, // Preserve custom display numbers if explicitly set, else sync
            type: normalizedType,
            billType: normalizedType === 'with-bill' ? 'gst' : 'plain',
            challanId: invoiceData.challanId || null,
            sourceChallanId: invoiceData.sourceChallanId || null,
            sourceChallanIds: Array.isArray(invoiceData.sourceChallanIds) ? invoiceData.sourceChallanIds : null,
            sourceDcInvoiceId: invoiceData.sourceDcInvoiceId || null,
            sourceDcInvoiceIds: Array.isArray(invoiceData.sourceDcInvoiceIds) ? invoiceData.sourceDcInvoiceIds : null,
            skipAutoChallan: invoiceData.skipAutoChallan === true,
            jobCardId: invoiceData.jobCardId || null,
            serviceChallanId: invoiceData.serviceChallanId || null,
            serviceChallanNo: invoiceData.serviceChallanNo || null,
            date: invoiceData.date || new Date().toISOString().split('T')[0],
            customerId: invoiceData.customerId,
            customerName: invoiceData.customerName,
            customerAddress: invoiceData.customerAddress || null,
            poNumber: invoiceData.poNumber || null,
            narration: invoiceData.narration || null,
            dispatchDetails: invoiceData.dispatchDetails || null,
            items: invoiceData.items || [],
            ledgerAccount: invoiceData.ledgerAccount || null,
            dueDate: invoiceData.dueDate || null,
            placeOfSupply: invoiceData.placeOfSupply || null,
            taxScheme: invoiceData.taxScheme || null,
            taxSupplyType: invoiceData.taxSupplyType || null,

            // Financials
            subtotal: invoiceData.subtotal || 0,
            gst: invoiceData.gst || { cgst: 0, sgst: 0, igst: 0 },
            roundOff: invoiceData.roundOff || 0,
            total: invoiceData.total || 0,

            status: 'pending', // pending|paid|cancelled
            paymentDate: null,
            paymentMode: null,

            source: invoiceData.source || (invoiceData.bookkeeperId ? 'bookkeeper' : 'local'),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };

        invoices.push(invoice);
        await DataManager.saveData('invoices', invoices); // fresh cloud union-merge: other users' bills must not be lost

        // Update Challan status if linked
        if (invoice.challanId && typeof DeliveryManager !== 'undefined') {
            await DeliveryManager.updateChallan(invoice.challanId, {
                invoiceId: invoice.id,
                status: 'invoiced'
            });
        }

        return invoice;
    },

    /**
     * Update invoice
     */
    async updateInvoice(invoiceId, updates) {
        const invoices = DataManager.getData('invoices') || [];
        const index = invoices.findIndex(inv => inv.id === invoiceId);

        if (index === -1) {
            throw new Error('Invoice not found');
        }

        console.log('InvoiceManager.updateInvoice - ID:', invoiceId, 'Updates:', updates);
        invoices[index] = {
            ...invoices[index],
            ...updates,
            updatedAt: new Date().toISOString()
        };

        await DataManager.saveData('invoices', invoices); // fresh cloud union-merge: other users' bills must not be lost
        return invoices[index];
    },

    /**
     * Get invoice by ID
     */
    getInvoice(invoiceId) {
        const invoices = DataManager.getData('invoices') || [];
        const found = invoices.find(inv => inv.id === invoiceId);
        if (found) return found;
        if (invoiceId == null || invoiceId === '') return undefined;
        const s = String(invoiceId);
        return invoices.find(inv =>
            String(inv.id) === s
            || inv.invoiceNo === invoiceId
            || String(inv.invoiceNo || '') === s
        );
    },

    /**
     * Get all invoices
     */
    getAllInvoices() {
        const raw = DataManager.getData('invoices');
        let list = [];
        if (raw == null) return [];
        if (Array.isArray(raw)) list = raw;
        else if (typeof DataManager.coerceJsonArray === 'function') {
            const arr = DataManager.coerceJsonArray(raw);
            list = Array.isArray(arr) ? arr : [];
        }
        if (typeof DataManager._dedupeFinancialRecords === 'function') {
            return DataManager._dedupeFinancialRecords(list, 'invoices');
        }
        return list;
    },

    /**
     * Get invoices by type
     */
    getInvoicesByType(type) {
        const invoices = this.getAllInvoices();
        // Normalize search type
        let searchType = type;
        if (searchType === 'sales-gst' || searchType === 'gst-invoice') searchType = 'with-bill';
        if (searchType === 'sales-non-gst' || searchType === 'non-gst-invoice') searchType = 'without-bill';
        
        return invoices.filter(inv => inv.type === searchType && !this.isDcStyleSalesInvoice(inv));
    },
    
    /**
     * Helper to check if a type is GST
     */
    isGSTType(type) {
        if (!type) return true; // Default to GST for safety if unknown
        const t = (type || '').toString().toLowerCase();
        if (t.includes('non-gst') || t === 'without-bill' || t === 'non-gst-invoice' || t === 'purchase-non-gst'
            || t === 'credit-note' || t === 'credit-note-plain' || t === 'debit-note' || t === 'debit-note-plain') {
            return false;
        }
        return t === 'sales-gst' || t === 'gst-invoice' || t === 'with-bill' || t === 'purchase-gst'
            || t === 'credit-note-gst' || t === 'debit-note-gst';
    },

    /** Sum of CGST/SGST/IGST on header, nested gst, and line items. */
    _effectiveInvoiceGstTotal(inv) {
        if (!inv) return 0;
        const hdr = (parseFloat(inv.cgst) || 0) + (parseFloat(inv.sgst) || 0) + (parseFloat(inv.igst) || 0);
        const g = inv.gst && typeof inv.gst === 'object' ? inv.gst : {};
        const hdr2 = hdr + (parseFloat(g.cgst) || 0) + (parseFloat(g.sgst) || 0) + (parseFloat(g.igst) || 0);
        let lineGst = 0;
        if (Array.isArray(inv.items)) {
            inv.items.forEach((it) => {
                lineGst += (parseFloat(it.cgst) || 0) + (parseFloat(it.sgst) || 0) + (parseFloat(it.igst) || 0);
            });
        }
        return hdr2 + lineGst;
    },

    /** Book Keeper SQL import rows — do not guess "plain" from INV-NB / zero tax (GST lines may live only in BK columns). */
    _isBookkeeperImportedSalesInvoice(inv) {
        if (!inv) return false;
        if (String(inv.source || '').toLowerCase() === 'bookkeeper') return true;
        const bid = String(inv.bookkeeperId || '').trim();
        return bid.length > 0 && /^BK-/i.test(bid);
    },

    /** Plain (non-GST) sales list row. Excludes DC-only and credit notes. */
    isPlainSalesListRow(inv) {
        if (!inv || this.isDcStyleSalesInvoice(inv) || this._isCreditNoteDoc(inv)) return false;
        if (inv.billType === 'plain') return true;
        const isBk = this._isBookkeeperImportedSalesInvoice(inv);
        if (!isBk) {
            const no = String(inv.invoiceNo || inv.id || '');
            if (/INV-NB-/i.test(no)) return true;
            if (inv.hasGst === false) return true;
            if (this._effectiveInvoiceGstTotal(inv) < 0.01) return true;
        }
        const t = inv.type;
        if (t != null && String(t).trim() !== '') {
            return !this.isGSTType(t);
        }
        return false;
    },

    /** GST sales list row (legacy untyped → GST). Excludes DC-only rows and credit notes. */
    isGstSalesListRow(inv) {
        if (!inv || this.isDcStyleSalesInvoice(inv) || this._isCreditNoteDoc(inv)) return false;
        if (this.isPlainSalesListRow(inv)) return false;
        const t = inv.type;
        if (t == null || String(t).trim() === '') return true;
        return this.isGSTType(t);
    },

    /**
     * Delete invoice. Always removes linked delivery/service challans so History / View DC stay in sync.
     * (Second arg kept for older call sites; ignored — challans are always deleted with the invoice.)
     */
    async deleteInvoice(invoiceId, _deleteChallanTooLegacy = true) {
        const invoices = DataManager.getData('invoices') || [];
        const invoice = invoices.find(inv => inv.id === invoiceId);

        if (invoice) {
            if (typeof DeliveryManager !== 'undefined') {
                const allChallans = DeliveryManager.getAllChallans();
                const linkedChallans = allChallans.filter(c => c.invoiceId === invoiceId || (c.id === invoice.challanId));

                for (const challan of linkedChallans) {
                    await DeliveryManager.deleteChallan(challan.id);
                }
            }

            // Move to Recycle Bin
            const bin = DataManager.getData(DataManager.KEYS.RECYCLE_BIN) || [];
            bin.push({
                ...invoice,
                _deletedAt: new Date().toISOString(),
                _recordType: 'invoice'
            });
            await DataManager.saveData(DataManager.KEYS.RECYCLE_BIN, bin);
        }

        const filtered = invoices.filter(inv => inv.id !== invoiceId);
        // skipPreSaveMerge: union-merge with cloud would re-add rows still present remotely (delete must win).
        await DataManager.saveData('invoices', filtered, { skipPreSaveMerge: true, allowShrink: true }); // explicit user delete (recycle bin)
        this._balanceCache = null;
        this._lastInvoicesRef = null;
    },

    /**
     * Restore invoice from recycle bin
     */
    async restoreInvoice(invoiceId) {
        const bin = DataManager.getData(DataManager.KEYS.RECYCLE_BIN) || [];
        const index = bin.findIndex(item => item.id === invoiceId && item._recordType === 'invoice');
        
        if (index === -1) throw new Error('Invoice not found in Recycle Bin');

        const invoice = { ...bin[index] };
        delete invoice._deletedAt;
        delete invoice._recordType;

        const invoices = DataManager.getData('invoices') || [];
        invoices.push(invoice);
        
        const newBin = bin.filter((_, i) => i !== index);

        await DataManager.saveData('invoices', invoices);
        await DataManager.saveData(DataManager.KEYS.RECYCLE_BIN, newBin);
        
        return invoice;
    },

    _balanceCache: null,
    _lastInvoiceCount: 0,
    _lastVoucherCount: 0,
    /** Same length as before but new merged array from DataManager — must recompute balances. */
    _lastInvoicesRef: null,

    /**
     * Delivery-challan billing documents (DC01, GTES/26-27/DC01, …): show under View DC, not GST invoice table,
     * but still included in getInvoicesWithBalance() so receipts / pending totals stay correct.
     */
    isDcStyleSalesInvoice(inv) {
        if (!inv) return false;
        const no = (inv.invoiceNo || inv.id || '').toString().trim();
        if (/^DC\d+$/i.test(no)) return true;
        return /\bDC\d+\b/i.test(no);
    },

    /** Tax invoice created from DC/challan — stock already deducted; do not auto-create another challan. */
    shouldSkipAutoChallanSync(inv) {
        if (!inv) return true;
        if (inv.skipAutoChallan) return true;
        if (inv.challanId) return true;
        if (inv.sourceChallanId) return true;
        if (Array.isArray(inv.sourceChallanIds) && inv.sourceChallanIds.length) return true;
        if (inv.sourceDcInvoiceId) return true;
        if (Array.isArray(inv.sourceDcInvoiceIds) && inv.sourceDcInvoiceIds.length) return true;
        return false;
    },

    /**
     * NEW: Get invoices with current balance (Calculated via VoucherManager)
     */
    getInvoicesWithBalance() {
        const invoices = this.getAllInvoices();
        const voucherCount = typeof VoucherManager !== 'undefined' ? (DataManager.getData('vouchers') || []).length : 0;

        // Cache hit check (Force clear if logic updated)
        const logicVersion = 22; // Reconcile app paidSoFar vs BK paid when no voucher rows
        if (this._balanceCache && 
            this._lastInvoiceCount === invoices.length && 
            this._lastVoucherCount === voucherCount &&
            this._lastInvoicesRef === invoices &&
            this._lastLogicVersion === logicVersion) {
            return this._balanceCache;
        }

        this._lastLogicVersion = logicVersion;

        if (typeof VoucherManager === 'undefined') {
            return invoices.map(inv => ({ ...inv, balance: parseFloat(inv.total ?? inv.amount ?? 0) || 0 }));
        }

        const allocationsMap = VoucherManager.getVoucherAllocationsMap(null, 'receipt');

        const result = invoices.map(inv => {
            const invTotal = parseFloat(inv.total ?? inv.amount ?? 0) || 0;
            const isCreditNote = this._isCreditNoteDoc(inv);
            let balance = VoucherManager.getDocumentBalance(
                inv.id,
                invTotal,
                allocationsMap,
                inv.invoiceNo,
                inv,
                { allowLooseFallback: false }
            );
            const importedStatus = String(inv.status || '').toLowerCase();
            const srcBk = String(inv.source || '').toLowerCase() === 'bookkeeper'
                || !!(inv.bookkeeperId && String(inv.bookkeeperId).trim());
            // Honor Book Keeper paid/partial only when no voucher allocations and no app-written paidSoFar.
            const appPaidSoFar = parseFloat(inv.paidSoFar);
            const hasAppSettlement = !Number.isNaN(appPaidSoFar) && appPaidSoFar > 0.05;
            if (!isCreditNote && !hasAppSettlement && balance >= (invTotal - 0.05) && srcBk) {
                if (importedStatus === 'paid') {
                    balance = 0;
                } else if (importedStatus === 'partial') {
                    balance = Math.max(0.01, invTotal * 0.5);
                }
            }
            return {
                ...inv,
                balance: balance,
                isPaid: isCreditNote ? true : balance <= 0.05,
                isPartial: isCreditNote ? false : (balance > 0.05 && balance < (invTotal - 0.05))
            };
        });

        this._balanceCache = result;
        this._lastInvoiceCount = invoices.length;
        this._lastVoucherCount = voucherCount;
        this._lastInvoicesRef = invoices;
        return result;
    }
};

window.InvoiceManager = InvoiceManager;
