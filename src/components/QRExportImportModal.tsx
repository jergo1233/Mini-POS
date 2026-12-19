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
  Copy,
  Check,
  ShieldCheck,
  Smartphone
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Transaction,
  AccessLog,
  getAllTransactions,
  getAllAccessLogs,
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
  
  // Export states
  const [exportData, setExportData] = useState<string[]>([]);
  const [currentPartIndex, setCurrentPartIndex] = useState(0);
  const [loadingExport, setLoadingExport] = useState(false);

  // Import states
  const [importText, setImportText] = useState('');
  const [scannedParts, setScannedParts] = useState<{ [partNum: number]: string }>({});
  const [totalPartsExpected, setTotalPartsExpected] = useState<number | null>(null);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<{
    inserted: number;
    duplicates: number;
    conflicts: number;
    logsAdded: number;
  } | null>(null);
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [pendingParsedData, setPendingParsedData] = useState<any>(null);

  const deviceId = getDeviceIdentifier();

  // Generate QR export payload split into chunks
  const handleGenerateExport = async () => {
    try {
      setLoadingExport(true);
      const txs = await getAllTransactions(settings?.storeId);
      const logs = await getAllAccessLogs();

      // Enhance transactions with computed content hashes
      const enhancedTxs = await Promise.all(
        txs.map(async (t) => ({
          ...t,
          contentHash: t.contentHash || (await computeContentHash(t)),
          qrExportedAt: new Date().toISOString(),
          deviceId,
        }))
      );

      const payloadObj = {
        storeId: settings?.storeId || 'store-main',
        deviceId,
        exportedAt: new Date().toISOString(),
        transactions: enhancedTxs,
        accessLogs: logs,
      };

      const jsonString = JSON.stringify(payloadObj);
      
      // Chunking: ~1200 chars per QR chunk to ensure reliable camera scanning
      const chunkSize = 1200;
      const total = Math.ceil(jsonString.length / chunkSize);
      const parts: string[] = [];

      for (let i = 0; i < total; i++) {
        const chunk = jsonString.slice(i * chunkSize, (i + 1) * chunkSize);
        const chunkEnvelope = JSON.stringify({
          v: 1,
          p: i + 1,
          total,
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
  }, [activeTab]);

  // Handle incoming QR payload string (from scanner or text paste)
  const handleProcessIncomingPayload = (rawString: string) => {
    try {
      const parsed = JSON.parse(rawString);
      // Check if it's chunked envelope
      if (parsed.p && parsed.total && typeof parsed.data === 'string') {
        const updatedParts = { ...scannedParts, [parsed.p]: parsed.data };
        setScannedParts(updatedParts);
        setTotalPartsExpected(parsed.total);

        // Check if all parts collected
        if (Object.keys(updatedParts).length === parsed.total) {
          let fullDataStr = '';
          for (let i = 1; i <= parsed.total; i++) {
            fullDataStr += updatedParts[i] || '';
          }
          const fullPayload = JSON.parse(fullDataStr);
          setPendingParsedData(fullPayload);
          setShowConfirmModal(true);
        }
      } else if (parsed.transactions) {
        // Direct non-chunked payload
        setPendingParsedData(parsed);
        setShowConfirmModal(true);
      } else {
        alert('Unrecognized QR payload format.');
      }
    } catch (e) {
      alert('Invalid QR code format or corrupted JSON data.');
    }
  };

  const handleConfirmImportCommit = async () => {
    if (!pendingParsedData) return;

    try {
      setImporting(true);
      let insertedCount = 0;
      let duplicateCount = 0;
      let conflictCount = 0;
      let logsAddedCount = 0;

      const existingTxs = await getAllTransactions();
      const existingTxMap = new Map(existingTxs.map(t => [t.id, t]));

      const incomingTxs = pendingParsedData.transactions || [];
      for (const incomingTx of incomingTxs) {
        const existing = existingTxMap.get(incomingTx.id);
        const incomingHash = incomingTx.contentHash || (await computeContentHash(incomingTx));

        if (!existing) {
          // Insert as new order
          await saveTransaction({
            ...incomingTx,
            importedFromQr: true,
            syncStatus: 'synced',
          });
          insertedCount++;
        } else {
          // Exists, check content hash
          const existingHash = existing.contentHash || (await computeContentHash(existing));
          if (existingHash === incomingHash) {
            duplicateCount++;
          } else {
            // Content hash differs -> Conflict!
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

      // Process access logs with deduplication by log_id
      const existingLogs = await getAllAccessLogs();
      const existingLogIds = new Set(existingLogs.map(l => l.log_id));
      const incomingLogs = pendingParsedData.accessLogs || [];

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
      setShowConfirmModal(false);
      setPendingParsedData(null);
      setScannedParts({});
      setTotalPartsExpected(null);
      onRefreshData();
    } catch (err) {
      console.error('Import commit error:', err);
      alert('Failed to commit QR import.');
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
                Multi-Device QR Receipt Transfer
              </h3>
              <p className="text-xs text-slate-500">
                Offline order synchronization & conflict-safe import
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
        <div className="flex border-b border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/40 px-6 pt-2">
          <button
            onClick={() => setActiveTab('export')}
            className={`flex items-center gap-2 pb-3 px-4 text-xs font-bold border-b-2 transition cursor-pointer ${
              activeTab === 'export'
                ? 'border-blue-600 text-blue-600 dark:text-blue-400'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <Download className="w-4 h-4" />
            <span>Export QR Codes</span>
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

        {/* Body content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {activeTab === 'export' ? (
            <div className="space-y-4 text-center">
              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold text-slate-500">
                  Device ID: <span className="font-mono text-slate-900 dark:text-white">{deviceId}</span>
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
                  {loadingExport ? 'Generating QR payload...' : 'No orders available to export.'}
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex items-center justify-center gap-2 text-xs font-bold text-slate-700 dark:text-slate-300">
                    <span>Part {currentPartIndex + 1} of {exportData.length}</span>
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
                    Have the admin scan all QR parts sequentially using the Admin Import tool to synchronize offline transactions securely.
                  </p>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="p-4 rounded-2xl bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-900 text-xs text-blue-900 dark:text-blue-200 space-y-1">
                <div className="font-bold flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-blue-600" />
                  <span>Conflict-Safe Import Protection</span>
                </div>
                <p>
                  Duplicate receipt IDs with identical content are automatically skipped. If a receipt ID exists with modified content, it is routed to <strong>Order Conflicts</strong> for admin review.
                </p>
              </div>

              {totalPartsExpected && (
                <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-xs font-bold text-emerald-800 dark:text-emerald-300 flex items-center justify-between">
                  <span>Scanned Parts Collected:</span>
                  <span className="font-mono bg-emerald-200 dark:bg-emerald-800 px-2 py-0.5 rounded">
                    {Object.keys(scannedParts).length} / {totalPartsExpected}
                  </span>
                </div>
              )}

              <div className="space-y-2">
                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block">
                  Paste QR Code JSON Payload / Part String:
                </label>
                <textarea
                  rows={5}
                  value={importText}
                  onChange={(e) => setImportText(e.target.value)}
                  placeholder='Paste scanned QR part text here...'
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
                Process Scanned QR Payload
              </button>

              {importResult && (
                <div className="p-4 rounded-2xl bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-900 dark:text-emerald-200 space-y-2">
                  <div className="font-bold flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Import Completed Successfully!</span>
                  </div>
                  <ul className="list-disc list-inside space-y-1 text-slate-700 dark:text-slate-300">
                    <li>New Orders Inserted: <strong>{importResult.inserted}</strong></li>
                    <li>Duplicates Skipped: <strong>{importResult.duplicates}</strong></li>
                    <li>Conflicts Detected (Review Required): <strong className="text-rose-600">{importResult.conflicts}</strong></li>
                    <li>Access Audit Logs Added: <strong>{importResult.logsAdded}</strong></li>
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
      {showConfirmModal && pendingParsedData && (
        <div className="fixed inset-0 z-[100005] flex items-center justify-center bg-slate-950/85 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 shadow-2xl space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-3 rounded-2xl bg-blue-100 text-blue-600 dark:bg-blue-900 dark:text-blue-300 shrink-0">
                <ShieldCheck className="w-6 h-6" />
              </div>
              <div>
                <h4 className="text-base font-bold text-slate-900 dark:text-white">
                  Confirm QR Import Commit
                </h4>
                <p className="text-xs text-slate-500 mt-1">
                  Source Device ID: <span className="font-mono font-bold">{pendingParsedData.deviceId || 'Unknown'}</span>
                </p>
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 space-y-2 text-xs text-slate-700 dark:text-slate-300">
              <div className="flex justify-between">
                <span>Total Orders in Payload:</span>
                <span className="font-bold">{pendingParsedData.transactions?.length || 0}</span>
              </div>
              <div className="flex justify-between">
                <span>Access Logs in Payload:</span>
                <span className="font-bold">{pendingParsedData.accessLogs?.length || 0}</span>
              </div>
              <div className="flex justify-between">
                <span>Export Timestamp:</span>
                <span className="font-mono">{pendingParsedData.exportedAt ? new Date(pendingParsedData.exportedAt).toLocaleString() : 'N/A'}</span>
              </div>
            </div>

            <p className="text-xs text-slate-500 italic">
              Existing local orders will be preserved. Identical receipts are ignored, and modified receipts are securely isolated as conflicts.
            </p>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                onClick={() => {
                  setShowConfirmModal(false);
                  setPendingParsedData(null);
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
                    <span>Committing Import...</span>
                  </>
                ) : (
                  <>
                    <Check className="w-3.5 h-3.5" />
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
