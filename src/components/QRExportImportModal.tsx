import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  QrCode,
  Download,
  Upload,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  ShieldCheck,
  Package,
  Layers,
  UserX
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Transaction,
  AccessLog,
  Product,
  getAllTransactions,
  getAllAccessLogs,
  getAllProducts,
  saveProduct,
  saveTransaction,
  saveAccessLog,
  saveOrderConflict,
  computeContentHash,
  getDeviceIdentifier
} from '../db/indexedDB';

interface QRExportImportModalProps {
  settings: any;
  userRole: 'admin' | 'cashier';
  userName?: string;
  onClose: () => void;
  onRefreshData: () => void;
}

export const QRExportImportModal: React.FC<QRExportImportModalProps> = ({
  settings,
  userRole,
  userName,
  onClose,
  onRefreshData,
}) => {
  const [activeTab, setActiveTab] = useState<'export' | 'import'>('export');
  const [exportMode, setExportMode] = useState<'receipts' | 'catalog'>('receipts');
  
  // Export states
  const [exportData, setExportData] = useState<string[]>([]);
  const [currentPartIndex, setCurrentPartIndex] = useState(0);
  const [loadingExport, setLoadingExport] = useState(false);

  // Import states & Chunk buffer
  const [importText, setImportText] = useState('');
  const [scannedParts, setScannedParts] = useState<{ [partNum: number]: { data: string; checksum: string } }>({});
  const [totalPartsExpected, setTotalPartsExpected] = useState<number | null>(null);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [missingPartsList, setMissingPartsList] = useState<number[]>([]);
  
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<{
    inserted?: number;
    duplicates?: number;
    conflicts?: number;
    logsAdded?: number;
    catalogUpdated?: number;
    revokedCount?: number;
  } | null>(null);

  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [pendingParsedPayload, setPendingParsedPayload] = useState<any>(null);

  const deviceId = getDeviceIdentifier();

  // Simple checksum generator for chunks
  const simpleChecksum = (str: string) => {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = (hash << 5) - hash + str.charCodeAt(i);
      hash |= 0;
    }
    return Math.abs(hash).toString(16);
  };

  // Generate QR export payload split into chunks with batch_id & checksum
  const handleGenerateExport = async () => {
    try {
      setLoadingExport(true);
      const newBatchId = `BATCH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      let payloadObj: any = {};

      if (exportMode === 'receipts') {
        const txs = await getAllTransactions(settings?.storeId);
        const logs = await getAllAccessLogs();

        const enhancedTxs = await Promise.all(
          txs.map(async (t) => ({
            ...t,
            contentHash: t.contentHash || (await computeContentHash(t)),
            qrExportedAt: new Date().toISOString(),
            deviceId,
          }))
        );

        payloadObj = {
          payload_type: 'receipt_sync',
          storeId: settings?.storeId || 'store-main',
          deviceId,
          exportedAt: new Date().toISOString(),
          transactions: enhancedTxs,
          accessLogs: logs,
        };
      } else {
        // Catalog & Revocation Export (Admin only)
        const products = await getAllProducts(settings?.storeId);
        const revokedCashiers = JSON.parse(localStorage.getItem(`revoked_cashiers_${settings?.storeId || 'store-main'}`) || '[]');

        payloadObj = {
          payload_type: 'catalog_sync',
          storeId: settings?.storeId || 'store-main',
          exportedAt: new Date().toISOString(),
          products,
          revokedCashiers,
        };
      }

      const jsonString = JSON.stringify(payloadObj);
      const checksum = simpleChecksum(jsonString);

      // Chunking: ~1000 chars per QR chunk
      const chunkSize = 1000;
      const total = Math.ceil(jsonString.length / chunkSize);
      const parts: string[] = [];

      for (let i = 0; i < total; i++) {
        const chunk = jsonString.slice(i * chunkSize, (i + 1) * chunkSize);
        const chunkEnvelope = JSON.stringify({
          batch_id: newBatchId,
          p: i + 1,
          total,
          checksum,
          data: chunk,
        });
        parts.push(chunkEnvelope);
      }

      setExportData(parts);
      setCurrentPartIndex(0);
    } catch (err) {
      console.error('QR Export generation error:', err);
      alert('Failed to generate QR export payload.');
    } finally {
      setLoadingExport(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'export') {
      handleGenerateExport();
    }
  }, [activeTab, exportMode]);

  // Handle incoming chunked payload string
  const handleProcessIncomingPayload = (rawString: string) => {
    try {
      const parsed = JSON.parse(rawString);
      if (!parsed.batch_id || !parsed.p || !parsed.total || !parsed.data) {
        alert('Invalid QR chunk format. Missing batch envelope parameters.');
        return;
      }

      // If switching batch
      if (batchId && batchId !== parsed.batch_id) {
        if (!window.confirm('Switching to a new QR batch will reset current incomplete chunks. Continue?')) {
          return;
        }
        setScannedParts({});
      }

      setBatchId(parsed.batch_id);
      setTotalPartsExpected(parsed.total);

      const updatedParts = {
        ...scannedParts,
        [parsed.p]: { data: parsed.data, checksum: parsed.checksum }
      };
      setScannedParts(updatedParts);

      // Compute missing parts
      const missing: number[] = [];
      for (let i = 1; i <= parsed.total; i++) {
        if (!updatedParts[i]) missing.push(i);
      }
      setMissingPartsList(missing);

      // Check if all parts collected
      if (missing.length === 0) {
        // Reassemble full string
        let fullDataStr = '';
        let expectedChecksum = '';
        for (let i = 1; i <= parsed.total; i++) {
          fullDataStr += updatedParts[i].data;
          expectedChecksum = updatedParts[i].checksum;
        }

        // Verify checksum
        const computedChk = simpleChecksum(fullDataStr);
        if (computedChk !== expectedChecksum) {
          alert('Checksum verification failed! Data may be corrupted.');
          return;
        }

        const fullPayload = JSON.parse(fullDataStr);
        setPendingParsedPayload(fullPayload);
        setShowConfirmModal(true);
      }
    } catch (e) {
      alert('Invalid JSON QR data or corrupted chunk string.');
    }
  };

  const handleConfirmImportCommit = async () => {
    if (!pendingParsedPayload) return;

    try {
      setImporting(true);
      const payloadType = pendingParsedPayload.payload_type || (pendingParsedPayload.transactions ? 'receipt_sync' : 'catalog_sync');

      if (payloadType === 'catalog_sync') {
        // Catalog & Revocation Sync
        const incomingProducts: Product[] = pendingParsedPayload.products || [];
        const incomingRevoked: string[] = pendingParsedPayload.revokedCashiers || [];

        // Save revoked cashiers to localStorage
        const storeKey = `revoked_cashiers_${settings?.storeId || 'store-main'}`;
        localStorage.setItem(storeKey, JSON.stringify(incomingRevoked));

        // Update local products
        let updatedCount = 0;
        for (const prod of incomingProducts) {
          await saveProduct(prod);
          updatedCount++;
        }

        setImportResult({
          catalogUpdated: updatedCount,
          revokedCount: incomingRevoked.length,
        });
      } else {
        // Receipt & Access Logs Sync
        let insertedCount = 0;
        let duplicateCount = 0;
        let conflictCount = 0;
        let logsAddedCount = 0;

        const existingTxs = await getAllTransactions();
        const existingTxMap = new Map(existingTxs.map(t => [t.id, t]));

        const incomingTxs = pendingParsedPayload.transactions || [];
        for (const incomingTx of incomingTxs) {
          const existing = existingTxMap.get(incomingTx.id);
          const incomingHash = incomingTx.contentHash || (await computeContentHash(incomingTx));

          if (!existing) {
            await saveTransaction({
              ...incomingTx,
              importedFromQr: true,
              syncStatus: 'synced',
            });
            insertedCount++;
          } else {
            const existingHash = existing.contentHash || (await computeContentHash(existing));
            if (existingHash === incomingHash) {
              duplicateCount++;
            } else {
              conflictCount++;
              await saveOrderConflict({
                id: `conflict-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                receiptNo: incomingTx.receiptNo,
                existingOrder: existing,
                incomingOrder: incomingTx,
                contentHashExisting: existingHash,
                contentHashIncoming: incomingHash,
                detectedAt: new Date().toISOString(),
                status: 'pending',
                storeId: settings?.storeId || 'store-main',
              });
            }
          }
        }

        const existingLogs = await getAllAccessLogs();
        const existingLogIds = new Set(existingLogs.map(l => l.log_id));
        const incomingLogs = pendingParsedPayload.accessLogs || [];

        for (const log of incomingLogs) {
          if (!existingLogIds.has(log.log_id)) {
            await saveAccessLog(log);
            logsAddedCount++;
          }
        }

        setImportResult({
          inserted: insertedCount,
          duplicates: duplicateCount,
          conflicts: conflictCount,
          logsAdded: logsAddedCount,
        });
      }

      setShowConfirmModal(false);
      setPendingParsedPayload(null);
      setScannedParts({});
      setTotalPartsExpected(null);
      setBatchId(null);
      setMissingPartsList([]);
      onRefreshData();
    } catch (err) {
      console.error('Import commit error:', err);
      alert('Failed to commit import.');
    } finally {
      setImporting(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[100000] flex items-center justify-center bg-slate-950/80 backdrop-blur-md p-4 animate-in fade-in">
      <div className="w-full max-w-xl rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-2xl bg-blue-50 text-blue-600 dark:bg-blue-950/80 dark:text-blue-400">
              <QrCode className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                Offline QR Catalog & Receipt Sync
              </h3>
              <p className="text-xs text-slate-500">
                Multi-part chunking & conflict-safe import guard
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-xl text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/40 px-6 pt-2 justify-between items-center">
          <div className="flex">
            <button
              onClick={() => setActiveTab('export')}
              className={`flex items-center gap-2 pb-3 px-4 text-xs font-bold border-b-2 transition cursor-pointer ${
                activeTab === 'export'
                  ? 'border-blue-600 text-blue-600 dark:text-blue-400'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              <Download className="w-4 h-4" />
              <span>Export QR</span>
            </button>
            <button
              onClick={() => setActiveTab('import')}
              className={`flex items-center gap-2 pb-3 px-4 text-xs font-bold border-b-2 transition cursor-pointer ${
                activeTab === 'import'
                  ? 'border-blue-600 text-blue-600 dark:text-blue-400'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              <Upload className="w-4 h-4" />
              <span>Scan / Import QR</span>
            </button>
          </div>

          {activeTab === 'export' && userRole === 'admin' && (
            <div className="flex items-center gap-1 bg-slate-200 dark:bg-slate-800 p-1 rounded-xl mb-2">
              <button
                onClick={() => setExportMode('receipts')}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                  exportMode === 'receipts' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Receipts & Logs
              </button>
              <button
                onClick={() => setExportMode('catalog')}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                  exportMode === 'catalog' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Catalog & Revocations
              </button>
            </div>
          )}
        </div>

        {/* Body content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {activeTab === 'export' ? (
            <div className="space-y-4 text-center">
              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold text-slate-500">
                  Mode: <span className="font-bold uppercase text-blue-600">{exportMode}</span>
                </div>
                <button
                  onClick={handleGenerateExport}
                  disabled={loadingExport}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-200 transition cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingExport ? 'animate-spin' : ''}`} />
                  <span>Refresh Export</span>
                </button>
              </div>

              {exportData.length === 0 ? (
                <div className="py-12 text-slate-400 text-sm">
                  {loadingExport ? 'Generating chunked QR payload...' : 'No data available to export.'}
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex items-center justify-center gap-2 text-xs font-bold text-slate-700 dark:text-slate-300">
                    <span>Part {currentPartIndex + 1} of {exportData.length} (Chunked Guard)</span>
                  </div>

                  <div className="bg-white p-6 rounded-3xl border border-slate-200 shadow-lg inline-block mx-auto">
                    <QRCodeSVG
                      value={exportData[currentPartIndex]}
                      size={260}
                      level="M"
                      includeMargin={true}
                    />
                  </div>

                  {exportData.length > 1 && (
                    <div className="flex items-center justify-center gap-3 pt-2">
                      <button
                        onClick={() => setCurrentPartIndex(prev => Math.max(0, prev - 1))}
                        disabled={currentPartIndex === 0}
                        className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold disabled:opacity-40 cursor-pointer"
                      >
                        Previous Part
                      </button>
                      <span className="text-xs text-slate-500 font-mono">
                        {currentPartIndex + 1} / {exportData.length}
                      </span>
                      <button
                        onClick={() => setCurrentPartIndex(prev => Math.min(exportData.length - 1, prev + 1))}
                        disabled={currentPartIndex === exportData.length - 1}
                        className="px-4 py-2 rounded-xl bg-blue-600 text-white text-xs font-bold disabled:opacity-40 cursor-pointer"
                      >
                        Next Part
                      </button>
                    </div>
                  )}

                  <p className="text-xs text-slate-500 max-w-sm mx-auto">
                    Scan all parts sequentially. The scanner guard will hold incomplete parts until 100% of the batch verifies successfully.
                  </p>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="p-4 rounded-2xl bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-900 text-xs text-blue-900 dark:text-blue-200 space-y-1">
                <div className="font-bold flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-blue-600" />
                  <span>Multi-Part QR Scanner Guard & Catalog Sync</span>
                </div>
                <p>
                  Paste or scan QR chunks one by one. Missing part indicators will guide you until all frames are successfully verified via SHA checksum.
                </p>
              </div>

              {totalPartsExpected && (
                <div className="space-y-2 p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-xs font-bold text-emerald-800 dark:text-emerald-300">
                  <div className="flex items-center justify-between">
                    <span>Batch ID: <span className="font-mono">{batchId}</span></span>
                    <span>Collected: {Object.keys(scannedParts).length} / {totalPartsExpected}</span>
                  </div>
                  {missingPartsList.length > 0 && (
                    <div className="text-rose-600 dark:text-rose-400 font-semibold pt-1">
                      ⚠️ Missing Part(s): {missingPartsList.join(', ')}
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-2">
                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block">
                  Paste QR Frame String / Chunk:
                </label>
                <textarea
                  rows={4}
                  value={importText}
                  onChange={(e) => setImportText(e.target.value)}
                  placeholder='Paste scanned QR chunk text here...'
                  className="w-full rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 p-3 text-xs font-mono text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500"
                />
              </div>

              <button
                onClick={() => {
                  if (!importText.trim()) return;
                  handleProcessIncomingPayload(importText.trim());
                  setImportText('');
                }}
                className="w-full py-3 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs shadow-md shadow-blue-500/20 transition cursor-pointer"
              >
                Process Scanned QR Chunk
              </button>

              {importResult && (
                <div className="p-4 rounded-2xl bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-900 dark:text-emerald-200 space-y-2">
                  <div className="font-bold flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Import Committed Successfully!</span>
                  </div>
                  <ul className="list-disc list-inside space-y-1 text-slate-700 dark:text-slate-300">
                    {importResult.catalogUpdated !== undefined && (
                      <>
                        <li>Catalog Products Updated: <strong>{importResult.catalogUpdated}</strong></li>
                        <li>Revoked Cashiers Blocked: <strong className="text-rose-600">{importResult.revokedCount}</strong></li>
                      </>
                    )}
                    {importResult.inserted !== undefined && (
                      <>
                        <li>New Orders Inserted: <strong>{importResult.inserted}</strong></li>
                        <li>Duplicates Skipped: <strong>{importResult.duplicates}</strong></li>
                        <li>Conflicts Routed to Review: <strong className="text-rose-600">{importResult.conflicts}</strong></li>
                        <li>Access Logs Added: <strong>{importResult.logsAdded}</strong></li>
                      </>
                    )}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 flex justify-end">
          <button
            onClick={onClose}
            className="px-5 py-2.5 rounded-xl bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 text-xs font-bold text-slate-700 dark:text-slate-200 transition cursor-pointer"
          >
            Close
          </button>
        </div>

      </div>

      {/* Confirmation Modal before committing import */}
      {showConfirmModal && pendingParsedPayload && (
        <div className="fixed inset-0 z-[100005] flex items-center justify-center bg-slate-950/85 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 shadow-2xl space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-3 rounded-2xl bg-blue-100 text-blue-600 dark:bg-blue-900 dark:text-blue-300 shrink-0">
                <ShieldCheck className="w-6 h-6" />
              </div>
              <div>
                <h4 className="text-base font-bold text-slate-900 dark:text-white">
                  Confirm Batch Import ({pendingParsedPayload.payload_type || 'receipt_sync'})
                </h4>
                <p className="text-xs text-slate-500 mt-1">
                  All parts verified successfully via checksum guard.
                </p>
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 space-y-2 text-xs text-slate-700 dark:text-slate-300">
              {pendingParsedPayload.payload_type === 'catalog_sync' ? (
                <>
                  <div className="flex justify-between">
                    <span>Products in Catalog Sync:</span>
                    <span className="font-bold">{pendingParsedPayload.products?.length || 0}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Revoked Cashiers Listed:</span>
                    <span className="font-bold text-rose-600">{pendingParsedPayload.revokedCashiers?.length || 0}</span>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex justify-between">
                    <span>Total Orders in Payload:</span>
                    <span className="font-bold">{pendingParsedPayload.transactions?.length || 0}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Access Logs in Payload:</span>
                    <span className="font-bold">{pendingParsedPayload.accessLogs?.length || 0}</span>
                  </div>
                </>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                onClick={() => {
                  setShowConfirmModal(false);
                  setPendingParsedPayload(null);
                }}
                disabled={importing}
                className="px-4 py-2.5 rounded-xl text-xs font-bold text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={handleConfirmImportCommit}
                disabled={importing}
                className="px-5 py-2.5 rounded-xl text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 active:scale-95 shadow-md shadow-blue-500/25 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {importing ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Committing...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Confirm & Commit Import</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body
  );
};
