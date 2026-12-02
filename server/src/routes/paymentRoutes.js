import express from 'express';
import {
    createPayment,
    getPaymentStatus,
    handleWebhook,
    getAdminPayments,
    syncPaymentStatus,
    syncAllPendingPayments,
} from '../controllers/paymentController.js';
import { protectAdmin } from '../middleware/auth.js';
import { requireDatabaseReady } from '../config/db.js';

const router = express.Router();

/**
 * Lightweight in-memory sliding-window rate limiter for public payment endpoints.
 * Keeps /webhook exempt so ANZ Worldline notifications are never throttled.
 */
const createRateLimiter = ({ windowMs, maxRequests, message }) => {
    const hits = new Map();

    return (req, res, next) => {
        if (process.env.DISABLE_PAYMENT_RATE_LIMIT === 'true') {
            return next();
        }

        const key = req.ip || req.socket?.remoteAddress || 'unknown';
        const now = Date.now();
        const cutoff = now - windowMs;

        const timestamps = (hits.get(key) || []).filter((ts) => ts > cutoff);
        if (timestamps.length >= maxRequests) {
            return res.status(429).json({
                success: false,
                message,
            });
        }

        timestamps.push(now);
        hits.set(key, timestamps);

        // Periodic cleanup to keep memory bounded
        if (hits.size > 5000) {
            for (const [k, list] of hits.entries()) {
                if (!list.some((ts) => ts > cutoff)) {
                    hits.delete(k);
                }
            }
        }

        return next();
    };
};

const createPaymentLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000, // 10 minutes
    maxRequests: 20,
    message: 'Too many payment requests from this IP. Please wait a few minutes and try again.',
});

const statusCheckLimiter = createRateLimiter({
    windowMs: 5 * 60 * 1000, // 5 minutes
    maxRequests: 60,
    message: 'Too many payment status requests. Please wait briefly and try again.',
});

// Guard all payment endpoints until MongoDB is ready
router.use(requireDatabaseReady);

// Public Payment Routes
router.post('/create', createPaymentLimiter, createPayment);
router.get('/:paymentId/status', statusCheckLimiter, getPaymentStatus);
router.post('/webhook', handleWebhook);

// Protected Admin Payment Management Routes
router.get('/admin/all', protectAdmin, getAdminPayments);
router.post('/admin/sync-pending', protectAdmin, syncAllPendingPayments);
router.post('/:paymentId/sync', protectAdmin, syncPaymentStatus);

export default router;
