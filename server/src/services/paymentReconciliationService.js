import Payment from '../models/Payment.js';
import { isDatabaseConnected } from '../config/db.js';
import { syncPaymentWithGateway } from './paymentSyncService.js';
import { notifyAdminPaymentAlert } from './paymentNotificationService.js';

const BATCH_SIZE = 10;
const DEFAULT_BATCH_DELAY_MS = 500;
const MIN_AGE_MS = 2 * 60 * 1000; // Wait 2 minutes before background polling newly created checkouts
const MAX_AGE_MS = 72 * 60 * 60 * 1000; // Reconcile up to 72 hours
const INSTANCE_COOLDOWN_MS = 60 * 1000; // Multi-instance lock cooldown (60s)
const LONG_PENDING_ALERT_MS = 15 * 60 * 1000; // Alert admin if still PENDING after 15 minutes
const DEFAULT_RECONCILE_INTERVAL_MS = 3 * 60 * 1000; // Every 3 minutes

let isReconciling = false;
let intervalHandle = null;
let initialTimerHandle = null;

const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/**
 * Reconcile stuck PENDING payments against ANZ Worldline.
 * - Scheduled runs check PENDING payments aged 2m..72h with a 60s multi-instance lock cooldown.
 * - Also marks orphan PENDING payments >72h with no hostedCheckoutId/transactionId as FAILED.
 * - forceAll=true (Admin "Sync all pending") checks all PENDING payments immediately.
 */
export const reconcilePendingPayments = async ({
    forceAll = false,
    batchDelayMs = DEFAULT_BATCH_DELAY_MS,
} = {}) => {
    if (!isDatabaseConnected()) {
        return {
            skipped: true,
            checked: 0,
            updated: 0,
            errors: 0,
            message: 'Skipped reconciliation: database connection is not ready.',
        };
    }

    if (isReconciling) {
        return {
            skipped: true,
            checked: 0,
            updated: 0,
            errors: 0,
            message: 'Reconciliation run already in progress.',
        };
    }

    isReconciling = true;
    const startedAt = new Date();
    let checked = 0;
    let updated = 0;
    let unchanged = 0;
    let expiredMarkedFailed = 0;
    let errors = 0;
    const details = [];

    try {
        const now = Date.now();
        const minCreatedAtCutoff = new Date(now - MIN_AGE_MS);
        const maxAgeCutoff = new Date(now - MAX_AGE_MS);
        const cooldownCutoff = new Date(now - INSTANCE_COOLDOWN_MS);
        const longPendingCutoff = new Date(now - LONG_PENDING_ALERT_MS);

        // 1. Clean up orphan PENDING records older than 72 hours with no gateway identifiers
        const orphanRes = await Payment.updateMany(
            {
                status: 'PENDING',
                createdAt: { $lt: maxAgeCutoff },
                $and: [
                    { $or: [{ hostedCheckoutId: '' }, { hostedCheckoutId: { $exists: false } }] },
                    { $or: [{ transactionId: '' }, { transactionId: { $exists: false } }] },
                ],
            },
            {
                $set: {
                    status: 'FAILED',
                    gatewayStatus: 'EXPIRED_NO_SESSION',
                    lastGatewayError: 'Marked FAILED after 72h with no ANZ Hosted Checkout or Transaction ID.',
                    lastVerifiedAt: startedAt,
                },
            }
        );
        expiredMarkedFailed = orphanRes?.modifiedCount || 0;
        updated += expiredMarkedFailed;

        // 2. Find PENDING payments with a gateway reference eligible for ANZ verification
        const query = forceAll
            ? {
                status: 'PENDING',
            }
            : {
                status: 'PENDING',
                createdAt: { $lte: minCreatedAtCutoff, $gte: maxAgeCutoff },
                $and: [
                    { $or: [{ hostedCheckoutId: { $nin: ['', null] } }, { transactionId: { $nin: ['', null] } }] },
                    { $or: [{ lastVerifiedAt: null }, { lastVerifiedAt: { $lte: cooldownCutoff } }] },
                    { $or: [{ lastSyncAttemptAt: null }, { lastSyncAttemptAt: { $lte: cooldownCutoff } }] },
                ],
            };

        const candidates = await Payment.find(query).sort({ createdAt: 1 }).limit(200);

        for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
            const batch = candidates.slice(i, i + BATCH_SIZE);

            for (const candidate of batch) {
                // If admin forced sync on an orphan with no ANZ IDs, mark FAILED safely
                if (!candidate.hostedCheckoutId && !candidate.transactionId) {
                    if (forceAll && candidate.status === 'PENDING') {
                        candidate.status = 'FAILED';
                        candidate.gatewayStatus = 'NO_CHECKOUT_SESSION';
                        candidate.lastGatewayError = 'Marked FAILED: No ANZ Hosted Checkout ID or Transaction ID found.';
                        candidate.lastVerifiedAt = new Date();
                        await candidate.save();
                        checked++;
                        updated++;
                        details.push({ orderId: candidate.orderId, status: candidate.status, changed: true });
                    }
                    continue;
                }

                // Multi-instance atomic claim when running scheduled reconciliation
                let lockedPayment = candidate;
                if (!forceAll) {
                    lockedPayment = await Payment.findOneAndUpdate(
                        {
                            _id: candidate._id,
                            status: 'PENDING',
                            $or: [{ lastSyncAttemptAt: null }, { lastSyncAttemptAt: { $lte: cooldownCutoff } }],
                        },
                        { $set: { lastSyncAttemptAt: new Date() } },
                        { new: true }
                    );
                    if (!lockedPayment) {
                        continue; // Already claimed by another instance within 60s
                    }
                } else {
                    await Payment.findOneAndUpdate(
                        { _id: candidate._id },
                        { $set: { lastSyncAttemptAt: new Date() } }
                    ).catch(() => {});
                }

                checked++;
                try {
                    const syncResult = await syncPaymentWithGateway(lockedPayment);
                    if (syncResult.changed) {
                        updated++;
                    } else {
                        unchanged++;
                        // Optional admin alert for long-pending (>15m) payments
                        if (
                            syncResult.payment?.status === 'PENDING' &&
                            syncResult.payment?.createdAt &&
                            new Date(syncResult.payment.createdAt) <= longPendingCutoff
                        ) {
                            await notifyAdminPaymentAlert(syncResult.payment, 'LONG_PENDING_15M').catch(() => {});
                        }
                    }
                    details.push({
                        orderId: syncResult.payment?.orderId || candidate.orderId,
                        status: syncResult.payment?.status || candidate.status,
                        gatewayStatus: syncResult.payment?.gatewayStatus || '',
                        changed: syncResult.changed,
                    });
                } catch (err) {
                    errors++;
                    details.push({
                        orderId: candidate.orderId,
                        status: candidate.status,
                        error: err.message,
                    });
                }
            }

            if (i + BATCH_SIZE < candidates.length) {
                await sleep(batchDelayMs);
            }
        }

        console.log(
            `🔄 [PaymentReconciliation] Run complete: checked=${checked}, updated=${updated}, unchanged=${unchanged}, expiredOrphans=${expiredMarkedFailed}, errors=${errors}`
        );

        return {
            skipped: false,
            checked,
            updated,
            unchanged,
            expiredMarkedFailed,
            errors,
            details,
        };
    } catch (err) {
        console.error('❌ [PaymentReconciliation] Fatal job error:', err.message);
        return {
            skipped: false,
            checked,
            updated,
            unchanged,
            expiredMarkedFailed,
            errors: errors + 1,
            error: err.message,
            details,
        };
    } finally {
        isReconciling = false;
    }
};

/**
 * Start periodic payment reconciliation every 3 minutes.
 */
export const startPaymentReconciliationJob = (intervalMs = DEFAULT_RECONCILE_INTERVAL_MS) => {
    if (intervalHandle) return intervalHandle;

    // Initial pass 30 seconds after DB connect
    initialTimerHandle = setTimeout(() => {
        initialTimerHandle = null;
        reconcilePendingPayments().catch(() => {});
    }, 30 * 1000);

    intervalHandle = setInterval(() => {
        reconcilePendingPayments().catch(() => {});
    }, intervalMs);

    console.log(`⏱️ [PaymentReconciliation] Scheduled job active (every ${Math.round(intervalMs / 1000)}s).`);
    return intervalHandle;
};

export const stopPaymentReconciliationJob = () => {
    if (initialTimerHandle) {
        clearTimeout(initialTimerHandle);
        initialTimerHandle = null;
    }
    if (intervalHandle) {
        clearInterval(intervalHandle);
        intervalHandle = null;
    }
};

export default {
    reconcilePendingPayments,
    startPaymentReconciliationJob,
    stopPaymentReconciliationJob,
};
