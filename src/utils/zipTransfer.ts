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
  createPreMergeSafetySnapshot,
  deduplicateStoreProducts,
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
    transactionsUpdated?: number;
    stockMovementsAdded: number;
    customersAdded: number;
    customersUpdated?: number;
    cashiersAdded: number;
    cashiersUpdated?: number;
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
function belongsToStore(record: any, targetStoreId: string): boolean {
  const recStoreId = record?.storeId;
  if (recStoreId) {
    return recStoreId === targetStoreId;
  }
  return targetStoreId === 'store-main';
}

function normalizeProductNameKey(name: string | undefined): string {
  return (name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function getBaseBarcodeKey(barcode: string | undefined): string {
  return (barcode || '').trim().toLowerCase().replace(/-\d+$/, '');
}

function getRecordsFromStore(db: IDBDatabase, storeName: string): Promise<any[]> {
  return new Promise((resolve) => {
    if (!db.objectStoreNames.contains(storeName)) {
      resolve([]);
      return;
    }
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

function makeScopedId(originalId: string, activeStoreId: string): string {
  const suffix = `__${activeStoreId}`;
  return originalId.endsWith(suffix) ? originalId : `${originalId}${suffix}`;
}

function allocateUniqueId(
  preferredId: string,
  activeStoreId: string,
  otherBranchIds: Set<string>,
  usedIds: Set<string>
): string {
  if (!otherBranchIds.has(preferredId) && !usedIds.has(preferredId)) {
    usedIds.add(preferredId);
    return preferredId;
  }
  const scoped = makeScopedId(preferredId, activeStoreId);
  if (!otherBranchIds.has(scoped) && !usedIds.has(scoped)) {
    usedIds.add(scoped);
    return scoped;
  }
  let suffix = 1;
  let candidate = `${scoped}-${suffix}`;
  while (otherBranchIds.has(candidate) || usedIds.has(candidate)) {
    suffix++;
    candidate = `${scoped}-${suffix}`;
  }
  usedIds.add(candidate);
  return candidate;
}

function allocateUniqueBarcode(
  rawBarcode: string | undefined,
  usedBarcodes: Set<string>,
  fallbackIndex: number
): { barcode: string; adjusted: boolean } {
  const trimmed = (rawBarcode || '').trim();
  if (trimmed && !usedBarcodes.has(trimmed.toLowerCase())) {
    usedBarcodes.add(trimmed.toLowerCase());
    return { barcode: trimmed, adjusted: false };
  }
  const base = trimmed || `IMP-${fallbackIndex + 1}`;
  let suffix = 1;
  let candidate = trimmed ? `${base}-${suffix}` : `2000${String(fallbackIndex + 1).padStart(8, '0')}`;
  while (usedBarcodes.has(candidate.toLowerCase())) {
    suffix++;
    candidate = `${base}-${suffix}`;
  }
  usedBarcodes.add(candidate.toLowerCase());
  return { barcode: candidate, adjusted: true };
}

/**
 * Deletes ONLY records belonging to targetStoreId from business object stores.
 * Records belonging to all other store accounts/branches remain completely untouched.
 * Categories still referenced by another branch's products are also preserved.
 */
async function clearStoreData(db: IDBDatabase, targetStoreId: string): Promise<void> {
  const targetStores = [
    'products',
    'transactions',
    'stock_movements',
    'customers',
    'cashiers',
    'product_history',
    'reset_requests',
    'categories',
  ].filter((s) => db.objectStoreNames.contains(s));

  if (targetStores.length === 0) return;

  const existingProducts = await getRecordsFromStore(db, 'products');
  const otherBranchCategoryIds = new Set<string>();
  existingProducts.forEach((p: any) => {
    if (!belongsToStore(p, targetStoreId) && p?.categoryId) {
      otherBranchCategoryIds.add(p.categoryId);
    }
  });

  const storeSnapshots = new Map<string, any[]>();
  await Promise.all(
    targetStores.map(async (storeName) => {
      storeSnapshots.set(storeName, await getRecordsFromStore(db, storeName));
    })
  );

  await new Promise<void>((resolve, reject) => {
    try {
      const tx = db.transaction(targetStores, 'readwrite');
      for (const storeName of targetStores) {
        const store = tx.objectStore(storeName);
        const records = storeSnapshots.get(storeName) || [];
        for (const record of records) {
          if (!record?.id) continue;
          if (!belongsToStore(record, targetStoreId)) continue;
          if (storeName === 'categories' && otherBranchCategoryIds.has(record.id)) continue;
          store.delete(record.id);
        }
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Failed to clear active store data'));
    } catch (err) {
      reject(err);
    }
  });
}

export async function executeProductsOnlyImport(
  inspection: ZipInspection,
  targetStoreId?: string,
  overwriteStock = false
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

  // 1. Import Categories strictly scoped so other branches' categories are never overwritten
  const allExistingCats = await getRecordsFromStore(db, 'categories');
  const thisBranchCats = allExistingCats.filter((c) => belongsToStore(c, activeStoreId));
  const otherBranchCats = allExistingCats.filter((c) => !belongsToStore(c, activeStoreId));

  const thisBranchCatIds = new Set(thisBranchCats.map((c) => c.id));
  const otherBranchCatIds = new Set(otherBranchCats.map((c) => c.id));
  const categoryIdMap = new Map<string, string>();
  const catsToWrite: Category[] = [];

  zipCategories.forEach((cat, idx) => {
    const normalized = normalizeLegacyCategory(cat, idx, activeStoreId);
    if (!normalized) return;

    const scopedId = makeScopedId(normalized.id, activeStoreId);
    if (thisBranchCatIds.has(normalized.id)) {
      categoryIdMap.set(normalized.id, normalized.id);
      return;
    }
    if (thisBranchCatIds.has(scopedId)) {
      categoryIdMap.set(normalized.id, scopedId);
      return;
    }

    const finalCatId = allocateUniqueId(
      normalized.id,
      activeStoreId,
      otherBranchCatIds,
      thisBranchCatIds
    );
    categoryIdMap.set(normalized.id, finalCatId);
    catsToWrite.push({ ...normalized, id: finalCatId, storeId: activeStoreId });
  });

  // 2. Import Products with Inventory Protection + strict branch isolation + barcode deduplication
  const allLocalProducts = await getRecordsFromStore(db, 'products');
  const thisBranchProducts = allLocalProducts.filter((p) => belongsToStore(p, activeStoreId));
  const otherBranchProducts = allLocalProducts.filter((p) => !belongsToStore(p, activeStoreId));

  const thisBranchProdIdMap = new Map(thisBranchProducts.map((p) => [p.id, p as Product]));
  const thisBranchBarcodeMap = new Map(
    thisBranchProducts
      .filter((p) => p.barcode)
      .map((p) => [String(p.barcode).trim().toLowerCase(), p as Product])
  );
  const thisBranchNameMap = new Map(
    thisBranchProducts
      .filter((p) => p.name)
      .map((p) => [normalizeProductNameKey(p.name), p as Product])
  );
  const thisBranchBaseBarcodeMap = new Map(
    thisBranchProducts
      .filter((p) => p.barcode && p.name)
      .map((p) => [`${getBaseBarcodeKey(p.barcode)}|${normalizeProductNameKey(p.name)}`, p as Product])
  );
  const otherBranchProdIds = new Set(otherBranchProducts.map((p) => p.id));
  const usedThisBranchProdIds = new Set(thisBranchProducts.map((p) => p.id));
  const usedBarcodes = new Set(
    allLocalProducts.filter((p) => p.barcode).map((p) => String(p.barcode).trim().toLowerCase())
  );

  const productsToWrite: Product[] = [];

  zipProducts.forEach((rawProd, idx) => {
    const zipProd = normalizeLegacyProduct(rawProd, idx, activeStoreId);
    if (!zipProd) return;

    let finalCategoryId = zipProd.categoryId || '';
    if (finalCategoryId) {
      if (categoryIdMap.has(finalCategoryId)) {
        finalCategoryId = categoryIdMap.get(finalCategoryId)!;
      } else {
        const scopedCatId = makeScopedId(finalCategoryId, activeStoreId);
        if (thisBranchCatIds.has(finalCategoryId)) {
          categoryIdMap.set(zipProd.categoryId, finalCategoryId);
        } else if (thisBranchCatIds.has(scopedCatId)) {
          categoryIdMap.set(zipProd.categoryId, scopedCatId);
          finalCategoryId = scopedCatId;
        } else {
          const newCatId = allocateUniqueId(
            finalCategoryId,
            activeStoreId,
            otherBranchCatIds,
            thisBranchCatIds
          );
          const readableName =
            finalCategoryId
              .replace(/^cat[-_]/i, '')
              .replace(/[-_]/g, ' ')
              .replace(/\b\w/g, (l) => l.toUpperCase()) || 'Imported';
          catsToWrite.push({ id: newCatId, name: readableName, storeId: activeStoreId });
          categoryIdMap.set(zipProd.categoryId, newCatId);
          finalCategoryId = newCatId;
        }
      }
    }

    const scopedProdId = makeScopedId(zipProd.id, activeStoreId);
    const normBarcode = (zipProd.barcode || '').trim().toLowerCase();
    const normName = normalizeProductNameKey(zipProd.name);
    const baseBarcodeNameKey = normBarcode && normName ? `${getBaseBarcodeKey(normBarcode)}|${normName}` : '';
    const existingById =
      thisBranchProdIdMap.get(zipProd.id) || thisBranchProdIdMap.get(scopedProdId);
    const existingByBarcode = normBarcode ? thisBranchBarcodeMap.get(normBarcode) : undefined;
    const existingByBaseBarcode = baseBarcodeNameKey ? thisBranchBaseBarcodeMap.get(baseBarcodeNameKey) : undefined;
    const existingByName = normName ? thisBranchNameMap.get(normName) : undefined;
    const existing = existingById || existingByBarcode || existingByBaseBarcode || existingByName;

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
      const nextStock = overwriteStock ? (zipProd.stock ?? existing.stock) : existing.stock;
      const stockChanged = nextStock !== existing.stock;
      const updatedProduct: Product = {
        ...existing,
        name: zipProd.name,
        sku: zipProd.sku || existing.sku,
        barcode: existing.barcode,
        price: zipProd.price ?? existing.price,
        cost: zipProd.cost ?? existing.cost,
        categoryId: finalCategoryId || existing.categoryId,
        description: zipProd.description || existing.description,
        image: imageBlob || existing.image,
        stock: nextStock,
        storeId: activeStoreId,
        updatedAt: stockChanged ? new Date().toISOString() : (existing.updatedAt || zipProd.updatedAt),
        syncStatus: 'synced',
      };
      productsToWrite.push(updatedProduct);
      thisBranchProdIdMap.set(existing.id, updatedProduct);
      if (updatedProduct.barcode) {
        thisBranchBarcodeMap.set(updatedProduct.barcode.trim().toLowerCase(), updatedProduct);
      }
      if (updatedProduct.name) {
        thisBranchNameMap.set(normalizeProductNameKey(updatedProduct.name), updatedProduct);
      }
      productsUpdated++;
    } else {
      const finalId = allocateUniqueId(
        zipProd.id,
        activeStoreId,
        otherBranchProdIds,
        usedThisBranchProdIds
      );
      const { barcode: finalBarcode, adjusted } = allocateUniqueBarcode(
        zipProd.barcode,
        usedBarcodes,
        idx
      );
      if (adjusted) barcodesAdjusted++;

      const newProduct: Product = {
        ...zipProd,
        id: finalId,
        categoryId: finalCategoryId,
        barcode: finalBarcode,
        stock: zipProd.stock ?? 0,
        image: imageBlob,
        storeId: activeStoreId,
        createdAt: zipProd.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        syncStatus: 'synced',
      };
      productsToWrite.push(newProduct);
      thisBranchProdIdMap.set(finalId, newProduct);
      thisBranchBarcodeMap.set(finalBarcode.trim().toLowerCase(), newProduct);
      if (normName) {
        thisBranchNameMap.set(normName, newProduct);
        thisBranchBaseBarcodeMap.set(`${getBaseBarcodeKey(finalBarcode)}|${normName}`, newProduct);
      }
      productsAdded++;
    }
  });

  categoriesAdded = await putBatchToStore(db, 'categories', catsToWrite);
  await putBatchToStore(db, 'products', productsToWrite);
  await deduplicateStoreProducts(activeStoreId, db);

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
 * strictly isolated per activeStoreId so other branches' records are never overwritten or skipped.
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

  // Merge Customers first so transaction customerId references can be remapped cleanly
  const allLocalCusts = await getRecordsFromStore(db, 'customers');
  const thisBranchCustIds = new Set(
    allLocalCusts.filter((c) => belongsToStore(c, activeStoreId)).map((c) => c.id)
  );
  const otherBranchCustIds = new Set(
    allLocalCusts.filter((c) => !belongsToStore(c, activeStoreId)).map((c) => c.id)
  );
  const customerIdMap = new Map<string, string>();
  const custsToWrite: Customer[] = [];

  zipCustomers.forEach((rawCust, idx) => {
    const cust = normalizeLegacyCustomer(rawCust, idx, activeStoreId);
    if (!cust) return;
    const scopedId = makeScopedId(cust.id, activeStoreId);
    if (thisBranchCustIds.has(cust.id)) {
      customerIdMap.set(cust.id, cust.id);
      return;
    }
    if (thisBranchCustIds.has(scopedId)) {
      customerIdMap.set(cust.id, scopedId);
      return;
    }
    const finalCustId = allocateUniqueId(
      cust.id,
      activeStoreId,
      otherBranchCustIds,
      thisBranchCustIds
    );
    customerIdMap.set(cust.id, finalCustId);
    custsToWrite.push({ ...cust, id: finalCustId, storeId: activeStoreId });
  });
  customersAdded = await putBatchToStore(db, 'customers', custsToWrite);

  // Merge Sales Transactions strictly scoped to activeStoreId & deduct sold stock for new sales
  const allLocalTxs = await getRecordsFromStore(db, 'transactions');
  const thisBranchTxs = allLocalTxs.filter((t) => belongsToStore(t, activeStoreId)) as Transaction[];
  const thisBranchTxIds = new Set(thisBranchTxs.map((t) => t.id));
  const otherBranchTxIds = new Set(
    allLocalTxs.filter((t) => !belongsToStore(t, activeStoreId)).map((t) => t.id)
  );
  const thisBranchTxById = new Map(thisBranchTxs.map((t) => [t.id, t]));
  const txSignature = (t: Transaction) =>
    `${(t.receiptNo || '').trim().toLowerCase()}|${(t.date || '').slice(0, 10)}|${Number(t.total || 0).toFixed(2)}`;
  const thisBranchTxBySig = new Map(
    thisBranchTxs
      .filter((t) => t.receiptNo && t.date)
      .map((t) => [txSignature(t), t])
  );

  // Build product lookup for activeStoreId so newly merged sales deduct stock cleanly
  const allLocalProds = await getRecordsFromStore(db, 'products');
  const thisBranchProds = allLocalProds.filter((p) => belongsToStore(p, activeStoreId)) as Product[];
  const prodById = new Map(thisBranchProds.map((p) => [p.id, { ...p }]));
  const prodByName = new Map(
    thisBranchProds
      .filter((p) => p.name)
      .map((p) => [normalizeProductNameKey(p.name), prodById.get(p.id)!])
  );
  const modifiedProdIds = new Set<string>();
  const resolveLocalProduct = (item: { productId?: string; name?: string }) => {
    if (item.productId) {
      const scoped = makeScopedId(item.productId, activeStoreId);
      const found = prodById.get(item.productId) || prodById.get(scoped);
      if (found) return found;
    }
    const nKey = normalizeProductNameKey(item.name);
    return nKey ? prodByName.get(nKey) : undefined;
  };

  const txsToWrite: Transaction[] = [];

  zipTxs.forEach((rawTx, idx) => {
    const tx = normalizeLegacyTransaction(rawTx, idx, activeStoreId);
    if (!tx) return;
    const scopedId = makeScopedId(tx.id, activeStoreId);
    const existing =
      thisBranchTxById.get(tx.id) ||
      thisBranchTxById.get(scopedId) ||
      (tx.receiptNo && tx.date ? thisBranchTxBySig.get(txSignature(tx)) : undefined);

    if (existing) {
      // Never revert a refunded transaction back to completed; apply new refunds to stock
      if (existing.status !== 'refunded' && tx.status === 'refunded') {
        const refundedTx: Transaction = {
          ...existing,
          status: 'refunded',
          storeId: activeStoreId,
          syncStatus: 'synced',
        };
        txsToWrite.push(refundedTx);
        thisBranchTxById.set(existing.id, refundedTx);
        (existing.items || []).forEach((item) => {
          const prod = resolveLocalProduct(item);
          if (prod) {
            prod.stock = (prod.stock || 0) + (Number(item.quantity) || 0);
            prod.updatedAt = new Date().toISOString();
            modifiedProdIds.add(prod.id);
          }
        });
      }
      transactionsSkipped++;
      return;
    }

    const finalTxId = allocateUniqueId(tx.id, activeStoreId, otherBranchTxIds, thisBranchTxIds);
    const mappedCustomerId =
      tx.customerId && customerIdMap.has(tx.customerId)
        ? customerIdMap.get(tx.customerId)
        : tx.customerId;
    const mappedItems = (tx.items || []).map((item) => {
      const prod = resolveLocalProduct(item);
      if (prod && tx.status !== 'refunded') {
        prod.stock = Math.max(0, (prod.stock || 0) - (Number(item.quantity) || 0));
        prod.updatedAt = new Date().toISOString();
        modifiedProdIds.add(prod.id);
      }
      return prod ? { ...item, productId: prod.id } : item;
    });

    const newTx: Transaction = {
      ...tx,
      id: finalTxId,
      customerId: mappedCustomerId,
      items: mappedItems,
      storeId: activeStoreId,
      syncStatus: 'synced',
    };
    txsToWrite.push(newTx);
    thisBranchTxById.set(finalTxId, newTx);
    if (newTx.receiptNo && newTx.date) {
      thisBranchTxBySig.set(txSignature(newTx), newTx);
    }
    transactionsAdded++;
  });

  await putBatchToStore(db, 'transactions', txsToWrite);
  const productsToUpdate = Array.from(modifiedProdIds)
    .map((id) => prodById.get(id))
    .filter((p): p is Product => !!p);
  const productsUpdated = await putBatchToStore(db, 'products', productsToUpdate);

  // Merge Stock Movements strictly scoped to activeStoreId
  const allLocalSMs = await getRecordsFromStore(db, 'stock_movements');
  const thisBranchSMIds = new Set(
    allLocalSMs.filter((s) => belongsToStore(s, activeStoreId)).map((s) => s.id)
  );
  const otherBranchSMIds = new Set(
    allLocalSMs.filter((s) => !belongsToStore(s, activeStoreId)).map((s) => s.id)
  );
  const smsToWrite: StockMovement[] = [];

  zipStockMovements.forEach((rawSm, idx) => {
    const sm = normalizeLegacyStockMovement(rawSm, idx, activeStoreId);
    if (!sm) return;
    const scopedId = makeScopedId(sm.id, activeStoreId);
    if (thisBranchSMIds.has(sm.id) || thisBranchSMIds.has(scopedId)) {
      return;
    }
    const finalSMId = allocateUniqueId(sm.id, activeStoreId, otherBranchSMIds, thisBranchSMIds);
    smsToWrite.push({ ...sm, id: finalSMId, storeId: activeStoreId, syncStatus: 'synced' });
  });
  stockMovementsAdded = await putBatchToStore(db, 'stock_movements', smsToWrite);

  return {
    success: true,
    message: `Sales Transfer imported successfully! Added ${transactionsAdded} sales records (${transactionsSkipped} duplicates skipped), updated stock for ${productsUpdated} products, and restored ${stockMovementsAdded} stock movements into your active store account.`,
    summary: {
      productsAdded: 0,
      productsUpdated,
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
 * Execute Full Restore (Branch-Scoped Full Replace)
 * Replaces ONLY the active store account's records, preserving all other branches/store accounts.
 * Reassigns colliding IDs and barcodes so other branches are never overwritten or stolen.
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

  // Capture local settings & auth credentials for the active store BEFORE replacing its data
  const initialSettings = await getSettings(targetStoreId, db);
  const activeStoreId = targetStoreId || initialSettings.storeId || 'store-main';
  const currentSettings = await getSettings(activeStoreId, db);

  // Clear ONLY the active store account's records — keep all other branches & settings intact
  await clearStoreData(db, activeStoreId);

  // Snapshot remaining IDs and barcodes belonging to OTHER branches to guarantee zero collisions
  const [
    otherCats,
    otherProds,
    otherTxs,
    otherSMs,
    otherCusts,
    otherCashiers,
    otherHist,
    otherReqs,
  ] = await Promise.all([
    getRecordsFromStore(db, 'categories'),
    getRecordsFromStore(db, 'products'),
    getRecordsFromStore(db, 'transactions'),
    getRecordsFromStore(db, 'stock_movements'),
    getRecordsFromStore(db, 'customers'),
    getRecordsFromStore(db, 'cashiers'),
    getRecordsFromStore(db, 'product_history'),
    getRecordsFromStore(db, 'reset_requests'),
  ]);

  const otherCatIds = new Set(otherCats.map((r) => r.id));
  const otherProdIds = new Set(otherProds.map((r) => r.id));
  const otherTxIds = new Set(otherTxs.map((r) => r.id));
  const otherSMIds = new Set(otherSMs.map((r) => r.id));
  const otherCustIds = new Set(otherCusts.map((r) => r.id));
  const otherCashierIds = new Set(otherCashiers.map((r) => r.id));
  const otherHistIds = new Set(otherHist.map((r) => r.id));
  const otherReqIds = new Set(otherReqs.map((r) => r.id));

  const usedBarcodes = new Set<string>(
    otherProds.filter((p) => p?.barcode).map((p) => String(p.barcode).toLowerCase())
  );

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

  // 1. Prepare Categories (scope colliding IDs and track mapping)
  const usedCatIds = new Set<string>();
  const categoryIdMap = new Map<string, string>();
  const categoriesToWriteMap = new Map<string, Category>();

  if (Array.isArray(parsed.categories)) {
    parsed.categories.forEach((rawCat, idx) => {
      const normalized = normalizeLegacyCategory(rawCat, idx, activeStoreId);
      if (!normalized) return;
      const finalCatId = allocateUniqueId(normalized.id, activeStoreId, otherCatIds, usedCatIds);
      categoryIdMap.set(normalized.id, finalCatId);
      categoriesToWriteMap.set(finalCatId, {
        ...normalized,
        id: finalCatId,
        storeId: activeStoreId,
      });
    });
  }

  // 2. Prepare Products (deduplicate inside backup, scope colliding IDs, map categoryId, deduplicate barcodes)
  const usedProductIds = new Set<string>();
  const productIdMap = new Map<string, string>();
  const restoreProdByName = new Map<string, Product>();
  const restoreProdByBarcode = new Map<string, Product>();
  const productsToWriteMap = new Map<string, Product>();

  if (Array.isArray(parsed.products)) {
    parsed.products.forEach((rawProd, idx) => {
      const normalized = normalizeLegacyProduct(rawProd, idx, activeStoreId);
      if (!normalized) return;

      const normName = normalizeProductNameKey(normalized.name);
      const normBarcode = (normalized.barcode || '').trim().toLowerCase();
      const dupInBackup =
        (normBarcode ? restoreProdByBarcode.get(normBarcode) : undefined) ||
        (normName ? restoreProdByName.get(normName) : undefined);

      // Ensure product's category exists and uses the branch-scoped categoryId
      let finalCategoryId = normalized.categoryId || '';
      if (finalCategoryId) {
        if (categoryIdMap.has(finalCategoryId)) {
          finalCategoryId = categoryIdMap.get(finalCategoryId)!;
        } else {
          const newCatId = allocateUniqueId(
            finalCategoryId,
            activeStoreId,
            otherCatIds,
            usedCatIds
          );
          const readableName =
            finalCategoryId
              .replace(/^cat[-_]/i, '')
              .replace(/[-_]/g, ' ')
              .replace(/\b\w/g, (l) => l.toUpperCase()) || 'Imported';
          categoryIdMap.set(normalized.categoryId, newCatId);
          categoriesToWriteMap.set(newCatId, {
            id: newCatId,
            name: readableName,
            storeId: activeStoreId,
          });
          finalCategoryId = newCatId;
        }
      }

      // Resolve product image using ORIGINAL normalized.id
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

      if (dupInBackup) {
        productIdMap.set(normalized.id, dupInBackup.id);
        const merged: Product = {
          ...dupInBackup,
          image: dupInBackup.image || imageValue,
          description: dupInBackup.description || normalized.description,
          price: dupInBackup.price || normalized.price,
          cost: dupInBackup.cost || normalized.cost,
          stock: dupInBackup.stock || normalized.stock,
        };
        productsToWriteMap.set(dupInBackup.id, merged);
        restoreProdByBarcode.set(merged.barcode.trim().toLowerCase(), merged);
        if (normName) restoreProdByName.set(normName, merged);
        return;
      }

      const finalId = allocateUniqueId(normalized.id, activeStoreId, otherProdIds, usedProductIds);
      productIdMap.set(normalized.id, finalId);

      const { barcode: finalBarcode, adjusted } = allocateUniqueBarcode(
        normalized.barcode,
        usedBarcodes,
        idx
      );
      if (adjusted) barcodesAdjusted++;

      const prodObj: Product = {
        ...normalized,
        id: finalId,
        categoryId: finalCategoryId,
        barcode: finalBarcode,
        image: imageValue,
        storeId: activeStoreId,
        syncStatus: 'synced',
      };
      productsToWriteMap.set(finalId, prodObj);
      restoreProdByBarcode.set(finalBarcode.trim().toLowerCase(), prodObj);
      if (normName) restoreProdByName.set(normName, prodObj);
    });
  }

  // Write Categories & Products
  const categoriesToWrite = Array.from(categoriesToWriteMap.values());
  const productsToWrite = Array.from(productsToWriteMap.values());
  categoriesAdded = await putBatchToStore(db, 'categories', categoriesToWrite);
  productsAdded = await putBatchToStore(db, 'products', productsToWrite);
  await deduplicateStoreProducts(activeStoreId, db);

  // 3. Customers (prepare before transactions so customerId references remap cleanly)
  const usedCustIds = new Set<string>();
  const customerIdMap = new Map<string, string>();
  if (Array.isArray(parsed.customers)) {
    const customersToWrite = parsed.customers
      .map((c, idx) => normalizeLegacyCustomer(c, idx, activeStoreId))
      .filter((c): c is Customer => c !== null)
      .map((c) => {
        const finalCustId = allocateUniqueId(c.id, activeStoreId, otherCustIds, usedCustIds);
        customerIdMap.set(c.id, finalCustId);
        return { ...c, id: finalCustId, storeId: activeStoreId };
      });
    customersAdded = await putBatchToStore(db, 'customers', customersToWrite);
  }

  // 4. Transactions (scope colliding IDs, remap customerId and item productIds, assign activeStoreId)
  const usedTxIds = new Set<string>();
  if (Array.isArray(parsed.transactions)) {
    const txsToWrite = parsed.transactions
      .map((t, idx) => normalizeLegacyTransaction(t, idx, activeStoreId))
      .filter((t): t is Transaction => t !== null)
      .map((t) => {
        const finalTxId = allocateUniqueId(t.id, activeStoreId, otherTxIds, usedTxIds);
        const mappedCustomerId =
          t.customerId && customerIdMap.has(t.customerId)
            ? customerIdMap.get(t.customerId)
            : t.customerId;
        const mappedItems = Array.isArray(t.items)
          ? t.items.map((item) => ({
              ...item,
              productId:
                item.productId && productIdMap.has(item.productId)
                  ? productIdMap.get(item.productId)!
                  : item.productId,
            }))
          : t.items;
        return {
          ...t,
          id: finalTxId,
          customerId: mappedCustomerId,
          items: mappedItems,
          storeId: activeStoreId,
          syncStatus: 'synced' as const,
        };
      });
    transactionsAdded = await putBatchToStore(db, 'transactions', txsToWrite);
  }

  // 5. Stock Movements (scope colliding IDs, remap productId, assign activeStoreId)
  const usedSMIds = new Set<string>();
  if (Array.isArray(parsed.stockMovements)) {
    const movementsToWrite = parsed.stockMovements
      .map((m, idx) => normalizeLegacyStockMovement(m, idx, activeStoreId))
      .filter((m): m is StockMovement => m !== null)
      .map((m) => {
        const finalSMId = allocateUniqueId(m.id, activeStoreId, otherSMIds, usedSMIds);
        const mappedProductId =
          m.productId && productIdMap.has(m.productId)
            ? productIdMap.get(m.productId)!
            : m.productId;
        return {
          ...m,
          id: finalSMId,
          productId: mappedProductId,
          storeId: activeStoreId,
          syncStatus: 'synced' as const,
        };
      });
    stockMovementsAdded = await putBatchToStore(db, 'stock_movements', movementsToWrite);
  }

  // 6. Cashiers (prepare before reset_requests so cashierId references remap cleanly)
  const usedCashierIds = new Set<string>();
  const cashierIdMap = new Map<string, string>();
  if (Array.isArray(parsed.cashiers)) {
    const cashiersToWrite = parsed.cashiers
      .map((c, idx) => normalizeLegacyCashier(c, idx, activeStoreId))
      .filter((c): c is Cashier => c !== null)
      .map((c) => {
        const finalCashierId = allocateUniqueId(
          c.id,
          activeStoreId,
          otherCashierIds,
          usedCashierIds
        );
        cashierIdMap.set(c.id, finalCashierId);
        return { ...c, id: finalCashierId, storeId: activeStoreId };
      });
    cashiersAdded = await putBatchToStore(db, 'cashiers', cashiersToWrite);
  }

  // 7. Product History Logs (scope colliding IDs, remap productId, assign activeStoreId)
  const usedHistIds = new Set<string>();
  if (Array.isArray(parsed.productHistory)) {
    const historyToWrite = parsed.productHistory
      .map((h, idx) => normalizeLegacyHistory(h, idx, activeStoreId))
      .filter((h): h is any => h !== null)
      .map((h) => {
        const finalHistId = allocateUniqueId(h.id, activeStoreId, otherHistIds, usedHistIds);
        const mappedProductId =
          h.productId && productIdMap.has(h.productId)
            ? productIdMap.get(h.productId)!
            : h.productId;
        return { ...h, id: finalHistId, productId: mappedProductId, storeId: activeStoreId };
      });
    productHistoryAdded = await putBatchToStore(db, 'product_history', historyToWrite);
  }

  // 8. Reset Requests (scope colliding IDs, remap cashierId, assign activeStoreId)
  const usedReqIds = new Set<string>();
  if (Array.isArray(parsed.resetRequests)) {
    const requestsToWrite = parsed.resetRequests
      .map((r, idx) => normalizeLegacyResetRequest(r, idx, activeStoreId))
      .filter((r): r is any => r !== null)
      .map((r) => {
        const finalReqId = allocateUniqueId(r.id, activeStoreId, otherReqIds, usedReqIds);
        const mappedCashierId =
          r.cashierId && cashierIdMap.has(r.cashierId)
            ? cashierIdMap.get(r.cashierId)!
            : r.cashierId;
        return { ...r, id: finalReqId, cashierId: mappedCashierId, storeId: activeStoreId };
      });
    resetRequestsAdded = await putBatchToStore(db, 'reset_requests', requestsToWrite);
  }

  // 9. Restore Settings strictly for activeStoreId while preserving local Admin PIN & Recovery credentials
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
    message: `Full restore completed! Loaded ${productsAdded} products, ${categoriesAdded} categories, ${transactionsAdded} sales records, ${customersAdded} customers, ${cashiersAdded} cashiers, ${stockMovementsAdded} stock movements, and ${productHistoryAdded} history logs into your active store account. Other branches were preserved.`,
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

export interface FullMergeOptions {
  createSafetyBackup?: boolean;
  targetStoreId?: string;
  overwriteStock?: boolean;
}

/**
 * Execute Full Merge & Overwrite (Branch-Scoped)
 * Keeps ALL existing records in the active store (and all other branches!),
 * updates/overwrites matching records with the backup data, and adds new records
 * without wiping existing data or causing ID/barcode collisions across branches.
 */
export async function executeFullMerge(
  inspection: ZipInspection,
  options: FullMergeOptions = {}
): Promise<ImportExecutionResult> {
  const { createSafetyBackup = true, targetStoreId, overwriteStock = false } = options;
  const db = await openDB();

  if (createSafetyBackup) {
    await createPreMergeSafetySnapshot();
  }

  const initialSettings = await getSettings(targetStoreId, db);
  const activeStoreId = targetStoreId || initialSettings.storeId || 'store-main';
  const currentSettings = await getSettings(activeStoreId, db);

  const [
    allCats,
    allProds,
    allCusts,
    allTxs,
    allSMs,
    allCashiers,
    allHist,
    allReqs,
  ] = await Promise.all([
    getRecordsFromStore(db, 'categories'),
    getRecordsFromStore(db, 'products'),
    getRecordsFromStore(db, 'customers'),
    getRecordsFromStore(db, 'transactions'),
    getRecordsFromStore(db, 'stock_movements'),
    getRecordsFromStore(db, 'cashiers'),
    getRecordsFromStore(db, 'product_history'),
    getRecordsFromStore(db, 'reset_requests'),
  ]);

  const parsed = inspection.parsedData;
  const imagesMap = parsed.imagesMap || new Map<string, Blob>();

  let categoriesAdded = 0;
  let productsAdded = 0;
  let productsUpdated = 0;
  let customersAdded = 0;
  let customersUpdated = 0;
  let transactionsAdded = 0;
  let transactionsUpdated = 0;
  let stockMovementsAdded = 0;
  let cashiersAdded = 0;
  let cashiersUpdated = 0;
  let productHistoryAdded = 0;
  let resetRequestsAdded = 0;
  let barcodesAdjusted = 0;
  let imagesRestored = 0;

  // 1. Categories — match by id, scoped id, or case-insensitive name within activeStoreId
  const thisBranchCats = allCats.filter((c) => belongsToStore(c, activeStoreId)) as Category[];
  const otherBranchCatIds = new Set(
    allCats.filter((c) => !belongsToStore(c, activeStoreId)).map((c) => c.id)
  );
  const thisBranchCatById = new Map(thisBranchCats.map((c) => [c.id, c]));
  const thisBranchCatByName = new Map(
    thisBranchCats
      .filter((c) => c.name)
      .map((c) => [c.name.trim().toLowerCase(), c])
  );
  const usedThisBranchCatIds = new Set(thisBranchCats.map((c) => c.id));
  const categoryIdMap = new Map<string, string>();
  const categoriesToWrite: Category[] = [];

  if (Array.isArray(parsed.categories)) {
    parsed.categories.forEach((rawCat, idx) => {
      const normalized = normalizeLegacyCategory(rawCat, idx, activeStoreId);
      if (!normalized) return;

      const scopedId = makeScopedId(normalized.id, activeStoreId);
      const existing =
        thisBranchCatById.get(normalized.id) ||
        thisBranchCatById.get(scopedId) ||
        (normalized.name ? thisBranchCatByName.get(normalized.name.trim().toLowerCase()) : undefined);

      if (existing) {
        categoryIdMap.set(normalized.id, existing.id);
        const mergedCat: Category = {
          ...existing,
          ...normalized,
          id: existing.id,
          storeId: activeStoreId,
        };
        categoriesToWrite.push(mergedCat);
        thisBranchCatById.set(existing.id, mergedCat);
      } else {
        const finalCatId = allocateUniqueId(
          normalized.id,
          activeStoreId,
          otherBranchCatIds,
          usedThisBranchCatIds
        );
        const newCat: Category = { ...normalized, id: finalCatId, storeId: activeStoreId };
        categoryIdMap.set(normalized.id, finalCatId);
        categoriesToWrite.push(newCat);
        thisBranchCatById.set(finalCatId, newCat);
        if (newCat.name) {
          thisBranchCatByName.set(newCat.name.trim().toLowerCase(), newCat);
        }
        categoriesAdded++;
      }
    });
  }

  // 2. Products — merge/overwrite matching products in activeStoreId, add new ones, preserve all others
  // Deduplicate existing local products first so matching and stock reconciliation target a single stable ID
  await deduplicateStoreProducts(activeStoreId, db);
  const cleanAllProds = await getRecordsFromStore(db, 'products');

  const thisBranchProds = cleanAllProds.filter((p) => belongsToStore(p, activeStoreId)) as Product[];
  const otherBranchProdIds = new Set(
    cleanAllProds.filter((p) => !belongsToStore(p, activeStoreId)).map((p) => p.id)
  );
  const thisBranchProdById = new Map(thisBranchProds.map((p) => [p.id, p]));
  const thisBranchProdByBarcode = new Map(
    thisBranchProds
      .filter((p) => p.barcode)
      .map((p) => [String(p.barcode).trim().toLowerCase(), p])
  );
  const thisBranchProdByName = new Map(
    thisBranchProds
      .filter((p) => p.name)
      .map((p) => [normalizeProductNameKey(p.name), p])
  );
  const thisBranchProdByBaseBarcode = new Map(
    thisBranchProds
      .filter((p) => p.barcode && p.name)
      .map((p) => [`${getBaseBarcodeKey(p.barcode)}|${normalizeProductNameKey(p.name)}`, p])
  );
  const preExistingLocalProdIds = new Set(thisBranchProds.map((p) => p.id));
  const usedThisBranchProdIds = new Set(thisBranchProds.map((p) => p.id));
  const usedBarcodes = new Set(
    cleanAllProds.filter((p) => p?.barcode).map((p) => String(p.barcode).trim().toLowerCase())
  );
  const productIdMap = new Map<string, string>();
  const productsToWrite: Product[] = [];

  interface StockReconcileCandidate {
    localProdId: string;
    nameKey: string;
    barcodeKey: string;
    localStock: number;
    localTime: number;
    incomingStock: number;
    incomingTime: number;
    incomingHasRealTime: boolean;
    incomingOnlySalesQty: number;
    localOnlySalesQty: number;
    newRefundQty: number;
    localRefundedInBackupQty: number;
  }
  const reconcileByLocalId = new Map<string, StockReconcileCandidate>();
  const reconcileByName = new Map<string, StockReconcileCandidate>();

  if (Array.isArray(parsed.products)) {
    parsed.products.forEach((rawProd, idx) => {
      const normalized = normalizeLegacyProduct(rawProd, idx, activeStoreId);
      if (!normalized) return;

      let finalCategoryId = normalized.categoryId || '';
      if (finalCategoryId) {
        if (categoryIdMap.has(finalCategoryId)) {
          finalCategoryId = categoryIdMap.get(finalCategoryId)!;
        } else {
          const scopedCatId = makeScopedId(finalCategoryId, activeStoreId);
          const existingCat =
            thisBranchCatById.get(finalCategoryId) || thisBranchCatById.get(scopedCatId);
          if (existingCat) {
            categoryIdMap.set(normalized.categoryId, existingCat.id);
            finalCategoryId = existingCat.id;
          } else {
            const newCatId = allocateUniqueId(
              finalCategoryId,
              activeStoreId,
              otherBranchCatIds,
              usedThisBranchCatIds
            );
            const readableName =
              finalCategoryId
                .replace(/^cat[-_]/i, '')
                .replace(/[-_]/g, ' ')
                .replace(/\b\w/g, (l) => l.toUpperCase()) || 'Imported';
            const autoCat: Category = { id: newCatId, name: readableName, storeId: activeStoreId };
            categoriesToWrite.push(autoCat);
            thisBranchCatById.set(newCatId, autoCat);
            thisBranchCatByName.set(readableName.toLowerCase(), autoCat);
            categoryIdMap.set(normalized.categoryId, newCatId);
            finalCategoryId = newCatId;
            categoriesAdded++;
          }
        }
      }

      const scopedProdId = makeScopedId(normalized.id, activeStoreId);
      const normBarcode = (normalized.barcode || '').trim().toLowerCase();
      const normName = normalizeProductNameKey(normalized.name);
      const baseBarcodeNameKey = normBarcode && normName ? `${getBaseBarcodeKey(normBarcode)}|${normName}` : '';
      const existingById =
        thisBranchProdById.get(normalized.id) || thisBranchProdById.get(scopedProdId);
      const existingByBarcode = normBarcode
        ? thisBranchProdByBarcode.get(normBarcode)
        : undefined;
      const existingByBaseBarcode = baseBarcodeNameKey
        ? thisBranchProdByBaseBarcode.get(baseBarcodeNameKey)
        : undefined;
      const existingByName = normName
        ? thisBranchProdByName.get(normName)
        : undefined;
      const existing = existingById || existingByBarcode || existingByBaseBarcode || existingByName;

      // Resolve product image using ORIGINAL normalized.id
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
      } else if (existing?.image) {
        imageValue = existing.image;
      }

      if (existing) {
        const rawUpdatedAt = rawProd?.updatedAt || (rawProd as { updated_at?: string })?.updated_at;
        const incomingHasRealTime = Boolean(rawUpdatedAt);
        const incomingTime = incomingHasRealTime ? (Date.parse(String(rawUpdatedAt)) || 0) : 0;
        const localTime = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
        const existingNormName = normalizeProductNameKey(existing.name || normalized.name);
        const existingNormBarcode = (existing.barcode || normalized.barcode || '').trim().toLowerCase();

        // Keep original pre-merge local baseline for Step 4b reconciliation (preserve if same product appears twice in backup)
        const prevCand = reconcileByLocalId.get(existing.id);
        const cand: StockReconcileCandidate = prevCand
          ? {
              ...prevCand,
              incomingStock: normalized.stock ?? prevCand.incomingStock,
              incomingTime: Math.max(prevCand.incomingTime, incomingTime),
              incomingHasRealTime: prevCand.incomingHasRealTime || incomingHasRealTime,
            }
          : {
              localProdId: existing.id,
              nameKey: existingNormName,
              barcodeKey: existingNormBarcode,
              localStock: Math.max(0, Number(existing.stock) || 0),
              localTime,
              incomingStock: Math.max(0, Number(normalized.stock ?? existing.stock) || 0),
              incomingTime,
              incomingHasRealTime,
              incomingOnlySalesQty: 0,
              localOnlySalesQty: 0,
              newRefundQty: 0,
              localRefundedInBackupQty: 0,
            };
        reconcileByLocalId.set(existing.id, cand);
        if (existingNormName) reconcileByName.set(existingNormName, cand);
        if (normName) reconcileByName.set(normName, cand);

        const mergedProduct: Product = {
          ...existing,
          ...normalized,
          id: existing.id,
          sku: normalized.sku || existing.sku,
          barcode: existing.barcode,
          categoryId: finalCategoryId || existing.categoryId,
          description: normalized.description || existing.description,
          image: imageValue || existing.image,
          // Final stock & updatedAt are reconciled accurately in Step 4b after transactions & restocks are matched
          stock: existing.stock,
          storeId: activeStoreId,
          updatedAt:
            incomingHasRealTime && incomingTime > localTime
              ? normalized.updatedAt
              : (existing.updatedAt || normalized.updatedAt),
          syncStatus: 'synced',
        };
        productsToWrite.push(mergedProduct);
        thisBranchProdById.set(existing.id, mergedProduct);
        if (mergedProduct.barcode) {
          thisBranchProdByBarcode.set(mergedProduct.barcode.trim().toLowerCase(), mergedProduct);
        }
        if (mergedProduct.name) {
          thisBranchProdByName.set(normalizeProductNameKey(mergedProduct.name), mergedProduct);
        }
        productIdMap.set(normalized.id, existing.id);
        productsUpdated++;
      } else {
        const finalId = allocateUniqueId(
          normalized.id,
          activeStoreId,
          otherBranchProdIds,
          usedThisBranchProdIds
        );
        const { barcode: finalBarcode, adjusted } = allocateUniqueBarcode(
          normalized.barcode,
          usedBarcodes,
          idx
        );
        if (adjusted) barcodesAdjusted++;

        const newProduct: Product = {
          ...normalized,
          id: finalId,
          categoryId: finalCategoryId,
          barcode: finalBarcode,
          image: imageValue,
          storeId: activeStoreId,
          createdAt: normalized.createdAt || new Date().toISOString(),
          updatedAt: normalized.updatedAt || new Date().toISOString(),
          syncStatus: 'synced',
        };
        productsToWrite.push(newProduct);
        thisBranchProdById.set(finalId, newProduct);
        thisBranchProdByBarcode.set(finalBarcode.trim().toLowerCase(), newProduct);
        if (normName) {
          thisBranchProdByName.set(normName, newProduct);
          thisBranchProdByBaseBarcode.set(`${getBaseBarcodeKey(finalBarcode)}|${normName}`, newProduct);
        }
        productIdMap.set(normalized.id, finalId);
        productsAdded++;
      }
    });
  }

  await putBatchToStore(db, 'categories', categoriesToWrite);
  await putBatchToStore(db, 'products', productsToWrite);
  await deduplicateStoreProducts(activeStoreId, db);

  // 3. Customers — merge by id, scoped id, or non-empty contact
  const thisBranchCusts = allCusts.filter((c) => belongsToStore(c, activeStoreId)) as Customer[];
  const otherBranchCustIds = new Set(
    allCusts.filter((c) => !belongsToStore(c, activeStoreId)).map((c) => c.id)
  );
  const thisBranchCustById = new Map(thisBranchCusts.map((c) => [c.id, c]));
  const thisBranchCustByContact = new Map(
    thisBranchCusts
      .filter((c) => c.contact && c.contact.trim().length > 0)
      .map((c) => [c.contact.trim().toLowerCase(), c])
  );
  const usedThisBranchCustIds = new Set(thisBranchCusts.map((c) => c.id));
  const customerIdMap = new Map<string, string>();
  const custsToWrite: Customer[] = [];

  if (Array.isArray(parsed.customers)) {
    parsed.customers.forEach((rawCust, idx) => {
      const cust = normalizeLegacyCustomer(rawCust, idx, activeStoreId);
      if (!cust) return;
      const scopedId = makeScopedId(cust.id, activeStoreId);
      const existing =
        thisBranchCustById.get(cust.id) ||
        thisBranchCustById.get(scopedId) ||
        (cust.contact && cust.contact.trim().length > 0
          ? thisBranchCustByContact.get(cust.contact.trim().toLowerCase())
          : undefined);

      if (existing) {
        const mergedCust: Customer = {
          ...existing,
          ...cust,
          id: existing.id,
          storeId: activeStoreId,
        };
        custsToWrite.push(mergedCust);
        thisBranchCustById.set(existing.id, mergedCust);
        customerIdMap.set(cust.id, existing.id);
        customersUpdated++;
      } else {
        const finalCustId = allocateUniqueId(
          cust.id,
          activeStoreId,
          otherBranchCustIds,
          usedThisBranchCustIds
        );
        const newCust: Customer = { ...cust, id: finalCustId, storeId: activeStoreId };
        custsToWrite.push(newCust);
        thisBranchCustById.set(finalCustId, newCust);
        if (newCust.contact && newCust.contact.trim().length > 0) {
          thisBranchCustByContact.set(newCust.contact.trim().toLowerCase(), newCust);
        }
        customerIdMap.set(cust.id, finalCustId);
        customersAdded++;
      }
    });
  }
  await putBatchToStore(db, 'customers', custsToWrite);

  // 4. Transactions — merge/overwrite matching transactions (protecting refunded status) & sync stock deductions
  const thisBranchTxs = allTxs.filter((t) => belongsToStore(t, activeStoreId)) as Transaction[];
  const otherBranchTxIds = new Set(
    allTxs.filter((t) => !belongsToStore(t, activeStoreId)).map((t) => t.id)
  );
  const thisBranchTxById = new Map(thisBranchTxs.map((t) => [t.id, t]));
  const txSignature = (t: Transaction) =>
    `${(t.receiptNo || '').trim().toLowerCase()}|${(t.date || '').slice(0, 10)}|${Number(t.total || 0).toFixed(2)}`;
  const thisBranchTxBySig = new Map(
    thisBranchTxs
      .filter((t) => t.receiptNo && t.date)
      .map((t) => [txSignature(t), t])
  );
  const usedThisBranchTxIds = new Set(thisBranchTxs.map((t) => t.id));
  const matchedLocalTxIds = new Set<string>();
  const orphanAdjustments: Array<{ productId?: string; name?: string; delta: number }> = [];
  const txsToWrite: Transaction[] = [];

  const findReconcileCandidate = (productId?: string, name?: string): StockReconcileCandidate | undefined => {
    if (productId) {
      const mapped = productIdMap.get(productId) || productId;
      const scoped = makeScopedId(productId, activeStoreId);
      const found =
        reconcileByLocalId.get(mapped) ||
        reconcileByLocalId.get(productId) ||
        reconcileByLocalId.get(scoped);
      if (found) return found;
    }
    const nKey = normalizeProductNameKey(name);
    return nKey ? reconcileByName.get(nKey) : undefined;
  };

  if (Array.isArray(parsed.transactions)) {
    parsed.transactions.forEach((rawTx, idx) => {
      const tx = normalizeLegacyTransaction(rawTx, idx, activeStoreId);
      if (!tx) return;
      const scopedId = makeScopedId(tx.id, activeStoreId);
      const existing =
        thisBranchTxById.get(tx.id) ||
        thisBranchTxById.get(scopedId) ||
        (tx.receiptNo && tx.date ? thisBranchTxBySig.get(txSignature(tx)) : undefined);

      const mappedCustomerId =
        tx.customerId && customerIdMap.has(tx.customerId)
          ? customerIdMap.get(tx.customerId)
          : tx.customerId;
      const mappedItems = Array.isArray(tx.items)
        ? tx.items.map((item) => ({
            ...item,
            productId:
              item.productId && productIdMap.has(item.productId)
                ? productIdMap.get(item.productId)!
                : item.productId,
          }))
        : tx.items;

      if (existing) {
        matchedLocalTxIds.add(existing.id);
        // Never resurrect a refunded transaction back to completed when merging an older backup
        const finalStatus: 'completed' | 'refunded' =
          existing.status === 'refunded' || tx.status === 'refunded' ? 'refunded' : 'completed';

        if (existing.status !== 'refunded' && tx.status === 'refunded') {
          (mappedItems || []).forEach((item) => {
            const qty = Number(item.quantity) || 0;
            if (!qty) return;
            const cand = findReconcileCandidate(item.productId, item.name);
            if (cand) {
              cand.newRefundQty += qty;
            } else {
              orphanAdjustments.push({ productId: item.productId, name: item.name, delta: qty });
            }
          });
        } else if (existing.status === 'refunded' && tx.status !== 'refunded') {
          // Local already refunded this sale that is still completed in the backup
          (mappedItems || []).forEach((item) => {
            const qty = Number(item.quantity) || 0;
            if (!qty) return;
            const cand = findReconcileCandidate(item.productId, item.name);
            if (cand) {
              cand.localRefundedInBackupQty += qty;
            }
          });
        }

        const mergedTx: Transaction = {
          ...existing,
          ...tx,
          id: existing.id,
          status: finalStatus,
          customerId: mappedCustomerId,
          items: mappedItems,
          storeId: activeStoreId,
          syncStatus: 'synced',
        };
        txsToWrite.push(mergedTx);
        thisBranchTxById.set(existing.id, mergedTx);
        transactionsUpdated++;
      } else {
        const finalTxId = allocateUniqueId(
          tx.id,
          activeStoreId,
          otherBranchTxIds,
          usedThisBranchTxIds
        );
        const newTx: Transaction = {
          ...tx,
          id: finalTxId,
          customerId: mappedCustomerId,
          items: mappedItems,
          storeId: activeStoreId,
          syncStatus: 'synced',
        };
        txsToWrite.push(newTx);
        thisBranchTxById.set(finalTxId, newTx);
        if (newTx.receiptNo && newTx.date) {
          thisBranchTxBySig.set(txSignature(newTx), newTx);
        }

        if (newTx.status !== 'refunded') {
          (mappedItems || []).forEach((item) => {
            const qty = Number(item.quantity) || 0;
            if (!qty) return;
            const cand = findReconcileCandidate(item.productId, item.name);
            if (cand) {
              cand.incomingOnlySalesQty += qty;
            } else {
              orphanAdjustments.push({ productId: item.productId, name: item.name, delta: -qty });
            }
          });
        }
        transactionsAdded++;
      }
    });
  }

  // Track local-only completed sales missing from the incoming backup so they are never lost
  thisBranchTxs.forEach((localTx) => {
    if (matchedLocalTxIds.has(localTx.id) || localTx.status === 'refunded') return;
    (localTx.items || []).forEach((item) => {
      const qty = Number(item.quantity) || 0;
      if (!qty) return;
      const cand = findReconcileCandidate(item.productId, item.name);
      if (cand) {
        cand.localOnlySalesQty += qty;
      }
    });
  });

  await putBatchToStore(db, 'transactions', txsToWrite);

  // Detect local-only restocks / positive manual adjustments so we protect genuine local stock increases
  const localRestockProdIds = new Set<string>();
  const localRestockProdNames = new Set<string>();
  const incomingSMIdSet = new Set<string>();
  const incomingSMSigSet = new Set<string>();
  if (Array.isArray(parsed.stockMovements)) {
    parsed.stockMovements.forEach((rawSm, idx) => {
      const sm = normalizeLegacyStockMovement(rawSm, idx, activeStoreId);
      if (!sm) return;
      incomingSMIdSet.add(sm.id);
      incomingSMIdSet.add(makeScopedId(sm.id, activeStoreId));
      incomingSMSigSet.add(
        `${normalizeProductNameKey(sm.productName)}|${(sm.timestamp || '').slice(0, 19)}|${sm.quantityChange}|${sm.type}`
      );
    });
  }
  allSMs
    .filter((s) => belongsToStore(s, activeStoreId))
    .forEach((sm: StockMovement) => {
      const sig = `${normalizeProductNameKey(sm.productName)}|${(sm.timestamp || '').slice(0, 19)}|${sm.quantityChange}|${sm.type}`;
      if (incomingSMIdSet.has(sm.id) || incomingSMSigSet.has(sig)) return;
      if (
        (Number(sm.quantityChange) || 0) > 0 &&
        (sm.type === 'restock' || sm.type === 'adjustment')
      ) {
        if (sm.productId) localRestockProdIds.add(sm.productId);
        if (sm.productName) localRestockProdNames.add(normalizeProductNameKey(sm.productName));
      }
    });

  const incomingHistIdSet = new Set<string>();
  if (Array.isArray(parsed.productHistory)) {
    parsed.productHistory.forEach((rawH, idx) => {
      const h = normalizeLegacyHistory(rawH, idx, activeStoreId);
      if (!h) return;
      incomingHistIdSet.add(h.id);
      incomingHistIdSet.add(makeScopedId(h.id, activeStoreId));
    });
  }
  allHist
    .filter((h) => belongsToStore(h, activeStoreId))
    .forEach((h: any) => {
      if (incomingHistIdSet.has(h.id)) return;
      if (h.action === 'restock') {
        if (h.productId) localRestockProdIds.add(h.productId);
        if (h.productName) localRestockProdNames.add(normalizeProductNameKey(h.productName));
      }
    });

  // Step 4b: Reconcile product stock cleanly (never double-deduct, never ignore newer/lower backup stock)
  let stockAdjustedCount = 0;
  if (reconcileByLocalId.size > 0 || orphanAdjustments.length > 0) {
    const latestAllProds = await getRecordsFromStore(db, 'products');
    const latestBranchProds = latestAllProds.filter((p) =>
      belongsToStore(p, activeStoreId)
    ) as Product[];
    const latestById = new Map(latestBranchProds.map((p) => [p.id, { ...p }]));
    const latestByBarcode = new Map(
      latestBranchProds
        .filter((p) => p.barcode)
        .map((p) => [String(p.barcode).trim().toLowerCase(), latestById.get(p.id)!])
    );
    const latestByName = new Map(
      latestBranchProds
        .filter((p) => p.name)
        .map((p) => [normalizeProductNameKey(p.name), latestById.get(p.id)!])
    );
    const adjustedProdIds = new Set<string>();

    // 1. Reconcile matched products using both transaction-adjusted baselines
    reconcileByLocalId.forEach((cand) => {
      const targetProd =
        latestById.get(cand.localProdId) ||
        (cand.barcodeKey ? latestByBarcode.get(cand.barcodeKey) : undefined) ||
        (cand.nameKey ? latestByName.get(cand.nameKey) : undefined);
      if (!targetProd) return;

      const fromLocal = Math.max(0, cand.localStock - cand.incomingOnlySalesQty + cand.newRefundQty);
      const fromIncoming = Math.max(
        0,
        cand.incomingStock - cand.localOnlySalesQty + cand.localRefundedInBackupQty
      );
      const hasLocalOnlyRestock =
        localRestockProdIds.has(cand.localProdId) ||
        localRestockProdIds.has(targetProd.id) ||
        (cand.nameKey ? localRestockProdNames.has(cand.nameKey) : false);

      let finalStock: number;
      if (overwriteStock) {
        finalStock = fromIncoming;
      } else if (fromLocal === fromIncoming) {
        finalStock = fromLocal;
      } else if (cand.incomingHasRealTime && cand.incomingTime > cand.localTime && !hasLocalOnlyRestock) {
        finalStock = fromIncoming;
      } else if (fromIncoming < fromLocal && !hasLocalOnlyRestock) {
        // Handles stale local timestamps (e.g. previous import bumped updatedAt) and missing legacy timestamps
        finalStock = fromIncoming;
      } else {
        finalStock = fromLocal;
      }

      if (finalStock !== targetProd.stock) {
        targetProd.stock = finalStock;
        targetProd.updatedAt = new Date().toISOString();
        adjustedProdIds.add(targetProd.id);
      }
    });

    // 2. Apply incoming-only sales/refunds for pre-existing local products absent from parsed.products
    orphanAdjustments.forEach((adj) => {
      if (!adj.delta) return;
      let targetProd: Product | undefined;
      if (adj.productId) {
        targetProd =
          latestById.get(adj.productId) ||
          latestById.get(makeScopedId(adj.productId, activeStoreId));
      }
      if (!targetProd && adj.name) {
        targetProd = latestByName.get(normalizeProductNameKey(adj.name));
      }
      if (!targetProd || !preExistingLocalProdIds.has(targetProd.id)) return;
      targetProd.stock = Math.max(0, (targetProd.stock || 0) + adj.delta);
      targetProd.updatedAt = new Date().toISOString();
      adjustedProdIds.add(targetProd.id);
    });

    const prodsToSave = Array.from(adjustedProdIds)
      .map((id) => latestById.get(id))
      .filter((p): p is Product => !!p);
    stockAdjustedCount = await putBatchToStore(db, 'products', prodsToSave);
  }

  // 5. Stock Movements — merge by id/scoped id
  const thisBranchSMs = allSMs.filter((s) => belongsToStore(s, activeStoreId)) as StockMovement[];
  const otherBranchSMIds = new Set(
    allSMs.filter((s) => !belongsToStore(s, activeStoreId)).map((s) => s.id)
  );
  const thisBranchSMById = new Map(thisBranchSMs.map((s) => [s.id, s]));
  const usedThisBranchSMIds = new Set(thisBranchSMs.map((s) => s.id));
  const smsToWrite: StockMovement[] = [];

  if (Array.isArray(parsed.stockMovements)) {
    parsed.stockMovements.forEach((rawSm, idx) => {
      const sm = normalizeLegacyStockMovement(rawSm, idx, activeStoreId);
      if (!sm) return;
      const scopedId = makeScopedId(sm.id, activeStoreId);
      const existing = thisBranchSMById.get(sm.id) || thisBranchSMById.get(scopedId);
      const mappedProductId =
        sm.productId && productIdMap.has(sm.productId)
          ? productIdMap.get(sm.productId)!
          : sm.productId;

      if (existing) {
        smsToWrite.push({
          ...existing,
          ...sm,
          id: existing.id,
          productId: mappedProductId,
          storeId: activeStoreId,
          syncStatus: 'synced',
        });
      } else {
        const finalSMId = allocateUniqueId(
          sm.id,
          activeStoreId,
          otherBranchSMIds,
          usedThisBranchSMIds
        );
        smsToWrite.push({
          ...sm,
          id: finalSMId,
          productId: mappedProductId,
          storeId: activeStoreId,
          syncStatus: 'synced',
        });
        stockMovementsAdded++;
      }
    });
  }
  await putBatchToStore(db, 'stock_movements', smsToWrite);

  // 6. Cashiers — merge by id, scoped id, or case-insensitive name
  const thisBranchCashiers = allCashiers.filter((c) => belongsToStore(c, activeStoreId)) as Cashier[];
  const otherBranchCashierIds = new Set(
    allCashiers.filter((c) => !belongsToStore(c, activeStoreId)).map((c) => c.id)
  );
  const thisBranchCashierById = new Map(thisBranchCashiers.map((c) => [c.id, c]));
  const thisBranchCashierByName = new Map(
    thisBranchCashiers
      .filter((c) => c.name)
      .map((c) => [c.name.trim().toLowerCase(), c])
  );
  const usedThisBranchCashierIds = new Set(thisBranchCashiers.map((c) => c.id));
  const cashierIdMap = new Map<string, string>();
  const cashiersToWrite: Cashier[] = [];

  if (Array.isArray(parsed.cashiers)) {
    parsed.cashiers.forEach((rawCashier, idx) => {
      const c = normalizeLegacyCashier(rawCashier, idx, activeStoreId);
      if (!c) return;
      const scopedId = makeScopedId(c.id, activeStoreId);
      const existing =
        thisBranchCashierById.get(c.id) ||
        thisBranchCashierById.get(scopedId) ||
        (c.name ? thisBranchCashierByName.get(c.name.trim().toLowerCase()) : undefined);

      if (existing) {
        const mergedCashier: Cashier = {
          ...existing,
          ...c,
          id: existing.id,
          storeId: activeStoreId,
        };
        cashiersToWrite.push(mergedCashier);
        thisBranchCashierById.set(existing.id, mergedCashier);
        cashierIdMap.set(c.id, existing.id);
        cashiersUpdated++;
      } else {
        const finalCashierId = allocateUniqueId(
          c.id,
          activeStoreId,
          otherBranchCashierIds,
          usedThisBranchCashierIds
        );
        const newCashier: Cashier = { ...c, id: finalCashierId, storeId: activeStoreId };
        cashiersToWrite.push(newCashier);
        thisBranchCashierById.set(finalCashierId, newCashier);
        if (newCashier.name) {
          thisBranchCashierByName.set(newCashier.name.trim().toLowerCase(), newCashier);
        }
        cashierIdMap.set(c.id, finalCashierId);
        cashiersAdded++;
      }
    });
  }
  await putBatchToStore(db, 'cashiers', cashiersToWrite);

  // 7. Product History Logs — merge by id/scoped id
  const thisBranchHist = allHist.filter((h) => belongsToStore(h, activeStoreId));
  const otherBranchHistIds = new Set(
    allHist.filter((h) => !belongsToStore(h, activeStoreId)).map((h) => h.id)
  );
  const thisBranchHistById = new Map(thisBranchHist.map((h) => [h.id, h]));
  const usedThisBranchHistIds = new Set(thisBranchHist.map((h) => h.id));
  const histToWrite: any[] = [];

  if (Array.isArray(parsed.productHistory)) {
    parsed.productHistory.forEach((rawH, idx) => {
      const h = normalizeLegacyHistory(rawH, idx, activeStoreId);
      if (!h) return;
      const scopedId = makeScopedId(h.id, activeStoreId);
      const existing = thisBranchHistById.get(h.id) || thisBranchHistById.get(scopedId);
      const mappedProductId =
        h.productId && productIdMap.has(h.productId)
          ? productIdMap.get(h.productId)!
          : h.productId;

      if (existing) {
        histToWrite.push({
          ...existing,
          ...h,
          id: existing.id,
          productId: mappedProductId,
          storeId: activeStoreId,
        });
      } else {
        const finalHistId = allocateUniqueId(
          h.id,
          activeStoreId,
          otherBranchHistIds,
          usedThisBranchHistIds
        );
        histToWrite.push({
          ...h,
          id: finalHistId,
          productId: mappedProductId,
          storeId: activeStoreId,
        });
        productHistoryAdded++;
      }
    });
  }
  await putBatchToStore(db, 'product_history', histToWrite);

  // 8. Reset Requests — merge by id/scoped id
  const thisBranchReqs = allReqs.filter((r) => belongsToStore(r, activeStoreId));
  const otherBranchReqIds = new Set(
    allReqs.filter((r) => !belongsToStore(r, activeStoreId)).map((r) => r.id)
  );
  const thisBranchReqById = new Map(thisBranchReqs.map((r) => [r.id, r]));
  const usedThisBranchReqIds = new Set(thisBranchReqs.map((r) => r.id));
  const reqsToWrite: any[] = [];

  if (Array.isArray(parsed.resetRequests)) {
    parsed.resetRequests.forEach((rawR, idx) => {
      const r = normalizeLegacyResetRequest(rawR, idx, activeStoreId);
      if (!r) return;
      const scopedId = makeScopedId(r.id, activeStoreId);
      const existing = thisBranchReqById.get(r.id) || thisBranchReqById.get(scopedId);
      const mappedCashierId =
        r.cashierId && cashierIdMap.has(r.cashierId)
          ? cashierIdMap.get(r.cashierId)!
          : r.cashierId;

      if (existing) {
        reqsToWrite.push({
          ...existing,
          ...r,
          id: existing.id,
          cashierId: mappedCashierId,
          storeId: activeStoreId,
        });
      } else {
        const finalReqId = allocateUniqueId(
          r.id,
          activeStoreId,
          otherBranchReqIds,
          usedThisBranchReqIds
        );
        reqsToWrite.push({
          ...r,
          id: finalReqId,
          cashierId: mappedCashierId,
          storeId: activeStoreId,
        });
        resetRequestsAdded++;
      }
    });
  }
  await putBatchToStore(db, 'reset_requests', reqsToWrite);

  // 9. Settings — keep local auth, PIN, recovery keys, store identity, and existing settings intact
  if (parsed.settings) {
    const mergedSettings: Settings = {
      ...parsed.settings,
      ...currentSettings,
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
    await saveSettings(mergedSettings, activeStoreId, db);
  }

  return {
    success: true,
    message: `Merge & Overwrite completed! Added ${productsAdded} new & updated ${productsUpdated} products (${stockAdjustedCount} stock counts adjusted from sales/refunds), added ${transactionsAdded} new & updated ${transactionsUpdated} sales records, added ${customersAdded} new & updated ${customersUpdated} customers, added ${cashiersAdded} new & updated ${cashiersUpdated} cashiers, and added ${stockMovementsAdded} stock movements. Existing records and other branches were kept safely.`,
    summary: {
      productsAdded,
      productsUpdated,
      categoriesAdded,
      transactionsAdded,
      transactionsSkipped: transactionsUpdated,
      transactionsUpdated,
      stockMovementsAdded,
      customersAdded,
      customersUpdated,
      cashiersAdded,
      cashiersUpdated,
      productHistoryAdded,
      resetRequestsAdded,
      barcodesAdjusted,
      imagesRestored,
    },
  };
}
