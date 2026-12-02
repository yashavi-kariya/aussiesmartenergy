import Payment from '../models/Payment.js';
import {
    getHostedCheckoutStatus,
    getPaymentByIdFromGateway,
} from './anzWorldlineService.js';
import {
    notifyCustomerPaymentSuccess,
    notifyAdminPaymentAlert,
} from './paymentNotificationService.js';

// In-flight verification coalescing to prevent duplicate gateway calls and duplicate captures
const inFlightSyncs = new Map();

export const coalesceSync = async (key, fn) => {
    if (inFlightSyncs.has(key)) {
        return inFlightSyncs.get(key);
    }
    const promise = (async () => {
        try {
            return await fn();
        } finally {
            inFlightSyncs.delete(key);
        }
    })();
    inFlightSyncs.set(key, promise);
    return promise;
};

/**
 * Enforce strict payment state precedence so confirmed payments are never downgraded
 * by stale responses or out-of-order webhooks.
 */
export const canTransitionStatus = (currentStatus, nextStatus) => {
    if (!nextStatus || currentStatus === nextStatus) return false;

    if (currentStatus === 'REFUNDED') {
        return false;
    }
    if (currentStatus === 'SUCCESS') {
        return nextStatus === 'REFUNDED';
    }
    if (currentStatus === 'FAILED' || currentStatus === 'CANCELLED') {
        return nextStatus === 'SUCCESS' || nextStatus === 'REFUNDED';
    }
    if (currentStatus === 'PENDING') {
        return ['SUCCESS', 'FAILED', 'CANCELLED', 'REFUNDED'].includes(nextStatus);
    }
    return false;
};

/**
 * Synchronize a payment document with ANZ Worldline inside a coalesced critical section.
 * Never overwrites payment.status on gateway errors or timeouts.
 */
export const syncPaymentWithGateway = async (payment, queryParams = {}, { allowReverifyTerminal = false } = {}) => {
    const syncKey = String(payment._id);
    return coalesceSync(syncKey, async () => {
        const freshPayment = await Payment.findById(payment._id);
        if (!freshPayment) {
            return { payment, verificationState: 'verified', verificationDelayed: false, changed: false };
        }

        if (!allowReverifyTerminal && (freshPayment.status === 'SUCCESS' || freshPayment.status === 'REFUNDED')) {
            if (freshPayment.status === 'SUCCESS' && !freshPayment.confirmationEmailSent) {
                await notifyCustomerPaymentSuccess(freshPayment).catch(() => {});
            }
            return { payment: freshPayment, verificationState: 'verified', verificationDelayed: false, changed: false };
        }

        const options = {
            existingTransactionId: freshPayment.transactionId || '',
            alreadyCaptured: Boolean(
                freshPayment.capturedAt ||
                freshPayment.captureRequested ||
                freshPayment.status === 'SUCCESS'
            ),
        };

        let statusResult;
        try {
            if (freshPayment.hostedCheckoutId) {
                statusResult = await getHostedCheckoutStatus(freshPayment.hostedCheckoutId, queryParams, options);
            } else if (freshPayment.transactionId) {
                statusResult = await getPaymentByIdFromGateway(freshPayment.transactionId, options);
            } else {
                return { payment: freshPayment, verificationState: 'verified', verificationDelayed: false, changed: false };
            }
        } catch (gatewayErr) {
            // Preserve last known status; only record diagnostics and verification timestamp
            freshPayment.lastGatewayError = gatewayErr.message || 'Gateway verification unavailable';
            freshPayment.lastVerifiedAt = new Date();
            await freshPayment.save().catch(() => {});
            throw gatewayErr;
        }

        const previousStatus = freshPayment.status;

        if (statusResult.captureTriggered) {
            freshPayment.captureRequested = true;
            freshPayment.capturedAt = freshPayment.capturedAt || new Date();
        }

        if (canTransitionStatus(freshPayment.status, statusResult.status)) {
            freshPayment.status = statusResult.status;
        }

        if (statusResult.transactionId && (!freshPayment.transactionId || statusResult.status === 'SUCCESS')) {
            freshPayment.transactionId = statusResult.transactionId;
        }

        if (statusResult.rawStatus) {
            freshPayment.gatewayStatus = String(statusResult.rawStatus);
        }

        if (statusResult.response) {
            freshPayment.rawResponse = statusResult.response;
        }

        freshPayment.lastVerifiedAt = new Date();
        freshPayment.lastGatewayError = statusResult.captureError || '';

        await freshPayment.save();

        if (freshPayment.status === 'SUCCESS') {
            await notifyCustomerPaymentSuccess(freshPayment).catch(() => {});
        } else if (freshPayment.status === 'FAILED' && previousStatus !== 'FAILED') {
            await notifyAdminPaymentAlert(freshPayment, 'FAILED').catch(() => {});
        }

        return {
            payment: freshPayment,
            verificationState: 'verified',
            verificationDelayed: false,
            changed: previousStatus !== freshPayment.status,
            previousStatus,
        };
    });
};

export default {
    coalesceSync,
    canTransitionStatus,
    syncPaymentWithGateway,
};
