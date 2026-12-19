/**
 * Offline ZIP Export, Import, Inspection & Transfer Engine
 * Mini Universal POS — Multi-Device Manual Transfer & Backup System
 * 
 * Capabilities:
 * 1. Full Business Backup (.zip) with images/ directory
 * 2. Products-Only Transfer (.zip) for Admin -> Cashier transfer (Messenger/Bluetooth/USB)
 * 3. Sales & Shift Transfer (.zip) for Cashier -> Admin transfer
 * 4. Safe Products-Only Import: Updates product info/prices without overwriting Cashier's stock levels
 * 5. Safe Sales Merge Import: Adds new sales without duplicating transactions
 * 6. Full Restore (.zip): Complete dataset restore while preserving local Admin PIN credentials
 * 7. Security: Path traversal protection, file size validation, image Blob storage
 */

import JSZip from 'jszip';
import {
  openDB,
  getAllProducts,
  getAllCategories,
  getAllTransactions,
  getAllCustomers,
  getAllCashiers,
  getAllStockMovements,
  getAllProductHistory,
  getAllResetRequests,
  getSettings,
  saveSettings,
  saveProduct,
  saveCategory,
  saveCustomer,
  saveCashier,
  saveResetRequest,
  clearAllData,
  createPreMergeSafetySnapshot,
  saveAppState,
  Product,
  Category,
  Transaction,
  Customer,
  Cashier,
  StockMovement,
  Settings,
  blobToBase64,
  base64ToBlob,
} from '../db/indexedDB';

export type ZipExportType = 'full_backup' | 'products_transfer' | 'sales_transfer';

export interface ZipManifest {
  app: string;
  version: number;
  exportType: ZipExportType;
  exportedAt: string;
  storeName: string;
  ownerName: string;
  counts: {
    products?: number;
    categories?: number;
    transactions?: number;
    stockMovements?: number;
    customers?: number;
    cashiers?: number;
    images?: number;
  };
}

export interface ZipInspection {
  valid: boolean;
  error?: string;
  exportType: ZipExportType | 'legacy_json';
  version: number;
  exportedAt?: string;
  storeName?: string;
  ownerName?: string;
  fileName: string;
  fileSize: number;
  counts: {
    productsToAdd: number;
    productsToUpdate: number;
    categoriesToAdd: number;
    transactionsToAdd: number;
    transactionsDuplicate: number;
    stockMovementsToAdd: number;
    customersToAdd: number;
    cashiersToAdd: number;
    productHistoryToAdd?: number;
    resetRequestsToAdd?: number;
    imagesCount: number;
  };
  conflicts: string[];
  parsedData: {
    manifest?: ZipManifest;
    products?: Product[];
    categories?: Category[];
    transactions?: Transaction[];
    stockMovements?: StockMovement[];
    customers?: Customer[];
    cashiers?: Cashier[];
    settings?: Settings;
    productHistory?: any[];
    resetRequests?: any[];
    imagesMap?: Map<string, Blob>; // productId -> Blob
  };
}

export interface ImportExecutionResult {
  success: boolean;
  message: string;
  summary: {
    productsAdded: number;
    productsUpdated: number;
    categoriesAdded: number;
    transactionsAdded: number;
    transactionsSkipped: number;
    stockMovementsAdded: number;
    customersAdded: number;
    cashiersAdded: number;
    productHistoryAdded?: number;
    resetRequestsAdded?: number;
    barcodesAdjusted?: number;
    imagesRestored: number;
  };
}

// Helper: Download a Blob as a file
function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Determine image MIME type / extension from Blob or Base64
 */
function getImageExtension(mimeOrBase64: string): string {
  if (mimeOrBase64.includes('jpeg') || mimeOrBase64.includes('jpg')) return 'jpg';
  if (mimeOrBase64.includes('webp')) return 'webp';
  if (mimeOrBase64.includes('gif')) return 'gif';
  return 'png';
}

// ============================================================================
// 1. ZIP EXPORT FUNCTIONS
// ============================================================================

/**
 * Export Full Business Backup (.zip)
 * Includes all business records + product images folder
 */
export async function exportFullBusinessBackupZip(): Promise<void> {
  const db = await openDB();
  const settings = await getSettings(db);
  const categories = await getAllCategories(db);
  const rawProducts = await getAllProducts(db);
  const transactions = await getAllTransactions();
  const customers = await getAllCustomers();
  const cashiers = await getAllCashiers(db);
  const stockMovements = await getAllStockMovements(db);
  const resetRequests = await getAllResetRequests(db);
  const history = await getAllProductHistory();

  const zip = new JSZip();
  const imagesFolder = zip.folder('images');
  let imagesCount = 0;

  // Process products and extract Blobs into images/ directory in ZIP
  const serializedProducts: any[] = [];
  for (const prod of rawProducts) {
    let imageFilename: string | undefined = undefined;

    if (prod.image) {
      try {
        let blob: Blob | null = null;
        if (prod.image instanceof Blob) {
          blob = prod.image;
        } else if (typeof prod.image === 'string' && prod.image.startsWith('data:')) {
          blob = base64ToBlob(prod.image);
        }

        if (blob && imagesFolder) {
          const ext = getImageExtension(blob.type);
          imageFilename = `images/prod-${prod.id}.${ext}`;
          imagesFolder.file(`prod-${prod.id}.${ext}`, blob);
          imagesCount++;
        }
      } catch (e) {
        console.warn('Failed extracting image for zip export:', prod.name, e);
      }
    }

    serializedProducts.push({
      ...prod,
      image: imageFilename, // Reference relative path in zip
    });
  }

  // Sanitize settings: strip local Admin PINs and recovery secrets
  const sanitizedSettings: Settings = {
    ...settings,
    adminPin: '••••',
    adminPinHash: undefined,
    adminPinSalt: undefined,
    recoveryCodeHash: undefined,
    recoveryCodeSalt: undefined,
    recoveryCodeCreatedAt: undefined,
    recoveryToken: undefined,
    failedRecoveryAttempts: undefined,
    recoveryLockoutUntil: undefined,
  };

  const manifest: ZipManifest = {
    app: 'MiniUniversalPOS',
    version: 5,
    exportType: 'full_backup',
    exportedAt: new Date().toISOString(),
    storeName: settings.storeName || 'Mini POS',
    ownerName: settings.ownerName || 'Store Owner',
    counts: {
      products: serializedProducts.length,
      categories: categories.length,
      transactions: transactions.length,
      stockMovements: stockMovements.length,
      customers: customers.length,
      cashiers: cashiers.length,
      images: imagesCount,
    },
  };

  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file('products.json', JSON.stringify(serializedProducts, null, 2));
  zip.file('categories.json', JSON.stringify(categories, null, 2));
  zip.file('transactions.json', JSON.stringify(transactions, null, 2));
  zip.file('stock_movements.json', JSON.stringify(stockMovements, null, 2));
  zip.file('customers.json', JSON.stringify(customers, null, 2));
  zip.file('cashiers.json', JSON.stringify(cashiers, null, 2));
  zip.file('reset_requests.json', JSON.stringify(resetRequests, null, 2));
  zip.file('product_history.json', JSON.stringify(history, null, 2));
  zip.file('settings.json', JSON.stringify(sanitizedSettings, null, 2));

  const zipContent = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const dateStr = new Date().toISOString().slice(0, 10);
  const safeStore = (settings.storeName || 'MiniPOS').toLowerCase().replace(/[^a-z0-9]/g, '-');
  
  triggerBlobDownload(zipContent, `${safeStore}-full-backup-${dateStr}.zip`);

  try {
    await saveAppState('last_backup_date', new Date().toISOString());
  } catch (e) {
    // ignore
  }
}

/**
 * Export Products-Only Transfer (.zip)
 * Designed for Admin -> Cashier transfer via Messenger / Bluetooth / USB
 * Contains ONLY product details, categories & product images. NO sales, NO PINs, NO inventory overrides.
 */
export async function exportProductsOnlyTransferZip(): Promise<void> {
  const db = await openDB();
  const settings = await getSettings(db);
  const categories = await getAllCategories(db);
  const rawProducts = await getAllProducts(db);

  const zip = new JSZip();
  const imagesFolder = zip.folder('images');
  let imagesCount = 0;

  const transferProducts: any[] = [];
  for (const prod of rawProducts) {
    let imageFilename: string | undefined = undefined;

    if (prod.image) {
      try {
        let blob: Blob | null = null;
        if (prod.image instanceof Blob) {
          blob = prod.image;
        } else if (typeof prod.image === 'string' && prod.image.startsWith('data:')) {
          blob = base64ToBlob(prod.image);
        }

        if (blob && imagesFolder) {
          const ext = getImageExtension(blob.type);
          imageFilename = `images/prod-${prod.id}.${ext}`;
          imagesFolder.file(`prod-${prod.id}.${ext}`, blob);
          imagesCount++;
        }
      } catch (e) {
        console.warn('Image extract failed:', prod.name);
      }
    }

    transferProducts.push({
      id: prod.id,
      sku: prod.sku,
      barcode: prod.barcode,
      name: prod.name,
      price: prod.price,
      cost: prod.cost,
      stock: prod.stock, // Default opening stock reference for new products
      categoryId: prod.categoryId,
      description: prod.description,
      image: imageFilename,
      createdAt: prod.createdAt,
      updatedAt: prod.updatedAt,
    });
  }

  const manifest: ZipManifest = {
    app: 'MiniUniversalPOS',
    version: 5,
    exportType: 'products_transfer',
    exportedAt: new Date().toISOString(),
    storeName: settings.storeName || 'Mini POS',
    ownerName: settings.ownerName || 'Store Owner',
    counts: {
      products: transferProducts.length,
      categories: categories.length,
      images: imagesCount,
    },
  };

  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file('products.json', JSON.stringify(transferProducts, null, 2));
  zip.file('categories.json', JSON.stringify(categories, null, 2));

  const zipContent = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const dateStr = new Date().toISOString().slice(0, 10);
  const safeStore = (settings.storeName || 'MiniPOS').toLowerCase().replace(/[^a-z0-9]/g, '-');

  triggerBlobDownload(zipContent, `${safeStore}-products-transfer-${dateStr}.zip`);
}

/**
 * Export Sales Transfer (.zip)
 * Designed for Cashier -> Admin transfer of shift sales & stock movements
 */
export async function exportSalesTransferZip(): Promise<void> {
  const db = await openDB();
  const settings = await getSettings(db);
  const transactions = await getAllTransactions();
  const stockMovements = await getAllStockMovements(db);
  const customers = await getAllCustomers();

  const zip = new JSZip();

  const manifest: ZipManifest = {
    app: 'MiniUniversalPOS',
    version: 5,
    exportType: 'sales_transfer',
    exportedAt: new Date().toISOString(),
    storeName: settings.storeName || 'Mini POS',
    ownerName: settings.ownerName || 'Store Owner',
    counts: {
      transactions: transactions.length,
      stockMovements: stockMovements.length,
      customers: customers.length,
    },
  };

  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file('transactions.json', JSON.stringify(transactions, null, 2));
  zip.file('stock_movements.json', JSON.stringify(stockMovements, null, 2));
  zip.file('customers.json', JSON.stringify(customers, null, 2));

  const zipContent = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const dateStr = new Date().toISOString().slice(0, 10);
  const safeStore = (settings.storeName || 'MiniPOS').toLowerCase().replace(/[^a-z0-9]/g, '-');

  triggerBlobDownload(zipContent, `${safeStore}-sales-transfer-${dateStr}.zip`);
}

// ============================================================================
// 2. ZIP INSPECTION & VALIDATION ENGINE
// ============================================================================

function toFiniteNumber(val: any, fallback = 0): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.replace(/[^0-9.-]/g, '');
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toIsoDate(val: any, fallback?: string): string {
  const defaultIso = fallback || new Date().toISOString();
  if (!val) return defaultIso;
  if (typeof val === 'string') {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? defaultIso : d.toISOString();
  }
  if (typeof val === 'number') {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? defaultIso : d.toISOString();
  }
  return defaultIso;
}

function extractLegacyArray(root: any, keys: string[]): any[] {
  if (!root || typeof root !== 'object') return [];
  const containers = [root, root.data, root.backup, root.payload, root.database].filter(
    (c) => c && typeof c === 'object'
  );
  for (const container of containers) {
    for (const key of keys) {
      if (Array.isArray(container[key])) {
        return container[key];
      }
    }
  }
  return [];
}

function extractLegacySettings(root: any): Settings | undefined {
  if (!root || typeof root !== 'object') return undefined;
  const containers = [root, root.data, root.backup, root.payload].filter(
    (c) => c && typeof c === 'object'
  );
  for (const container of containers) {
    if (container.settings && typeof container.settings === 'object' && !Array.isArray(container.settings)) {
      return container.settings as Settings;
    }
  }
  return undefined;
}

function normalizeLegacyCategory(raw: any, index: number, targetStoreId?: string): Category | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.categoryId || `cat-imp-${index + 1}`).trim();
  const name = String(raw.name || raw.title || raw.label || id).trim();
  if (!id || !name) return null;
  return {
    id,
    name,
    description: typeof raw.description === 'string' ? raw.description : undefined,
    storeId: targetStoreId || raw.storeId,
  };
}

function normalizeLegacyProduct(raw: any, index: number, targetStoreId?: string): Product | null {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || raw.productName || raw.title || '').trim();
  if (!name) return null;
  const id = String(raw.id || raw.productId || `prod-imp-${Date.now()}-${index}`).trim();
  const nowIso = new Date().toISOString();
  const rawBarcode = raw.barcode !== undefined && raw.barcode !== null ? String(raw.barcode).trim() : '';
  const rawSku = raw.sku !== undefined && raw.sku !== null ? String(raw.sku).trim() : '';
  const categoryId = String(raw.categoryId || raw.category_id || raw.category || 'cat-imported').trim() || 'cat-imported';
  return {
    ...raw,
    id,
    name,
    sku: rawSku || `SKU-${id.slice(-6).toUpperCase()}`,
    barcode: rawBarcode,
    price: Math.max(0, toFiniteNumber(raw.price ?? raw.unitPrice ?? raw.sellingPrice, 0)),
    cost: raw.cost !== undefined ? Math.max(0, toFiniteNumber(raw.cost, 0)) : undefined,
    stock: Math.max(0, Math.round(toFiniteNumber(raw.stock ?? raw.quantity ?? raw.qty, 0))),
    categoryId,
    description: typeof raw.description === 'string' ? raw.description : undefined,
    image: raw.image,
    createdAt: toIsoDate(raw.createdAt || raw.created_at, nowIso),
    updatedAt: toIsoDate(raw.updatedAt || raw.updated_at, nowIso),
    syncStatus: 'synced',
    storeId: targetStoreId || raw.storeId,
  };
}

function normalizeLegacyTransaction(raw: any, index: number, targetStoreId?: string): Transaction | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.transactionId || `tx-imp-${Date.now()}-${index}`).trim();
  const date = toIsoDate(raw.date || raw.timestamp || raw.createdAt || raw.created_at);
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = rawItems
    .filter((it: any) => it && typeof it === 'object')
    .map((it: any, i: number) => {
      const qty = Math.max(0, toFiniteNumber(it.quantity ?? it.qty, 1));
      const price = Math.max(0, toFiniteNumber(it.price ?? it.unitPrice, 0));
      const subtotal = toFiniteNumber(it.subtotal ?? it.lineTotal, price * qty);
      return {
        productId: String(it.productId || it.product_id || it.id || `item-${i}`),
        name: String(it.name || it.productName || 'Item'),
        price,
        quantity: qty,
        subtotal,
        image: it.image,
      };
    });

  const computedSubtotal = items.reduce((s: number, it: any) => s + (it.subtotal || 0), 0);
  const subtotal = toFiniteNumber(raw.subtotal, computedSubtotal);
  const discount = Math.max(0, toFiniteNumber(raw.discount, 0));
  const total = toFiniteNumber(raw.total ?? raw.grandTotal, Math.max(0, subtotal - discount));
  const payment = toFiniteNumber(raw.payment ?? raw.amountPaid ?? raw.cash, total);
  const change = toFiniteNumber(raw.change, Math.max(0, payment - total));
  const status = raw.status === 'refunded' ? 'refunded' : 'completed';

  return {
    ...raw,
    id,
    receiptNo: String(raw.receiptNo || raw.receipt_no || raw.orderNo || `RCP-${id.slice(-6).toUpperCase()}`),
    date,
    items,
    subtotal,
    discount,
    total,
    payment,
    change,
    customerId: raw.customerId || raw.customer_id || undefined,
    customerName: raw.customerName || raw.customer_name || undefined,
    cashier: raw.cashier || raw.cashierName || raw.user || undefined,
    status,
    syncStatus: 'synced',
    storeId: targetStoreId || raw.storeId,
  };
}

function normalizeLegacyStockMovement(raw: any, index: number, targetStoreId?: string): StockMovement | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || `sm-imp-${Date.now()}-${index}`).trim();
  const allowedTypes = new Set(['restock', 'sale', 'adjustment', 'return', 'initial']);
  const rawType = String(raw.type || 'adjustment').toLowerCase();
  const type = (allowedTypes.has(rawType) ? rawType : 'adjustment') as StockMovement['type'];
  return {
    ...raw,
    id,
    productId: String(raw.productId || raw.product_id || ''),
    productName: String(raw.productName || raw.product_name || 'Product'),
    quantityChange: toFiniteNumber(raw.quantityChange ?? raw.quantity_change ?? raw.delta, 0),
    type,
    user: String(raw.user || raw.performedBy || 'Admin'),
    role: raw.role === 'cashier' ? 'cashier' : 'admin',
    timestamp: toIsoDate(raw.timestamp || raw.date || raw.createdAt),
    syncStatus: 'synced',
    referenceId: raw.referenceId || raw.reference_id || undefined,
    stockBefore: raw.stockBefore !== undefined ? toFiniteNumber(raw.stockBefore, 0) : undefined,
    stockAfter: raw.stockAfter !== undefined ? toFiniteNumber(raw.stockAfter, 0) : undefined,
    storeId: targetStoreId || raw.storeId,
  };
}

function normalizeLegacyCustomer(raw: any, index: number, targetStoreId?: string): Customer | null {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || raw.fullName || '').trim();
  if (!name) return null;
  const id = String(raw.id || `cust-imp-${Date.now()}-${index}`).trim();
  return {
    ...raw,
    id,
    name,
    contact: String(raw.contact || raw.phone || raw.mobile || ''),
    address: String(raw.address || ''),
    description: typeof raw.description === 'string' ? raw.description : undefined,
    createdAt: toIsoDate(raw.createdAt || raw.created_at),
    storeId: targetStoreId || raw.storeId,
  };
}

function normalizeLegacyCashier(raw: any, index: number, targetStoreId?: string): Cashier | null {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || raw.fullName || raw.username || '').trim();
  if (!name) return null;
  const id = String(raw.id || `cash-imp-${Date.now()}-${index}`).trim();
  return {
    ...raw,
    id,
    name,
    active: raw.active !== false,
    createdAt: toIsoDate(raw.createdAt || raw.created_at),
    storeId: targetStoreId || raw.storeId,
  };
}

function normalizeLegacyHistory(raw: any, index: number, targetStoreId?: string): any | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || `hist-imp-${Date.now()}-${index}`).trim();
  return {
    ...raw,
    id,
    productId: String(raw.productId || raw.product_id || ''),
    productName: String(raw.productName || raw.product_name || 'Product'),
    barcode: String(raw.barcode || ''),
    sku: String(raw.sku || ''),
    action: raw.action || 'edit',
    timestamp: toIsoDate(raw.timestamp || raw.date || raw.createdAt),
    details: String(raw.details || ''),
    storeId: targetStoreId || raw.storeId,
  };
}

function normalizeLegacyResetRequest(raw: any, index: number, targetStoreId?: string): any | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || `req-imp-${Date.now()}-${index}`).trim();
  return {
    ...raw,
    id,
    status: raw.status || 'pending',
    requestedAt: toIsoDate(raw.requestedAt || raw.requested_at || raw.createdAt),
    syncStatus: 'synced',
    storeId: targetStoreId || raw.storeId,
  };
}

/**
 * Safely inspect and validate a user-selected ZIP or Legacy JSON file before importing
 */
export async function inspectZipFile(file: File, activeStoreId?: string): Promise<ZipInspection> {
  const result: ZipInspection = {
    valid: false,
    exportType: 'full_backup',
    version: 5,
    fileName: file.name,
    fileSize: file.size,
    counts: {
      productsToAdd: 0,
      productsToUpdate: 0,
      categoriesToAdd: 0,
      transactionsToAdd: 0,
      transactionsDuplicate: 0,
      stockMovementsToAdd: 0,
      customersToAdd: 0,
      cashiersToAdd: 0,
      productHistoryToAdd: 0,
      resetRequestsToAdd: 0,
      imagesCount: 0,
    },
    conflicts: [],
    parsedData: {},
  };

  // Max size limit: 100MB
  if (file.size > 100 * 1024 * 1024) {
    result.error = 'Backup file exceeds maximum supported file size limit of 100MB.';
    return result;
  }

  // Support for legacy JSON files (handles root-level, nested data wrapper, camelCase & snake_case)
  if (file.name.toLowerCase().endsWith('.json')) {
    try {
      const text = await file.text();
      const cleanedText = text.replace(/^\uFEFF/, '').trim();
      const parsed = JSON.parse(cleanedText);

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        result.error = 'Invalid JSON backup format. Expected a backup object.';
        return result;
      }

      const rawProducts = extractLegacyArray(parsed, ['products', 'items']);
      const rawCategories = extractLegacyArray(parsed, ['categories']);
      const rawTransactions = extractLegacyArray(parsed, ['transactions', 'sales', 'orders']);
      const rawStockMovements = extractLegacyArray(parsed, ['stockMovements', 'stock_movements', 'inventoryMovements']);
      const rawCustomers = extractLegacyArray(parsed, ['customers']);
      const rawCashiers = extractLegacyArray(parsed, ['cashiers', 'staff']);
      const rawProductHistory = extractLegacyArray(parsed, ['productHistory', 'product_history', 'history']);
      const rawResetRequests = extractLegacyArray(parsed, ['resetRequests', 'reset_requests']);
      const parsedSettings = extractLegacySettings(parsed);

      const normalizedProducts = rawProducts
        .map((p, i) => normalizeLegacyProduct(p, i, activeStoreId))
        .filter((p): p is Product => p !== null);
      const normalizedCategories = rawCategories
        .map((c, i) => normalizeLegacyCategory(c, i, activeStoreId))
        .filter((c): c is Category => c !== null);
      const normalizedTransactions = rawTransactions
        .map((t, i) => normalizeLegacyTransaction(t, i, activeStoreId))
        .filter((t): t is Transaction => t !== null);
      const normalizedStockMovements = rawStockMovements
        .map((m, i) => normalizeLegacyStockMovement(m, i, activeStoreId))
        .filter((m): m is StockMovement => m !== null);
      const normalizedCustomers = rawCustomers
        .map((c, i) => normalizeLegacyCustomer(c, i, activeStoreId))
        .filter((c): c is Customer => c !== null);
      const normalizedCashiers = rawCashiers
        .map((c, i) => normalizeLegacyCashier(c, i, activeStoreId))
        .filter((c): c is Cashier => c !== null);
      const normalizedHistory = rawProductHistory
        .map((h, i) => normalizeLegacyHistory(h, i, activeStoreId))
        .filter((h): h is any => h !== null);
      const normalizedResetRequests = rawResetRequests
        .map((r, i) => normalizeLegacyResetRequest(r, i, activeStoreId))
        .filter((r): r is any => r !== null);

      const hasAnyData =
        normalizedProducts.length > 0 ||
        normalizedCategories.length > 0 ||
        normalizedTransactions.length > 0 ||
        normalizedStockMovements.length > 0 ||
        normalizedCustomers.length > 0 ||
        normalizedCashiers.length > 0 ||
        normalizedHistory.length > 0 ||
        normalizedResetRequests.length > 0 ||
        Boolean(parsedSettings);

      if (!hasAnyData) {
        result.error = 'No recognized POS backup data found inside this JSON file.';
        return result;
      }

      const inlineImagesCount = normalizedProducts.filter(
        (p) => typeof p.image === 'string' && p.image.startsWith('data:')
      ).length;

      result.exportType = 'legacy_json';
      result.parsedData = {
        products: normalizedProducts,
        categories: normalizedCategories,
        transactions: normalizedTransactions,
        stockMovements: normalizedStockMovements,
        customers: normalizedCustomers,
        cashiers: normalizedCashiers,
        settings: parsedSettings,
        productHistory: normalizedHistory,
        resetRequests: normalizedResetRequests,
      };
      result.storeName =
        parsed.metadata?.storeName ||
        parsed.storeName ||
        parsedSettings?.storeName ||
        'Legacy Backup';
      result.ownerName = parsed.metadata?.ownerName || parsedSettings?.ownerName;
      result.exportedAt =
        parsed.exportedAt ||
        parsed.metadata?.timestamp ||
        parsed.metadata?.exportedAt ||
        parsed.timestamp;
      result.valid = true;

      // Accurate preview counts against active store
      const localProducts = await getAllProducts(activeStoreId);
      const localProdIds = new Set(localProducts.map((p) => p.id));
      for (const p of normalizedProducts) {
        if (localProdIds.has(p.id)) result.counts.productsToUpdate++;
        else result.counts.productsToAdd++;
      }

      result.counts.categoriesToAdd = normalizedCategories.length;
      result.counts.transactionsToAdd = normalizedTransactions.length;
      result.counts.stockMovementsToAdd = normalizedStockMovements.length;
      result.counts.customersToAdd = normalizedCustomers.length;
      result.counts.cashiersToAdd = normalizedCashiers.length;
      result.counts.productHistoryToAdd = normalizedHistory.length;
      result.counts.resetRequestsToAdd = normalizedResetRequests.length;
      result.counts.imagesCount = inlineImagesCount;

      return result;
    } catch (err) {
      console.error('Legacy JSON parse error:', err);
      result.error = 'Failed to parse legacy JSON backup file. Make sure it is valid JSON.';
      return result;
    }
  }

  try {
    const zip = await JSZip.loadAsync(file);

    // Path traversal check
    for (const relativePath of Object.keys(zip.files)) {
      if (relativePath.includes('../') || relativePath.startsWith('/')) {
        result.error = 'Unsafe archive path detected inside ZIP file.';
        return result;
      }
      if (/\.(exe|sh|bat|cmd|apk|app|vbs|js)$/i.test(relativePath)) {
        result.error = 'Unsafe executable content detected inside ZIP archive.';
        return result;
      }
    }

    const findZipEntry = (name: string) => {
      const exact = zip.file(name);
      if (exact) return exact;
      const lower = name.toLowerCase();
      const matchedKey = Object.keys(zip.files).find(
        (k) => !zip.files[k].dir && k.toLowerCase().endsWith(`/${lower}`)
      );
      return matchedKey ? zip.file(matchedKey) : null;
    };

    const readJsonArrayFromZip = async (filename: string, fallbackKeys: string[] = []): Promise<any[] | undefined> => {
      const entry = findZipEntry(filename);
      if (!entry) return undefined;
      try {
        const text = (await entry.async('text')).replace(/^\uFEFF/, '').trim();
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === 'object' && fallbackKeys.length > 0) {
          return extractLegacyArray(parsed, fallbackKeys);
        }
        return [];
      } catch (e) {
        console.warn(`Failed to parse ${filename} in ZIP:`, e);
        return undefined;
      }
    };

    // 1. Read manifest.json
    let manifest: ZipManifest | undefined = undefined;
    const manifestFile = findZipEntry('manifest.json');
    if (manifestFile) {
      try {
        const text = (await manifestFile.async('text')).replace(/^\uFEFF/, '').trim();
        manifest = JSON.parse(text);
        result.exportType = manifest?.exportType || 'full_backup';
        result.version = manifest?.version || 5;
        result.exportedAt = manifest?.exportedAt;
        result.storeName = manifest?.storeName;
        result.ownerName = manifest?.ownerName;
        result.parsedData.manifest = manifest;
      } catch (e) {
        console.warn('Manifest parse warning:', e);
      }
    }

    // 2. Read products & categories
    let products: Product[] = [];
    const productsFile = findZipEntry('products.json');
    if (productsFile) {
      try {
        const text = (await productsFile.async('text')).replace(/^\uFEFF/, '').trim();
        const parsedProds = JSON.parse(text);
        const rawProds = Array.isArray(parsedProds)
          ? parsedProds
          : extractLegacyArray(parsedProds, ['products', 'items']);
        products = rawProds
          .map((p, i) => normalizeLegacyProduct(p, i, activeStoreId))
          .filter((p): p is Product => p !== null);
        result.parsedData.products = products;
      } catch (e) {
        result.error = 'Failed to parse products.json in ZIP archive.';
        return result;
      }
    }

    let categories: Category[] = [];
    const rawCategories = await readJsonArrayFromZip('categories.json', ['categories']);
    if (rawCategories) {
      categories = rawCategories
        .map((c, i) => normalizeLegacyCategory(c, i, activeStoreId))
        .filter((c): c is Category => c !== null);
      result.parsedData.categories = categories;
    }

    // 3. Read transactions, stock movements, customers, cashiers, settings, history, reset requests
    const rawTransactions = await readJsonArrayFromZip('transactions.json', ['transactions', 'sales', 'orders']);
    if (rawTransactions) {
      result.parsedData.transactions = rawTransactions
        .map((t, i) => normalizeLegacyTransaction(t, i, activeStoreId))
        .filter((t): t is Transaction => t !== null);
    }

    const rawStockMovements = await readJsonArrayFromZip('stock_movements.json', ['stockMovements', 'stock_movements']);
    if (rawStockMovements) {
      result.parsedData.stockMovements = rawStockMovements
        .map((m, i) => normalizeLegacyStockMovement(m, i, activeStoreId))
        .filter((m): m is StockMovement => m !== null);
    }

    const rawCustomers = await readJsonArrayFromZip('customers.json', ['customers']);
    if (rawCustomers) {
      result.parsedData.customers = rawCustomers
        .map((c, i) => normalizeLegacyCustomer(c, i, activeStoreId))
        .filter((c): c is Customer => c !== null);
    }

    const rawCashiers = await readJsonArrayFromZip('cashiers.json', ['cashiers', 'staff']);
    if (rawCashiers) {
      result.parsedData.cashiers = rawCashiers
        .map((c, i) => normalizeLegacyCashier(c, i, activeStoreId))
        .filter((c): c is Cashier => c !== null);
    }

    const settingsFile = findZipEntry('settings.json');
    if (settingsFile) {
      try {
        const text = (await settingsFile.async('text')).replace(/^\uFEFF/, '').trim();
        result.parsedData.settings = JSON.parse(text);
      } catch (e) {
        // ignore
      }
    }

    const rawHistory = await readJsonArrayFromZip('product_history.json', ['productHistory', 'product_history', 'history']);
    if (rawHistory) {
      result.parsedData.productHistory = rawHistory
        .map((h, i) => normalizeLegacyHistory(h, i, activeStoreId))
        .filter((h): h is any => h !== null);
    }

    const rawResetRequests = await readJsonArrayFromZip('reset_requests.json', ['resetRequests', 'reset_requests']);
    if (rawResetRequests) {
      result.parsedData.resetRequests = rawResetRequests
        .map((r, i) => normalizeLegacyResetRequest(r, i, activeStoreId))
        .filter((r): r is any => r !== null);
    }

    // Check if ZIP contains a single legacy .json backup file instead of split files
    if (
      !productsFile &&
      !rawTransactions &&
      !rawCategories &&
      !rawCustomers &&
      !rawCashiers
    ) {
      const jsonEntries = Object.keys(zip.files).filter(
        (k) => !zip.files[k].dir && k.toLowerCase().endsWith('.json') && !k.toLowerCase().endsWith('manifest.json')
      );
      for (const jsonKey of jsonEntries) {
        try {
          const text = (await zip.file(jsonKey)!.async('text')).replace(/^\uFEFF/, '').trim();
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const lp = extractLegacyArray(parsed, ['products', 'items']);
            const lc = extractLegacyArray(parsed, ['categories']);
            const lt = extractLegacyArray(parsed, ['transactions', 'sales', 'orders']);
            const lsm = extractLegacyArray(parsed, ['stockMovements', 'stock_movements']);
            const lcu = extractLegacyArray(parsed, ['customers']);
            const lca = extractLegacyArray(parsed, ['cashiers', 'staff']);
            const lh = extractLegacyArray(parsed, ['productHistory', 'product_history', 'history']);
            const lrr = extractLegacyArray(parsed, ['resetRequests', 'reset_requests']);
            if (lp.length || lc.length || lt.length || lsm.length || lcu.length || lca.length || lh.length || lrr.length) {
              products = lp.map((p, i) => normalizeLegacyProduct(p, i, activeStoreId)).filter((p): p is Product => p !== null);
              categories = lc.map((c, i) => normalizeLegacyCategory(c, i, activeStoreId)).filter((c): c is Category => c !== null);
              result.parsedData.products = products;
              result.parsedData.categories = categories;
              result.parsedData.transactions = lt.map((t, i) => normalizeLegacyTransaction(t, i, activeStoreId)).filter((t): t is Transaction => t !== null);
              result.parsedData.stockMovements = lsm.map((m, i) => normalizeLegacyStockMovement(m, i, activeStoreId)).filter((m): m is StockMovement => m !== null);
              result.parsedData.customers = lcu.map((c, i) => normalizeLegacyCustomer(c, i, activeStoreId)).filter((c): c is Customer => c !== null);
              result.parsedData.cashiers = lca.map((c, i) => normalizeLegacyCashier(c, i, activeStoreId)).filter((c): c is Cashier => c !== null);
              result.parsedData.productHistory = lh.map((h, i) => normalizeLegacyHistory(h, i, activeStoreId)).filter((h): h is any => h !== null);
              result.parsedData.resetRequests = lrr.map((r, i) => normalizeLegacyResetRequest(r, i, activeStoreId)).filter((r): r is any => r !== null);
              result.parsedData.settings = extractLegacySettings(parsed);
              result.storeName = result.storeName || parsed.metadata?.storeName || parsed.storeName || result.parsedData.settings?.storeName;
              result.exportedAt = result.exportedAt || parsed.exportedAt || parsed.metadata?.timestamp;
              result.exportType = 'full_backup';
              break;
            }
          }
        } catch {
          // continue checking other json entries
        }
      }
    }

    // 4. Extract Product Images from images/ folder inside ZIP (works with or without root subfolder)
    const imagesMap = new Map<string, Blob>();
    const imageFiles = Object.keys(zip.files).filter(
      (f) => !zip.files[f].dir && /(^|\/)images\//i.test(f)
    );

    for (const imgPath of imageFiles) {
      try {
        const fileObj = zip.file(imgPath);
        if (fileObj) {
          const blob = await fileObj.async('blob');
          const fileName = imgPath.split('/').pop() || '';
          const withoutExt = fileName.replace(/\.[^.]+$/, '');
          const cleanId = withoutExt.replace(/^prod-/, '');
          if (cleanId) {
            imagesMap.set(cleanId, blob);
          }
          imagesMap.set(imgPath, blob);
        }
      } catch (e) {
        console.warn('Image extraction failed:', imgPath);
      }
    }
    result.parsedData.imagesMap = imagesMap;
    result.counts.imagesCount = imageFiles.length;

    // Determine export type if no manifest was present
    if (!manifest) {
      if (products.length > 0 && !result.parsedData.transactions) {
        result.exportType = 'products_transfer';
      } else if (result.parsedData.transactions && products.length === 0) {
        result.exportType = 'sales_transfer';
      } else {
        result.exportType = 'full_backup';
      }
    }

    // 5. Compare with local IndexedDB records to count additions & updates
    const localProducts = await getAllProducts(activeStoreId);
    const localProdIdMap = new Map(localProducts.map((p) => [p.id, p]));
    const localBarcodeMap = new Map(
      localProducts.filter((p) => p.barcode).map((p) => [p.barcode.toLowerCase(), p])
    );

    for (const p of products) {
      const existingById = localProdIdMap.get(p.id);
      const existingByBarcode = p.barcode ? localBarcodeMap.get(p.barcode.toLowerCase()) : undefined;

      if (existingById || existingByBarcode) {
        result.counts.productsToUpdate++;
        const target = existingById || existingByBarcode!;
        if (target.price !== p.price) {
          result.conflicts.push(`Price change for "${p.name}": ₱${target.price} ➔ ₱${p.price}`);
        }
      } else {
        result.counts.productsToAdd++;
      }
    }

    const localCategories = await getAllCategories();
    const localCatIds = new Set(localCategories.map((c) => c.id));
    for (const c of categories) {
      if (!localCatIds.has(c.id)) {
        result.counts.categoriesToAdd++;
      }
    }

    if (result.parsedData.transactions) {
      const localTxs = await getAllTransactions(activeStoreId);
      const localTxIds = new Set(localTxs.map((t) => t.id));
      for (const t of result.parsedData.transactions) {
        if (localTxIds.has(t.id)) {
          result.counts.transactionsDuplicate++;
        } else {
          result.counts.transactionsToAdd++;
        }
      }
    }

    result.counts.stockMovementsToAdd = (result.parsedData.stockMovements || []).length;
    result.counts.customersToAdd = (result.parsedData.customers || []).length;
    result.counts.cashiersToAdd = (result.parsedData.cashiers || []).length;
    result.counts.productHistoryToAdd = (result.parsedData.productHistory || []).length;
    result.counts.resetRequestsToAdd = (result.parsedData.resetRequests || []).length;

    result.valid = true;
    return result;
  } catch (err: any) {
    console.error('ZIP inspection error:', err);
    result.error = err.message || 'Corrupted or invalid ZIP archive file.';
    return result;
  }
}

// ============================================================================
// 3. IMPORT EXECUTION ENGINE
// ============================================================================

/**
 * Execute Products-Only Transfer Import
 * CRITICAL RULE: Updates product info/prices WITHOUT overwriting Cashier's local stock levels!
 */
export async function executeProductsOnlyImport(
  inspection: ZipInspection,
  targetStoreId?: string
): Promise<ImportExecutionResult> {
  const db = await openDB();
  const currentSettings = await getSettings(targetStoreId, db);
  const activeStoreId = targetStoreId || currentSettings.storeId || 'store-main';

  let productsAdded = 0;
  let productsUpdated = 0;
  let categoriesAdded = 0;
  let barcodesAdjusted = 0;
  let imagesRestored = 0;

  const zipProducts = inspection.parsedData.products || [];
  const zipCategories = inspection.parsedData.categories || [];
  const imagesMap = inspection.parsedData.imagesMap || new Map<string, Blob>();

  // 1. Import Categories (including any missing category referenced by products)
  const existingCats = await getAllCategories(db);
  const existingCatIds = new Set(existingCats.map((c) => c.id));
  const catsToWrite: Category[] = [];
  zipCategories.forEach((cat, idx) => {
    const normalized = normalizeLegacyCategory(cat, idx, activeStoreId);
    if (normalized && !existingCatIds.has(normalized.id)) {
      catsToWrite.push(normalized);
      existingCatIds.add(normalized.id);
    }
  });

  // 2. Import Products with Inventory Protection + activeStoreId reassignment + barcode deduplication
  const allLocalProducts = await getAllProducts(db);
  const localProdIdMap = new Map(allLocalProducts.map((p) => [p.id, p]));
  const localBarcodeMap = new Map(
    allLocalProducts.filter((p) => p.barcode).map((p) => [p.barcode.toLowerCase(), p])
  );
  const usedBarcodes = new Set(
    allLocalProducts.filter((p) => p.barcode).map((p) => p.barcode.toLowerCase())
  );

  const productsToWrite: Product[] = [];

  zipProducts.forEach((rawProd, idx) => {
    const zipProd = normalizeLegacyProduct(rawProd, idx, activeStoreId);
    if (!zipProd) return;

    if (zipProd.categoryId && !existingCatIds.has(zipProd.categoryId)) {
      const readableName =
        zipProd.categoryId
          .replace(/^cat[-_]/i, '')
          .replace(/[-_]/g, ' ')
          .replace(/\b\w/g, (l) => l.toUpperCase()) || 'Imported';
      catsToWrite.push({ id: zipProd.categoryId, name: readableName, storeId: activeStoreId });
      existingCatIds.add(zipProd.categoryId);
    }

    const existingById = localProdIdMap.get(zipProd.id);
    const existingByBarcode = zipProd.barcode ? localBarcodeMap.get(zipProd.barcode.toLowerCase()) : undefined;
    const existing = existingById || existingByBarcode;

    // Retrieve product image from extracted zip imagesMap if available
    let imageBlob: Blob | string | undefined = undefined;
    if (imagesMap.has(zipProd.id)) {
      imageBlob = imagesMap.get(zipProd.id);
      imagesRestored++;
    } else if (typeof zipProd.image === 'string' && imagesMap.has(zipProd.image)) {
      imageBlob = imagesMap.get(zipProd.image);
      imagesRestored++;
    } else if (typeof zipProd.image === 'string' && zipProd.image.startsWith('data:')) {
      try {
        imageBlob = base64ToBlob(zipProd.image);
        imagesRestored++;
      } catch {
        imageBlob = zipProd.image;
      }
    } else if (existing?.image) {
      imageBlob = existing.image;
    }

    if (existing) {
      const updatedProduct: Product = {
        ...existing,
        name: zipProd.name,
        sku: zipProd.sku || existing.sku,
        barcode: existing.barcode,
        price: zipProd.price ?? existing.price,
        cost: zipProd.cost ?? existing.cost,
        categoryId: zipProd.categoryId || existing.categoryId,
        description: zipProd.description || existing.description,
        image: imageBlob || existing.image,
        stock: existing.stock, // PRESERVE EXISTING LOCAL STOCK!
        storeId: activeStoreId,
        updatedAt: new Date().toISOString(),
        syncStatus: 'synced',
      };
      productsToWrite.push(updatedProduct);
      productsUpdated++;
    } else {
      let finalBarcode = (zipProd.barcode || '').trim();
      if (!finalBarcode || usedBarcodes.has(finalBarcode.toLowerCase())) {
        const base = finalBarcode || `IMP-${idx + 1}`;
        let suffix = 1;
        let candidate = finalBarcode ? `${base}-${suffix}` : `2000${String(idx + 1).padStart(8, '0')}`;
        while (usedBarcodes.has(candidate.toLowerCase())) {
          suffix++;
          candidate = `${base}-${suffix}`;
        }
        finalBarcode = candidate;
        barcodesAdjusted++;
      }
      usedBarcodes.add(finalBarcode.toLowerCase());

      const newProduct: Product = {
        ...zipProd,
        barcode: finalBarcode,
        stock: zipProd.stock ?? 0,
        image: imageBlob,
        storeId: activeStoreId,
        createdAt: zipProd.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        syncStatus: 'synced',
      };
      productsToWrite.push(newProduct);
      productsAdded++;
    }
  });

  categoriesAdded = await putBatchToStore(db, 'categories', catsToWrite);
  await putBatchToStore(db, 'products', productsToWrite);

  return {
    success: true,
    message: `Products Transfer imported successfully! Added ${productsAdded} new products, updated ${productsUpdated} existing products, and restored ${imagesRestored} product images into your active store account.`,
    summary: {
      productsAdded,
      productsUpdated,
      categoriesAdded,
      transactionsAdded: 0,
      transactionsSkipped: 0,
      stockMovementsAdded: 0,
      customersAdded: 0,
      cashiersAdded: 0,
      barcodesAdjusted,
      imagesRestored,
    },
  };
}

/**
 * Execute Sales Transfer Import
 * Merges sales records from Cashier -> Admin without duplicating transactions,
 * and assigns every imported record to activeStoreId so they appear in Sales & Reports.
 */
export async function executeSalesTransferImport(
  inspection: ZipInspection,
  targetStoreId?: string
): Promise<ImportExecutionResult> {
  const db = await openDB();
  const currentSettings = await getSettings(targetStoreId, db);
  const activeStoreId = targetStoreId || currentSettings.storeId || 'store-main';

  let transactionsAdded = 0;
  let transactionsSkipped = 0;
  let stockMovementsAdded = 0;
  let customersAdded = 0;

  const zipTxs = inspection.parsedData.transactions || [];
  const zipStockMovements = inspection.parsedData.stockMovements || [];
  const zipCustomers = inspection.parsedData.customers || [];

  // Merge Sales Transactions by unique ID & assign activeStoreId
  const localTxs = await getAllTransactions(db);
  const localTxIds = new Set(localTxs.map((t) => t.id));
  const txsToWrite: Transaction[] = [];

  zipTxs.forEach((rawTx, idx) => {
    const tx = normalizeLegacyTransaction(rawTx, idx, activeStoreId);
    if (!tx) return;
    if (!localTxIds.has(tx.id)) {
      txsToWrite.push({ ...tx, storeId: activeStoreId, syncStatus: 'synced' });
      localTxIds.add(tx.id);
    } else {
      transactionsSkipped++;
    }
  });
  transactionsAdded = await putBatchToStore(db, 'transactions', txsToWrite);

  // Merge Stock Movements by unique ID & assign activeStoreId
  const localSMs = await getAllStockMovements(db);
  const localSMIds = new Set(localSMs.map((s) => s.id));
  const smsToWrite: StockMovement[] = [];

  zipStockMovements.forEach((rawSm, idx) => {
    const sm = normalizeLegacyStockMovement(rawSm, idx, activeStoreId);
    if (!sm) return;
    if (!localSMIds.has(sm.id)) {
      smsToWrite.push({ ...sm, storeId: activeStoreId, syncStatus: 'synced' });
      localSMIds.add(sm.id);
    }
  });
  stockMovementsAdded = await putBatchToStore(db, 'stock_movements', smsToWrite);

  // Merge Customers & assign activeStoreId
  const localCusts = await getAllCustomers(db);
  const localCustIds = new Set(localCusts.map((c) => c.id));
  const custsToWrite: Customer[] = [];

  zipCustomers.forEach((rawCust, idx) => {
    const cust = normalizeLegacyCustomer(rawCust, idx, activeStoreId);
    if (!cust) return;
    if (!localCustIds.has(cust.id)) {
      custsToWrite.push({ ...cust, storeId: activeStoreId });
      localCustIds.add(cust.id);
    }
  });
  customersAdded = await putBatchToStore(db, 'customers', custsToWrite);

  return {
    success: true,
    message: `Sales Transfer imported successfully! Restored ${transactionsAdded} sales records (${transactionsSkipped} duplicates skipped) and ${stockMovementsAdded} stock movements into your active store account.`,
    summary: {
      productsAdded: 0,
      productsUpdated: 0,
      categoriesAdded: 0,
      transactionsAdded,
      transactionsSkipped,
      stockMovementsAdded,
      customersAdded,
      cashiersAdded: 0,
      imagesRestored: 0,
    },
  };
}

/**
 * Helper to write a batch of records to an IndexedDB object store and wait for tx.oncomplete
 */
function putBatchToStore(db: IDBDatabase, storeName: string, records: any[]): Promise<number> {
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(storeName) || records.length === 0) {
      resolve(0);
      return;
    }
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      let written = 0;
      for (const record of records) {
        if (!record || !record.id) continue;
        const req = store.put(record);
        req.onsuccess = () => {
          written++;
        };
      }
      tx.oncomplete = () => resolve(written);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error(`IndexedDB write aborted for ${storeName}`));
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Execute Full Restore (True Full Replace)
 * Clears existing business data, reassigns every imported record to the active store account,
 * auto-creates missing categories, deduplicates conflicting barcodes, and strictly preserves
 * receiving device's local Admin PIN, recovery keys, store account list, and login session.
 */
export async function executeFullRestore(
  inspection: ZipInspection,
  createSafetyBackup = true,
  targetStoreId?: string
): Promise<ImportExecutionResult> {
  const db = await openDB();

  if (createSafetyBackup) {
    await createPreMergeSafetySnapshot();
  }

  // Capture local settings & auth credentials for the active store BEFORE clearing business stores
  const initialSettings = await getSettings(targetStoreId, db);
  const activeStoreId = targetStoreId || initialSettings.storeId || 'store-main';
  const currentSettings = await getSettings(activeStoreId, db);

  // Clear all business data stores while keeping `settings` store (PIN, store accounts, active_session) intact
  await clearAllData(true);

  const parsed = inspection.parsedData;
  const imagesMap = parsed.imagesMap || new Map<string, Blob>();

  let categoriesAdded = 0;
  let productsAdded = 0;
  let transactionsAdded = 0;
  let customersAdded = 0;
  let cashiersAdded = 0;
  let stockMovementsAdded = 0;
  let productHistoryAdded = 0;
  let resetRequestsAdded = 0;
  let barcodesAdjusted = 0;
  let imagesRestored = 0;

  // 1. Prepare Categories (ensure any categoryId referenced by imported products exists)
  const categoryMap = new Map<string, Category>();
  if (Array.isArray(parsed.categories)) {
    parsed.categories.forEach((rawCat, idx) => {
      const normalized = normalizeLegacyCategory(rawCat, idx, activeStoreId);
      if (normalized) {
        categoryMap.set(normalized.id, normalized);
      }
    });
  }

  // 2. Prepare Products (normalize, convert images, deduplicate barcodes, assign activeStoreId)
  const usedBarcodes = new Set<string>();
  const usedProductIds = new Set<string>();
  const productsToWrite: Product[] = [];

  if (Array.isArray(parsed.products)) {
    parsed.products.forEach((rawProd, idx) => {
      const normalized = normalizeLegacyProduct(rawProd, idx, activeStoreId);
      if (!normalized) return;

      // Ensure unique product ID
      let finalId = normalized.id;
      if (usedProductIds.has(finalId)) {
        finalId = `${finalId}-${idx}`;
      }
      usedProductIds.add(finalId);

      // Ensure unique non-empty barcode to satisfy IndexedDB unique index
      let finalBarcode = (normalized.barcode || '').trim();
      if (!finalBarcode || usedBarcodes.has(finalBarcode.toLowerCase())) {
        const base = finalBarcode || `IMP-${idx + 1}`;
        let suffix = 1;
        let candidate = finalBarcode ? `${base}-${suffix}` : `2000${String(idx + 1).padStart(8, '0')}`;
        while (usedBarcodes.has(candidate.toLowerCase())) {
          suffix++;
          candidate = `${base}-${suffix}`;
        }
        finalBarcode = candidate;
        barcodesAdjusted++;
      }
      usedBarcodes.add(finalBarcode.toLowerCase());

      // Ensure product's category exists so filters never hide imported products
      if (normalized.categoryId && !categoryMap.has(normalized.categoryId)) {
        const readableName = normalized.categoryId
          .replace(/^cat[-_]/i, '')
          .replace(/[-_]/g, ' ')
          .replace(/\b\w/g, (l) => l.toUpperCase()) || 'Imported';
        categoryMap.set(normalized.categoryId, {
          id: normalized.categoryId,
          name: readableName,
          storeId: activeStoreId,
        });
      }

      // Resolve product image (ZIP imagesMap or inline base64 data URL)
      let imageValue: Blob | string | undefined = undefined;
      if (imagesMap.has(normalized.id)) {
        imageValue = imagesMap.get(normalized.id);
        imagesRestored++;
      } else if (typeof normalized.image === 'string' && imagesMap.has(normalized.image)) {
        imageValue = imagesMap.get(normalized.image);
        imagesRestored++;
      } else if (typeof normalized.image === 'string' && normalized.image.startsWith('data:')) {
        try {
          imageValue = base64ToBlob(normalized.image);
          imagesRestored++;
        } catch {
          imageValue = normalized.image;
        }
      } else if (normalized.image instanceof Blob) {
        imageValue = normalized.image;
        imagesRestored++;
      }

      productsToWrite.push({
        ...normalized,
        id: finalId,
        barcode: finalBarcode,
        image: imageValue,
        storeId: activeStoreId,
        syncStatus: 'synced',
      });
    });
  }

  // Write Categories & Products
  const categoriesToWrite = Array.from(categoryMap.values());
  categoriesAdded = await putBatchToStore(db, 'categories', categoriesToWrite);
  productsAdded = await putBatchToStore(db, 'products', productsToWrite);

  // 3. Transactions (normalize & assign activeStoreId)
  if (Array.isArray(parsed.transactions)) {
    const txsToWrite = parsed.transactions
      .map((t, idx) => normalizeLegacyTransaction(t, idx, activeStoreId))
      .filter((t): t is Transaction => t !== null)
      .map((t) => ({ ...t, storeId: activeStoreId, syncStatus: 'synced' as const }));
    transactionsAdded = await putBatchToStore(db, 'transactions', txsToWrite);
  }

  // 4. Stock Movements (normalize & assign activeStoreId)
  if (Array.isArray(parsed.stockMovements)) {
    const movementsToWrite = parsed.stockMovements
      .map((m, idx) => normalizeLegacyStockMovement(m, idx, activeStoreId))
      .filter((m): m is StockMovement => m !== null)
      .map((m) => ({ ...m, storeId: activeStoreId, syncStatus: 'synced' as const }));
    stockMovementsAdded = await putBatchToStore(db, 'stock_movements', movementsToWrite);
  }

  // 5. Customers (normalize & assign activeStoreId)
  if (Array.isArray(parsed.customers)) {
    const customersToWrite = parsed.customers
      .map((c, idx) => normalizeLegacyCustomer(c, idx, activeStoreId))
      .filter((c): c is Customer => c !== null)
      .map((c) => ({ ...c, storeId: activeStoreId }));
    customersAdded = await putBatchToStore(db, 'customers', customersToWrite);
  }

  // 6. Cashiers (normalize & assign activeStoreId)
  if (Array.isArray(parsed.cashiers)) {
    const cashiersToWrite = parsed.cashiers
      .map((c, idx) => normalizeLegacyCashier(c, idx, activeStoreId))
      .filter((c): c is Cashier => c !== null)
      .map((c) => ({ ...c, storeId: activeStoreId }));
    cashiersAdded = await putBatchToStore(db, 'cashiers', cashiersToWrite);
  }

  // 7. Product History Logs (normalize & assign activeStoreId)
  if (Array.isArray(parsed.productHistory)) {
    const historyToWrite = parsed.productHistory
      .map((h, idx) => normalizeLegacyHistory(h, idx, activeStoreId))
      .filter((h): h is any => h !== null)
      .map((h) => ({ ...h, storeId: activeStoreId }));
    productHistoryAdded = await putBatchToStore(db, 'product_history', historyToWrite);
  }

  // 8. Reset Requests (normalize & assign activeStoreId)
  if (Array.isArray(parsed.resetRequests)) {
    const requestsToWrite = parsed.resetRequests
      .map((r, idx) => normalizeLegacyResetRequest(r, idx, activeStoreId))
      .filter((r): r is any => r !== null)
      .map((r) => ({ ...r, storeId: activeStoreId }));
    resetRequestsAdded = await putBatchToStore(db, 'reset_requests', requestsToWrite);
  }

  // 9. Restore Settings while strictly preserving local activeStoreId, Admin PIN & Recovery credentials
  if (parsed.settings) {
    const safeSettingsToSave: Settings = {
      ...currentSettings,
      ...parsed.settings,
      storeId: activeStoreId,
      storeName: currentSettings.storeName || parsed.settings.storeName || 'Mini POS',
      ownerName: currentSettings.ownerName || parsed.settings.ownerName || 'Store Owner',
      adminPin: currentSettings.adminPin || '',
      adminPinHash: currentSettings.adminPinHash,
      adminPinSalt: currentSettings.adminPinSalt,
      recoveryCodeHash: currentSettings.recoveryCodeHash,
      recoveryCodeSalt: currentSettings.recoveryCodeSalt,
      recoveryCodeCreatedAt: currentSettings.recoveryCodeCreatedAt,
      recoveryToken: currentSettings.recoveryToken,
      failedRecoveryAttempts: currentSettings.failedRecoveryAttempts,
      recoveryLockoutUntil: currentSettings.recoveryLockoutUntil,
      isSetup: true,
    };
    await saveSettings(safeSettingsToSave, activeStoreId, db);
  }

  return {
    success: true,
    message: `Full restore completed! Loaded ${productsAdded} products, ${categoriesAdded} categories, ${transactionsAdded} sales records, ${customersAdded} customers, ${cashiersAdded} cashiers, ${stockMovementsAdded} stock movements, and ${productHistoryAdded} history logs into your active store account.`,
    summary: {
      productsAdded,
      productsUpdated: 0,
      categoriesAdded,
      transactionsAdded,
      transactionsSkipped: 0,
      stockMovementsAdded,
      customersAdded,
      cashiersAdded,
      productHistoryAdded,
      resetRequestsAdded,
      barcodesAdjusted,
      imagesRestored,
    },
  };
}

