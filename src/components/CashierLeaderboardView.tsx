import React, { useState, useEffect } from 'react';
import {
  Trophy,
  Award,
  Zap,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  Users,
  Star,
  RefreshCw,
  Eye,
  X
} from 'lucide-react';
import {
  Transaction,
  AccessLog,
  OrderConflict,
  getAllTransactions,
  getAllAccessLogs,
  getAllOrderConflicts,
  saveOrderConflict,
  saveTransaction,
  saveAccessLog,
  getDeviceIdentifier
} from '../db/indexedDB';

interface CashierLeaderboardViewProps {
  settings: any;
  onRefreshData: () => void;
}

export const CashierLeaderboardView: React.FC<CashierLeaderboardViewProps> = ({
  settings,
  onRefreshData,
}) => {
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [accessLogs, setAccessLogs] = useState<AccessLog[]>([]);
  const [conflicts, setConflicts] = useState<OrderConflict[]>([]);
  const [loading, setLoading] = useState(true);

  // Conflict Inspection Modal state
  const [inspectingConflict, setInspectingConflict] = useState<OrderConflict | null>(null);

  const loadData = async () => {
    try {
      setLoading(true);
      const [txs, logs, confs] = await Promise.all([
        getAllTransactions(),
        getAllAccessLogs(),
        getAllOrderConflicts(),
      ]);
      setTransactions(txs);
      setAccessLogs(logs);
      setConflicts(confs);
    } catch (e) {
      console.error('Leaderboard data load error:', e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  // Compute cashier statistics (excluding refunded/voided orders)
  const activeTxs = transactions.filter(t => t.status !== 'refunded');
  
  const cashierMap = new Map<string, {
    name: string;
    totalRevenue: number;
    orderCount: number;
    itemsSold: number;
    voidAttempts: number;
    priceOverrides: number;
    logins: number;
  }>();

  activeTxs.forEach(tx => {
    const cashierName = tx.cashier || settings?.ownerName || 'Cashier';
    const existing = cashierMap.get(cashierName) || {
      name: cashierName,
      totalRevenue: 0,
      orderCount: 0,
      itemsSold: 0,
      voidAttempts: 0,
      priceOverrides: 0,
      logins: 0,
    };

    existing.totalRevenue += tx.total;
    existing.orderCount += 1;
    existing.itemsSold += (tx.items || []).reduce((sum, i) => sum + i.quantity, 0);
    cashierMap.set(cashierName, existing);
  });

  // Factor in access logs for void attempts and overrides
  accessLogs.forEach(log => {
    const cName = log.cashier_id || 'Cashier';
    const existing = cashierMap.get(cName) || {
      name: cName,
      totalRevenue: 0,
      orderCount: 0,
      itemsSold: 0,
      voidAttempts: 0,
      priceOverrides: 0,
      logins: 0,
    };

    if (log.action === 'VOID_ATTEMPT') existing.voidAttempts += 1;
    if (log.action === 'PRICE_OVERRIDE') existing.priceOverrides += 1;
    if (log.action === 'LOGIN') existing.logins += 1;
    cashierMap.set(cName, existing);
  });

  const leaderboardList = Array.from(cashierMap.values()).sort((a, b) => b.totalRevenue - a.totalRevenue);

  // Conflict resolution handler with audit logging
  const handleResolveConflict = async (conflict: OrderConflict, resolution: 'keep_existing' | 'overwrite' | 'flag_audit') => {
    try {
      if (resolution === 'overwrite') {
        await saveTransaction({
          ...conflict.incomingOrder,
          importedFromQr: true,
          syncStatus: 'synced',
        });
      }

      // Log resolution to access audit trail
      await saveAccessLog({
        log_id: `log-conf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        cashier_id: settings?.ownerName || 'Admin',
        role: 'admin',
        action: 'PRICE_OVERRIDE', // or audit flag
        device_id: getDeviceIdentifier(),
        timestamp: new Date().toISOString(),
        storeId: settings?.storeId || 'store-main',
      });

      const updatedConflicts = conflicts.filter(c => c.id !== conflict.id);
      setConflicts(updatedConflicts);
      setInspectingConflict(null);
      alert(`Conflict for Receipt #${conflict.receiptNo} marked as resolved (${resolution}).`);
      onRefreshData();
    } catch (e) {
      alert('Failed to resolve conflict.');
    }
  };

  return (
    <div className="space-y-6 pb-20 md:pb-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <Trophy className="w-7 h-7 text-amber-500" />
            <span>Cashier Badges, Rewards & Leaderboard</span>
          </h2>
          <p className="text-sm text-slate-500">
            Admin-computed performance rankings, earned badges, and order conflict review queue.
          </p>
        </div>
        <button
          onClick={loadData}
          className="inline-flex items-center gap-2 rounded-xl bg-slate-100 dark:bg-slate-800 px-4 py-2.5 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-200 transition cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Refresh Leaderboard</span>
        </button>
      </div>

      {/* Order Conflicts Review Queue */}
      {conflicts.length > 0 && (
        <div className="p-5 rounded-3xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 space-y-4 shadow-sm">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-2xl bg-rose-100 dark:bg-rose-900 text-rose-600 dark:text-rose-300">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-base font-bold text-rose-950 dark:text-rose-100">
                Order Conflicts Review Queue ({conflicts.length})
              </h3>
              <p className="text-xs text-rose-700 dark:text-rose-300">
                Receipt IDs with differing content hashes detected during QR imports. Inspect & resolve below.
              </p>
            </div>
          </div>

          <div className="space-y-3">
            {conflicts.map(conf => (
              <div key={conf.id} className="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-rose-200 dark:border-rose-800 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                <div>
                  <div className="font-bold font-mono text-slate-900 dark:text-white">
                    Receipt #{conf.receiptNo}
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5">
                    Detected at: {new Date(conf.detectedAt).toLocaleString()}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setInspectingConflict(conf)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-50 text-blue-600 dark:bg-blue-950 dark:text-blue-400 text-xs font-bold hover:bg-blue-100 cursor-pointer"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>Inspect & Resolve</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Leaderboard Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        {leaderboardList.map((cashier, index) => {
          const isTopSeller = index === 0;
          const isZeroError = cashier.voidAttempts === 0 && cashier.priceOverrides === 0;

          return (
            <div
              key={cashier.name}
              className={`rounded-3xl bg-white dark:bg-slate-900 p-6 border shadow-xs relative overflow-hidden flex flex-col justify-between ${
                index === 0
                  ? 'border-amber-400 dark:border-amber-600 ring-2 ring-amber-400/20'
                  : 'border-slate-200 dark:border-slate-800'
              }`}
            >
              {index === 0 && (
                <div className="absolute top-0 right-0 bg-amber-500 text-white text-[10px] font-black uppercase tracking-wider px-3 py-1 rounded-bl-2xl shadow-xs">
                  #1 Top Seller
                </div>
              )}

              <div className="space-y-4">
                <div className="flex items-center gap-3">
                  <div className={`w-12 h-12 rounded-2xl flex items-center justify-center font-black text-lg ${
                    index === 0 ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300' :
                    index === 1 ? 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300' :
                    'bg-blue-50 text-blue-600 dark:bg-blue-950 dark:text-blue-400'
                  }`}>
                    #{index + 1}
                  </div>
                  <div>
                    <h3 className="font-bold text-base text-slate-900 dark:text-white">
                      {cashier.name}
                    </h3>
                    <p className="text-xs text-slate-500">
                      {cashier.orderCount} Orders Processed
                    </p>
                  </div>
                </div>

                <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800 text-xs">
                  <div className="flex justify-between">
                    <span className="text-slate-500">Net Revenue:</span>
                    <span className="font-black text-emerald-600">
                      {settings?.currency || '$'}{cashier.totalRevenue.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Items Sold:</span>
                    <span className="font-bold text-slate-900 dark:text-white">{cashier.itemsSold} units</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Void / Overrides:</span>
                    <span className="font-bold text-slate-700 dark:text-slate-300">{cashier.voidAttempts} / {cashier.priceOverrides}</span>
                  </div>
                </div>
              </div>

              {/* Badges */}
              <div className="mt-5 pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-wrap gap-1.5">
                {isTopSeller && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 text-[10px] font-bold">
                    <Trophy className="w-3 h-3" /> Top Seller
                  </span>
                )}
                {isZeroError && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 text-[10px] font-bold">
                    <ShieldCheck className="w-3 h-3" /> Zero-Error Shift
                  </span>
                )}
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 text-[10px] font-bold">
                  <Zap className="w-3 h-3" /> Active Cashier
                </span>
              </div>
            </div>
          );
        })}

        {leaderboardList.length === 0 && !loading && (
          <div className="col-span-full py-16 text-center text-slate-400">
            <Trophy className="w-12 h-12 stroke-1 mx-auto mb-3 text-slate-300 dark:text-slate-600" />
            <p className="font-semibold text-base">No cashier performance data yet</p>
            <p className="text-xs text-slate-400 mt-1">
              Complete POS transactions or import orders to generate leaderboard rankings and badges.
            </p>
          </div>
        )}
      </div>

      {/* Conflict Inspection Modal */}
      {inspectingConflict && (
        <div className="fixed inset-0 z-[100005] flex items-center justify-center bg-slate-950/85 backdrop-blur-sm p-4">
          <div className="w-full max-w-2xl rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 shadow-2xl space-y-5 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
              <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-rose-600" />
                <span>Inspect Order Conflict (Receipt #{inspectingConflict.receiptNo})</span>
              </h3>
              <button onClick={() => setInspectingConflict(null)} className="p-1.5 text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Existing Order */}
              <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-3">
                <h4 className="font-bold text-xs uppercase tracking-wider text-slate-600 dark:text-slate-300">
                  Existing Local Order
                </h4>
                <div className="space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                  <div>Date: <span className="font-mono">{new Date(inspectingConflict.existingOrder.date).toLocaleString()}</span></div>
                  <div>Total: <strong className="text-slate-900 dark:text-white">{settings?.currency || '$'}{inspectingConflict.existingOrder.total.toFixed(2)}</strong></div>
                  <div>Cashier: <strong>{inspectingConflict.existingOrder.cashier || 'Admin'}</strong></div>
                  <div>Items: {inspectingConflict.existingOrder.items?.length || 0} items</div>
                  <div className="font-mono text-[10px] text-slate-500 break-all">Hash: {inspectingConflict.contentHashExisting}</div>
                </div>
              </div>

              {/* Incoming Order */}
              <div className="p-4 rounded-2xl bg-blue-50/50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900 space-y-3">
                <h4 className="font-bold text-xs uppercase tracking-wider text-blue-700 dark:text-blue-300">
                  Incoming QR Order
                </h4>
                <div className="space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                  <div>Date: <span className="font-mono">{new Date(inspectingConflict.incomingOrder.date).toLocaleString()}</span></div>
                  <div>Total: <strong className="text-slate-900 dark:text-white">{settings?.currency || '$'}{inspectingConflict.incomingOrder.total.toFixed(2)}</strong></div>
                  <div>Cashier: <strong>{inspectingConflict.incomingOrder.cashier || 'Admin'}</strong></div>
                  <div>Items: {inspectingConflict.incomingOrder.items?.length || 0} items</div>
                  <div className="font-mono text-[10px] text-slate-500 break-all">Hash: {inspectingConflict.contentHashIncoming}</div>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-100 dark:border-slate-800">
              <button
                onClick={() => handleResolveConflict(inspectingConflict, 'keep_existing')}
                className="px-4 py-2.5 rounded-xl bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                Keep Existing (Ignore Incoming)
              </button>
              <button
                onClick={() => handleResolveConflict(inspectingConflict, 'flag_audit')}
                className="px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-xs font-bold text-white shadow-xs cursor-pointer"
              >
                Flag for Audit & Resolve
              </button>
              <button
                onClick={() => handleResolveConflict(inspectingConflict, 'overwrite')}
                className="px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-xs font-bold text-white shadow-xs cursor-pointer"
              >
                Overwrite with Incoming
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
