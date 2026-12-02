import { Pool } from 'pg';
import fs from 'fs';
import path from 'path';

// Multi-env loader: process.env -> .env.local -> .env.production -> .env
try {
  const envFiles = ['.env.local', '.env.production', '.env'];
  for (const file of envFiles) {
    const envPath = path.resolve(process.cwd(), file);
    if (fs.existsSync(envPath)) {
      const lines = fs.readFileSync(envPath, 'utf-8').split('\n');
      for (const line of lines) {
        const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
        if (match) {
          const key = match[1];
          const value = (match[2] || '').trim().replace(/^['"]|['"]$/g, '');
          if (!process.env[key]) {
            process.env[key] = value;
          }
        }
      }
    }
  }
} catch {
  // ignore env read errors
}

const connectionString =
  process.env.DATABASE_URL ||
  (process.env.DATABASE_HOST
    ? `postgresql://${process.env.DATABASE_USER || 'postgres'}:${encodeURIComponent(process.env.DATABASE_PASSWORD || '')}@${process.env.DATABASE_HOST}:${process.env.DATABASE_PORT || 5432}/${process.env.DATABASE_NAME || 'qw_whv4'}`
    : undefined);

export interface CleanupResult {
  retentionDays: number;
  dryRun: boolean;
  ordersDeleted: number;
  photosDeleted: number;
}

function parseArgs(): { retentionDays: number; dryRun: boolean } {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');

  let retentionDays = parseInt(process.env.SHIPPED_RETENTION_DAYS || '7', 10);
  const daysArg = args.find((a) => a.startsWith('--days='));
  if (daysArg) {
    const parsed = parseInt(daysArg.split('=')[1], 10);
    if (!isNaN(parsed) && parsed > 0) {
      retentionDays = parsed;
    }
  }

  if (isNaN(retentionDays) || retentionDays < 1) {
    retentionDays = 7;
  }

  return { retentionDays, dryRun };
}

export async function cleanupOldShippedOrders(options?: {
  retentionDays?: number;
  dryRun?: boolean;
}): Promise<CleanupResult> {
  const parsed = parseArgs();
  const retentionDays = options?.retentionDays ?? parsed.retentionDays;
  const dryRun = options?.dryRun ?? parsed.dryRun;

  const connStr = process.env.DATABASE_URL || connectionString;
  if (!connStr) {
    throw new Error('Konfigurasi database tidak ditemukan. Set DATABASE_URL atau DATABASE_HOST di file .env');
  }

  const pool = new Pool({
    connectionString: connStr,
  });

  const client = await pool.connect();
  const startedAt = Date.now();

  try {
    console.log('========================================================');
    console.log(
      `🧹 [CLEANUP SHIPPED] Retensi: > ${retentionDays} hari | Mode: ${dryRun ? 'DRY RUN (Simulasi)' : 'HAPUS PERMANEN'}`
    );
    console.log('========================================================');

    const targetOrdersRes = await client.query<{
      id: string;
      order_number: string;
      shipped_at: string | null;
    }>(
      `SELECT id, order_number, shipped_at
       FROM orders
       WHERE status = 'SHIP'
         AND COALESCE(shipped_at, updated_at) < NOW() - make_interval(days => $1)`,
      [retentionDays]
    );

    const targetIds = targetOrdersRes.rows.map((r) => r.id);

    if (targetIds.length === 0) {
      console.log(`ℹ️  Tidak ada order terkirim (SHIP) yang berumur lebih dari ${retentionDays} hari.`);
      return { retentionDays, dryRun, ordersDeleted: 0, photosDeleted: 0 };
    }

    const photoCountRes = await client.query<{ count: number }>(
      `SELECT COUNT(*)::int as count
       FROM pickup_photos
       WHERE pickup_transaction_id IN (
         SELECT id FROM pickup_transactions WHERE order_id = ANY($1)
       )`,
      [targetIds]
    );
    const photoCount = photoCountRes.rows[0]?.count || 0;

    if (dryRun) {
      console.log(`🔍 [DRY RUN] Ditemukan ${targetIds.length} order SHIP dan ${photoCount} foto driver yang akan dihapus.`);
      return { retentionDays, dryRun, ordersDeleted: targetIds.length, photosDeleted: photoCount };
    }

    await client.query('BEGIN');

    // Delete child records in FK-safe order
    const deletedPhotosRes = await client.query(
      `DELETE FROM pickup_photos
       WHERE pickup_transaction_id IN (
         SELECT id FROM pickup_transactions WHERE order_id = ANY($1)
       )`,
      [targetIds]
    );

    await client.query(`DELETE FROM pickup_transactions WHERE order_id = ANY($1)`, [targetIds]);

    await client.query(
      `DELETE FROM packing_items
       WHERE packing_session_id IN (
         SELECT id FROM packing_sessions WHERE order_id = ANY($1)
       )`,
      [targetIds]
    );

    await client.query(`DELETE FROM packing_sessions WHERE order_id = ANY($1)`, [targetIds]);
    await client.query(`DELETE FROM driver_arrivals WHERE order_id = ANY($1)`, [targetIds]);
    await client.query(`DELETE FROM order_items WHERE order_id = ANY($1)`, [targetIds]);
    await client.query(`DELETE FROM order_status_history WHERE order_id = ANY($1)`, [targetIds]);
    await client.query(`DELETE FROM order_priority_history WHERE order_id = ANY($1)`, [targetIds]);

    const deletedOrdersRes = await client.query(
      `DELETE FROM orders WHERE id = ANY($1)`,
      [targetIds]
    );

    const ordersDeleted = deletedOrdersRes.rowCount || 0;
    const photosDeleted = deletedPhotosRes.rowCount || 0;

    await client.query(
      `INSERT INTO audit_logs (actor_type, actor_name, action, entity_type, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        'SYSTEM',
        'Cron Cleanup',
        'SYSTEM_SHIPPED_CLEANUP',
        'ORDER',
        JSON.stringify({
          retentionDays,
          ordersDeleted,
          photosDeleted,
          sampleOrderNumbers: targetOrdersRes.rows.slice(0, 10).map((r) => r.order_number),
        }),
      ]
    );

    await client.query('COMMIT');

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    console.log(`✅ Berhasil menghapus ${ordersDeleted} order terkirim (> ${retentionDays} hari) dan ${photosDeleted} foto driver dalam ${elapsedSec}s.`);

    return { retentionDays, dryRun, ordersDeleted, photosDeleted };
  } catch (error: any) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback errors if not in transaction
    }
    console.error('❌ [CLEANUP ERROR]:', error.message || error);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  cleanupOldShippedOrders()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}
