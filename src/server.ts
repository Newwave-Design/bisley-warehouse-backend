/**
 * Warehouse Management System - Server
 * Bisley Shop Warehouse Backend
 */

import 'dotenv/config';
import { loadTracking, replyToTracking, trackingPage } from './lib/mp-tracking.js';
import { answerRun, showRun } from './lib/van-driver.js';
import { answerDateRequest, chaseMpDates, showDateRequest } from './lib/van-schedule.js';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '../.env.local') });
import express from 'express';
import cors from 'cors';
import { initializePool, closePool } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { ensureFulfillmentSchema } from './db/ensure-fulfillment-schema.js';
import { ensurePickListEvents } from './db/ensure-pick-list-events.js';
import { ensureBondedStock } from './lib/bonded-stock.js';
import { ensureStockSoldAudit } from './db/ensure-stock-sold-audit.js';
import { ensurePackagingSchema } from './db/ensure-packaging-schema.js';
import { ensureDeliveryNotes } from './lib/delivery-notes.js';
import { installStagingGuard, isStaging } from './lib/staging.js';
import { shipCollectionsDueToday } from './lib/ship-todays-collections.js';
import { assignStockedToOlderOrders } from './lib/assign-arrived-stock.js';
import packagingRoutes from './api/routes/packaging.js';
import productMarginRoutes from './api/routes/product-margins.js';
import scanningRoutes from './api/routes/scanning.js';
import pickListRoutes from './api/routes/pick-lists.js';
import inventorySyncRoutes from './api/routes/inventory-sync.js';
import skuMappingsRoutes from './api/routes/sku-mappings.js';
import ordersRoutes from './api/routes/orders.js';
import checkinRoutes from './api/routes/checkin.js';
import receivingRoutes from './api/routes/receiving.js';
import productsRoutes, { triggerScheduledCatalogueSync } from './api/routes/products.js';
import boxSizesRoutes from './api/routes/box-sizes.js';
import settingsRoutes from './api/routes/settings.js';
import dashboardRoutes from './api/routes/dashboard.js';
import generoRoutes from './api/routes/genero.js';
import reportsRoutes, { generateAndStoreWeeklyReport } from './api/routes/reports.js';
import mobileRoutes from './api/routes/mobile.js';
import mobileSyncRoutes from './api/routes/mobile-sync.js';
import customArrivalsRoutes from './api/routes/custom-arrivals.js';
import reconcileRoutes from './api/routes/reconcile.js';
import { matchCustomArrivalsQuietly } from './lib/custom-arrivals.js';
import mobileAppRoutes from './api/routes/mobile-app.js';
import webhooksRoutes from './api/routes/webhooks.js';
import reorderRulesRoutes, { pendingRouter as pendingReordersRouter } from './api/routes/reorder-rules.js';
import supplierReordersRoutes from './api/routes/supplier-reorders.js';
import purchaseOrdersRoutes from './api/routes/purchase-orders.js';
import { ensurePurchaseOrders } from './db/ensure-purchase-orders.js';
import reordersV2Routes from './api/routes/reorders-v2.js';
import bisleyOrdersRoutes from './api/routes/bisley-orders.js';
import stockSoldRoutes from './api/routes/stock-sold.js';
import stockSoldV2Routes from './api/routes/stock-sold-v2.js';
import errorLogRoutes from './api/routes/error-log.js';
import notificationsRoutes from './api/routes/notifications.js';
import deliveriesRoutes from './api/routes/deliveries.js';
import dispatchNotesRoutes from './api/routes/dispatch-notes.js';
import authRoutes from './api/routes/auth.js';
import usersRoutes from './api/routes/users.js';
import groupsRoutes from './api/routes/groups.js';
import queriesRoutes from './api/routes/queries.js';
import knowledgeRoutes from './api/routes/knowledge.js';
import returnsRoutes from './api/routes/returns.js';
import returnsDeskRoutes from './api/routes/returns-desk.js';
import { batchFileName, batchPage, batchPhoto, batchSheet, loadBatch } from './lib/return-claim-batch.js';
import deskCasesRoutes from './api/routes/desk-cases.js';
import stockInRoutes from './api/routes/stock-in.js';
import moveSessionRoutes from './api/routes/move-sessions.js';
import barcodeTestRoutes from './api/routes/barcode-test.js';
import apcPreviewRoutes from './api/routes/apc-preview.js';
import royalMailRoutes from './api/routes/royal-mail.js';
import sgkRoutes from './api/routes/sgk.js';
import mpRoutes from './api/routes/mp.js';
import vanRoutesRoutes from './api/routes/van-routes.js';
import { ensureVanRoutes } from './lib/van-routes.js';
import customCollectionsRoutes from './api/routes/custom-collections.js';
import { ensureCustomCollections } from './lib/custom-collections.js';
import shippingOptionsRoutes from './routes/shipping-options.js';
import { createNotificationOnce } from './lib/notifications.js';
import { reconcileOrders, syncOpenOrders } from './api/routes/webhooks.js';
import { refreshUnpaidPickLists } from './lib/payment-status.js';
import { scheduleAllocationRun } from './lib/allocation.js';
import { smartSuiteConfigured, syncPackagingFromSmartSuite } from './lib/smartsuite-sync.js';
import { reconcileAvailableStock } from './lib/medusa-inventory.js';
import { runDiscrepancyCheck } from './lib/discrepancy-check.js';
import { query as dbQueryUtil } from './db/index.js';
import { devAuthAllowed, jwtSecret } from './lib/auth-config.js';

const app = express();
const PORT = process.env.PORT || 3001;

// Safety net: an unguarded `await pool.connect()` (or any other unhandled async rejection)
// anywhere in this codebase would otherwise CRASH THE ENTIRE SERVER on Node 20+ (unhandled
// promise rejections terminate the process by default since Node 15). Found and fixed one
// real instance of this in queries.ts (CRM link-order/records/actions) on 2026-09-24 — this
// handler is the last line of defense against the same class of bug anywhere else in the app.
process.on('unhandledRejection', (reason) => {
  console.error('⚠️  UNHANDLED REJECTION (server kept running):', reason);
});
process.on('uncaughtException', (err) => {
  console.error('⚠️  UNCAUGHT EXCEPTION (server kept running):', err);
});

const corsOptions = {
  origin: [
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:5175',
    'http://localhost:5176',
    'https://bisley-shop.medusajs.app',
    'https://bisley-warehouse-dashboard-production.up.railway.app',
    ...(process.env.WAREHOUSE_ENV === 'staging' ? ['https://staging-warehouse-desk-staging.up.railway.app'] : []),
  ],
  credentials: true,
};

// Webhooks need the raw request body for HMAC signature verification — must be
// mounted before the global express.json() below, or that middleware consumes
// the body first and every signature check silently fails.
// CORS is applied here too: the dashboard calls /sync-status and /reconcile-orders from the browser.
app.use('/api/webhooks', cors(corsOptions));
app.use('/api/webhooks', webhooksRoutes);

// An attached Proovia label is bigger than the default body limit.
app.use(/^\/api\/apc\/bookings\/[0-9a-f-]+\/proovia-label$/i, express.json({ limit: '8mb' }));

// Middleware
app.use(express.json());
app.use(cors(corsOptions));

// The customer's tracking page for an MP delivery. Public: the long random link is the key.
app.use('/track', express.urlencoded({ extended: false, limit: '4kb' }));
app.all('/track/:token', async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
  try {
    const view = req.method === 'POST' ? await replyToTracking(req.params.token, String(req.body?.reply || ''), { place: String(req.body?.place || ''), other: String(req.body?.other || '') }) : await loadTracking(req.params.token);
    res.status(view ? 200 : 404).type('html').send(trackingPage(view, String(process.env.VAN_EMAIL_REPLY_TO || '').trim()));
  } catch (error) {
    console.error('Tracking page failed', error instanceof Error ? error.message : 'query failed');
    res.status(500).type('text').send('Tracking is unavailable. Try again shortly.');
  }
});

// A batch of claims for Bisley or a courier: each order with its photos, and the spreadsheet. Public and read-only: the
// long random link is the key.
app.get(['/claim/:token', '/claim/:token/sheet.xlsx', '/claim/:token/photo/:key'], async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
  try {
    if (req.params.key) {
      const photo = await batchPhoto(req.params.token, req.params.key);
      if (!photo) return res.status(404).type('text').send('Not found');
      return res.type(photo.type).send(photo.data);
    }
    const batch = await loadBatch({ token: req.params.token });
    if (req.path.endsWith('/sheet.xlsx')) {
      if (!batch) return res.status(404).type('text').send('Not found');
      res.setHeader('Content-Disposition', `attachment; filename="${batchFileName(batch)}"`);
      return res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(batchSheet(batch));
    }
    res.status(batch ? 200 : 404).type('html').send(batchPage(batch));
  } catch (error) {
    console.error('Claim page failed', error instanceof Error ? error.message : 'failed');
    res.status(500).type('text').send('That did not work. Try again shortly.');
  }
});

// The driver's page for a run: every drop, with delivered and not delivered buttons. Public: the long link is the key.
// Room for the driver's photo, already made small on the phone.
app.use('/run', express.urlencoded({ extended: false, limit: '3mb' }));
app.all('/run/:token', async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
  try {
    const page = req.method === 'POST' ? await answerRun(req.params.token, req.body || {}) : await showRun(req.params.token);
    res.status(page.status).type('html').send(page.html);
  } catch (error) {
    console.error('Driver page failed', error instanceof Error ? error.message : 'failed');
    res.status(500).type('text').send('That did not work. Try again shortly.');
  }
});

// MP chooses a run's dates, and can ask for a drop to come off or add a nearby order. Public: the long random link is
// the key. Opening it changes nothing; only the form does.
app.use('/schedule', express.urlencoded({ extended: false, limit: '4kb' }));
app.all('/schedule/:token', async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
  try {
    const page = req.method === 'POST'
      ? await answerDateRequest(req.params.token, String(req.body?.collection || ''), String(req.body?.delivery || ''), { remove: req.body?.remove, add: req.body?.add, note: req.body?.note })
      : await showDateRequest(req.params.token);
    res.status(page.status).type('html').send(page.html);
  } catch (error) {
    console.error('Date request page failed', error instanceof Error ? error.message : 'failed');
    res.status(500).type('text').send('That did not work. Try again shortly.');
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/scanning', scanningRoutes);
app.use('/api/pick-lists', pickListRoutes);
app.use('/api/inventory', inventorySyncRoutes);
app.use('/api/sku-mappings', skuMappingsRoutes);
app.use('/api/orders', ordersRoutes);
app.use('/api/checkin', checkinRoutes);
app.use('/api/receiving', receivingRoutes);
app.use('/api/stock-in', stockInRoutes);
app.use('/api/move-sessions', moveSessionRoutes);
app.use('/api/products', productsRoutes);
app.use('/api/box-sizes', boxSizesRoutes);
app.use('/api/packaging', packagingRoutes);
app.use('/api/product-margins', productMarginRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/genero', generoRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/mobile', mobileRoutes);
app.use('/api/mobile-sync', mobileSyncRoutes);
app.use('/api/custom-arrivals', customArrivalsRoutes);
app.use('/api/reconcile', reconcileRoutes);
app.use('/api/mobile-app', mobileAppRoutes);
app.use('/api/reorder-rules', reorderRulesRoutes);
app.use('/api/pending-reorders', pendingReordersRouter);
app.use('/api/supplier-reorders', supplierReordersRoutes);
app.use('/api/purchase-orders', purchaseOrdersRoutes);
app.use('/api/reorders-v2', reordersV2Routes);
app.use('/api/bisley-orders', bisleyOrdersRoutes);
app.use('/api/stock-sold', stockSoldRoutes);
app.use('/api/stock-sold-v2', stockSoldV2Routes);
app.use('/api/error-log', errorLogRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/deliveries', deliveriesRoutes);
app.use('/api/dispatch-notes', dispatchNotesRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/groups', groupsRoutes);
app.use('/api/queries', queriesRoutes);
app.use('/api/knowledge', knowledgeRoutes);
app.use('/api/returns/desk', returnsDeskRoutes);
app.use('/api/desk-cases', deskCasesRoutes);
app.use('/api/returns', returnsRoutes);
app.use('/api/barcode-test', barcodeTestRoutes);
app.use('/api/apc', apcPreviewRoutes);
app.use('/api/royal-mail', royalMailRoutes);
app.use('/api/sgk', sgkRoutes);
app.use('/api/mp', mpRoutes);
app.use('/api/van-routes', vanRoutesRoutes);
app.use('/api/custom-collections', customCollectionsRoutes);
app.use('/api', shippingOptionsRoutes);

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// Error handler
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('Error:', err);
  res.status(err.status || 500).json({
    error: err.message || 'Internal server error',
  });
});

// Startup
async function start() {
  // Debug logging
  console.log('🚀 Warehouse Management System Starting...');
  console.log(`📍 Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`🔌 Port: ${PORT}`);
  console.log(`🔐 JWT_SECRET configured: ${process.env.JWT_SECRET ? 'Yes' : 'No'}`);
  if (!process.env.JWT_SECRET && !devAuthAllowed()) console.error('JWT_SECRET is not set: every login will be refused until it is.');
  console.log(`📦 DATABASE_URL: ${process.env.DATABASE_URL ? 'Set' : 'MISSING'}`);
  console.log(`🗄️ Node version: ${process.version}`);
  console.log('');
  try {
    installStagingGuard();
    // Initialize database pool
    try {
      initializePool();
      console.log('✓ Database pool initialized');
    } catch (dbError) {
      console.warn('⚠️  Database initialization warning:', (dbError as Error).message);
    }

    // Run migrations automatically on startup
    try {
      await runMigrations();
      console.log('✓ Database migrations complete');
    } catch (migrateError) {
      console.warn('⚠️  Migration warning:', (migrateError as Error).message);
    }

    try {
      await ensureFulfillmentSchema();
    } catch (bootstrapError) {
      console.warn('⚠️  Fulfillment schema bootstrap warning:', (bootstrapError as Error).message);
    }

    try {
      await ensureStockSoldAudit();
    } catch (auditError) {
      console.warn('⚠️  Stock Sold audit bootstrap warning:', (auditError as Error).message);
    }

    try {
      await ensurePackagingSchema();
    } catch (packagingError) {
      console.warn('⚠️  Packaging schema bootstrap warning:', (packagingError as Error).message);
    }

    try {
      await ensureDeliveryNotes();
    } catch (noteError) {
      console.warn('⚠️  Delivery note bootstrap warning:', (noteError as Error).message);
    }

    try {
      await ensurePickListEvents();
    } catch (eventError) {
      console.warn('⚠️  Pick list events bootstrap warning:', (eventError as Error).message);
    }

    try {
      await ensurePurchaseOrders();
    } catch (poError) {
      console.warn('⚠️  Purchase orders bootstrap warning:', (poError as Error).message);
    }

    try {
      await ensureVanRoutes();
    } catch (vanError) {
      console.warn('⚠️  Van routes bootstrap warning:', (vanError as Error).message);
    }

    try {
      await ensureCustomCollections();
    } catch (customError) {
      console.warn('⚠️  Custom collections bootstrap warning:', (customError as Error).message);
    }

    try {
      await ensureBondedStock();
    } catch (bondedError) {
      console.warn('⚠️  Bonded stock bootstrap warning:', (bondedError as Error).message);
    }

    // Start server
    app.listen(PORT, () => {
      console.log(`✓ Server running on port ${PORT}`);
      console.log(`  Health: http://localhost:${PORT}/health`);
      console.log(`  API: http://localhost:${PORT}/api`);
      console.log('');
    });

    // Scheduled Genero poll — every 2 hours in production if API URL is configured
    const liveJobs = process.env.NODE_ENV === 'production' && !isStaging();
    if (liveJobs && process.env.GENERO_API_URL) {
      const TWO_HOURS = 2 * 60 * 60 * 1000;
      setInterval(async () => {
        const h = new Date().getHours();
        if (h < 7 || h > 19) return; // only poll during business hours (7am–7pm)
        try {
          const { query: dbQuery } = await import('./db/index.js');
          const open = await dbQuery(`SELECT COUNT(*) FROM genero_order_lines WHERE genero_status NOT IN ('Received','Cancelled','Complete','Delivered') OR genero_status IS NULL`);
          if (parseInt(open.rows[0].count) > 0) {
            const jwtModule = await import('jsonwebtoken');
            const token = jwtModule.default.sign(
              { sub: 'scheduler', email: 'scheduler@wms', role: 'MANAGER' },
              jwtSecret(),
              { expiresIn: '5m' }
            );
            await fetch(`http://localhost:${PORT}/api/genero/poll`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
            console.log(`[scheduler] Genero poll ran at ${new Date().toISOString()}`);
            // Threshold reorder check parked — re-ordering is driven by customer orders (see supplier-reorders.ts)
            // const triggered = await runReorderCheck();
            // if (triggered.length > 0) console.log(`[scheduler] Reorder check triggered ${triggered.length} pending reorders: ${triggered.slice(0,5).join(', ')}`);

            // Daily operational checks: unassigned inventory + deliveries today
            await runDailyChecks();
          }
        } catch (err) { console.warn('[scheduler] Genero poll error:', err); }
      }, TWO_HOURS);
      console.log('✓ Genero auto-poll scheduled (every 2h, business hours)');
    }

    // Scheduled inventory discrepancy check — every 30 minutes in production, any time of day
    if (liveJobs) {
      const THIRTY_MIN = 30 * 60 * 1000;
      setInterval(async () => {
        try {
          const result = await runDiscrepancyCheck();
          console.log(`[scheduler] Discrepancy check: ${result.checked} SKUs, ${result.mismatches} mismatches (${result.newlyLogged} newly logged, ${result.autoResolved} auto-resolved)`);
          const synced = await reconcileAvailableStock();
          console.log(`[scheduler] Free-stock sync: ${synced.checked} SKUs, ${synced.updated} updated, ${synced.floored} negative counts stored as 0, ${synced.missing} with no Medusa item, ${synced.failed} failed`);
          if (result.newlyLogged > 0) {
            await createNotificationOnce('INVENTORY_DISCREPANCY',
              `${result.newlyLogged} new inventory discrepanc${result.newlyLogged === 1 ? 'y' : 'ies'} found`,
              'WMS physical stock and Medusa quantities disagree for one or more SKUs — check the Error Log.',
              { link: '/error-log', severity: 'warning', metadata: { newly_logged: result.newlyLogged } }
            );
          }
        } catch (err) { console.warn('[scheduler] Discrepancy check error:', err); }
      }, THIRTY_MIN);
      console.log('✓ Inventory discrepancy check scheduled (every 30 min)');
    }

    // Packaging catalogue from SmartSuite every 3 hours, only when SMARTSUITE_API_KEY is set. Hand-edited BOMs are left alone.
    if (liveJobs && smartSuiteConfigured()) {
      const THREE_HOURS = 3 * 60 * 60 * 1000;
      const runSmartSuiteSync = async () => {
        const result = await syncPackagingFromSmartSuite({ dryRun: false });
        if (result.ok) console.log(`[scheduler] SmartSuite packaging sync: ${JSON.stringify(result.imported)}`);
        else console.warn(`[scheduler] SmartSuite packaging sync failed: ${result.error}`);
      };
      setInterval(() => { void runSmartSuiteSync(); }, THREE_HOURS);
      console.log('✓ SmartSuite packaging sync scheduled (every 3h)');
    }

    // MP is reminded once about a run whose dates they have not chosen after two days. Checked hourly, sent in the working day.
    if (liveJobs) {
      setInterval(() => {
        const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Europe/London' }).format(new Date()));
        if (hour < 9 || hour >= 16) return;
        void chaseMpDates().then((sent) => { if (sent) console.log(`[scheduler] Reminded MP about ${sent} run(s)`); }).catch((err) => console.warn('[scheduler] MP reminder error:', err));
      }, 60 * 60 * 1000);
      console.log('✓ MP date reminders scheduled (hourly check)');
    }

    // Safety net for custom parts: a new custom order, a late payment or a stock change is picked up within 15 minutes
    if (liveJobs) {
      setInterval(() => matchCustomArrivalsQuietly('timer'), 15 * 60 * 1000);
      setTimeout(() => matchCustomArrivalsQuietly('start'), 30 * 1000);
      console.log('✓ Custom part matching scheduled (every 15 min)');
    }

    // Daily checks unconditional of Genero config: weekly report + liability review reminder
    if (liveJobs) {
      const TWENTY_FOUR_HOURS = 24 * 60 * 60 * 1000;
      setInterval(() => { void runDailyChecks(); }, TWENTY_FOUR_HOURS);
      void runDailyChecks(); // also run once on boot rather than waiting a full day
      console.log('✓ Daily checks scheduled (weekly report + liability review, every 24h)');
    }

    // Order catch-up: the order.placed webhook is fire-and-forget, so every 10 minutes (and shortly after boot,
    // since redeploys are when deliveries get dropped) create pick lists for any recent Medusa order that has none.
    if (liveJobs) {
      const runCatchUp = async () => {
        try {
          const r = await reconcileOrders({ days: 2, dryRun: false });
          if (r.created.length || r.failed.length) {
            console.log(`[scheduler] Order catch-up: ${r.created.length} recovered, ${r.failed.length} failed (of ${r.checked} checked)`);
          }
        } catch (err) { console.warn('[scheduler] Order catch-up error:', err); }
      };
      setInterval(() => { void runCatchUp(); }, 10 * 60 * 1000);
      setTimeout(() => { void runCatchUp(); }, 30 * 1000);
      console.log('✓ Order catch-up scheduled (every 10 min, last 2 days)');

      // Payment status: orders that are not paid yet are re-checked in Medusa until they are
      const runPaymentRefresh = async () => {
        try {
          const r = await refreshUnpaidPickLists();
          if (r.nowPaid.length) console.log(`[scheduler] ${r.nowPaid.length} order(s) now paid`);
        } catch (err) { console.warn('[scheduler] Payment refresh error:', err); }
      };
      setInterval(() => { void runPaymentRefresh(); }, 3 * 60 * 1000);
      setTimeout(() => { void runPaymentRefresh(); }, 20 * 1000);
      console.log('✓ Payment status refresh scheduled (every 3 min)');

      // Open orders: cancellations, refunds, quantity edits and customer-email changes Medusa did not send an event for
      const runOpenOrderSync = async () => {
        try {
          const r = await syncOpenOrders(false);
          if (r.cancelled.length || r.edited.length || r.paymentChanged.length || r.emailChanged.length) {
            console.log(`[scheduler] Open-order sync: ${r.cancelled.length} cancelled, ${r.edited.length} edited, ${r.paymentChanged.length} payment change(s), ${r.emailChanged.length} email change(s)`);
          }
        } catch (err) { console.warn('[scheduler] Open-order sync error:', err); }
      };
      setInterval(() => { void runOpenOrderSync(); }, 5 * 60 * 1000);
      setTimeout(() => { void runOpenOrderSync(); }, 60 * 1000);
      console.log('✓ Open-order sync scheduled (every 5 min)');

      // Stock Sold V2: allocation is also triggered by every change that affects it, this run catches anything missed
      setInterval(() => scheduleAllocationRun('scheduled safety run', 0), 5 * 60 * 1000);
      setInterval(() => {
        void assignStockedToOlderOrders().catch((err) => console.warn('[scheduler] Older-order stock assignment:', err));
      }, 5 * 60 * 1000);
      console.log('✓ Arrived stock is reserved to older orders (every 5 min, and when stocking in finishes)');

      const runTodaysCollections = () => {
        void shipCollectionsDueToday().catch((err) => console.warn('[scheduler] Today\'s collections:', err));
      };
      setInterval(runTodaysCollections, 5 * 60 * 1000);
      setTimeout(runTodaysCollections, 15 * 1000);
      console.log('✓ Collections ship the day after they are booked (every 5 min)');
      setTimeout(() => scheduleAllocationRun('startup run', 0), 45 * 1000);
      console.log('✓ Stock Sold V2 allocation safety run scheduled (every 5 min)');
    }

    // Scheduled catalogue sync — pulls new/changed Medusa products into the WMS automatically,
    // so nobody has to remember to click "Sync Now" when a product is added in Medusa.
    if (liveJobs) {
      const TWENTY_FOUR_HOURS = 24 * 60 * 60 * 1000;
      setInterval(() => {
        const r = triggerScheduledCatalogueSync();
        console.log(`[scheduler] Catalogue sync ${r.started ? 'started' : `skipped (${r.reason})`}`);
      }, TWENTY_FOUR_HOURS);
      console.log('✓ Catalogue sync scheduled (every 24h) — not run on boot, to avoid a slow Medusa pull blocking startup');
    }
  } catch (error) {
    console.error('❌ Startup failed:', error);
    process.exit(1);
  }
}

// Graceful shutdown
async function runDailyChecks() {
  try {
    // Unassigned inventory notification
    const unassigned = await dbQueryUtil(`SELECT COUNT(*)::int AS c FROM requires_location_queue WHERE status='PENDING'`);
    const n = unassigned.rows[0].c;
    if (n > 0) {
      await createNotificationOnce('INVENTORY_UNASSIGNED',
        `${n} item${n !== 1 ? 's' : ''} awaiting bay assignment`,
        'Stock has been received but not yet assigned to a warehouse bay.',
        { link: '/receiving', severity: 'warning', metadata: { count: n } }
      );
    }
    // Any deliveries expected today not yet arrived?
    const today = new Date().toISOString().split('T')[0];
    const dueToday = await dbQueryUtil(
      `SELECT count(*)::int AS c FROM genero_deliveries WHERE est_delivery=$1 AND status NOT IN ('CHECKED_IN','CANCELLED')`,
      [today]
    );
    if (dueToday.rows[0].c > 0) {
      await createNotificationOnce('DELIVERY_TODAY',
        `${dueToday.rows[0].c} delivery expected today`,
        'Check the Deliveries page to see what to expect and start a check-in when stock arrives.',
        { link: '/deliveries', severity: 'warning' }
      );
    }

    // Weekly SKU summary report — generates + archives once per rolling 7-day period
    try {
      const weeklyResult = await generateAndStoreWeeklyReport();
      if (weeklyResult.generated) {
        console.log(`[daily-checks] Weekly report generated: ${weeklyResult.period_start} to ${weeklyResult.period_end}, ${weeklyResult.row_count} rows`);
      }
    } catch (err) { console.warn('[daily-checks] Weekly report generation error:', err); }

    // Bisley/Ovara liability review reminder — fires once the review date has passed,
    // repeats daily (via createNotificationOnce's 24h dedup) until the default is switched.
    const reviewDate = await dbQueryUtil(`SELECT value FROM wms_settings WHERE key = 'liability_review_date'`);
    if (reviewDate.rows[0]?.value && today >= reviewDate.rows[0].value) {
      const currentDefault = await dbQueryUtil(`SELECT value FROM wms_settings WHERE key = 'default_liability_status'`);
      if (currentDefault.rows[0]?.value !== 'Ovara') {
        await createNotificationOnce('LIABILITY_REVIEW_DUE',
          'Time to review the Bisley/Ovara stock liability default',
          `The 3-month review date (${reviewDate.rows[0].value}) has passed. Confirm with Bisley whether to switch the default to Ovara in Settings.`,
          { link: '/settings', severity: 'warning' }
        );
      }
    }
  } catch (err) { console.warn('[daily-checks] error:', err); }
}

process.on('SIGTERM', async () => {
  console.log('SIGTERM received, shutting down gracefully...');
  await closePool();
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('SIGINT received, shutting down gracefully...');
  await closePool();
  process.exit(0);
});

start();
