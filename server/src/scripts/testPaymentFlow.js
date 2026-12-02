/**
 * Automated Payment Flow Verification Suite
 * Exercises Express routes, Mongoose Payment validation, ANZ webhook signature verification,
 * status mapping, PENDING_CAPTURE auto-capture + re-check, reconciliation job, and notifications
 * using an isolated in-memory store and mocked ANZ SDK client (never touches live DB or cards).
 *
 * Run: node server/src/scripts/testPaymentFlow.js
 */
import assert from 'assert';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';

process.env.NODE_ENV = 'production';
process.env.PAYMENT_MODE = 'sandbox';
process.env.ANZ_ENVIRONMENT = 'sandbox';
process.env.ANZ_MERCHANT_ID = 'TestMerchant123';
process.env.ANZ_API_KEY = 'test_api_key_123456';
process.env.ANZ_API_SECRET = 'test_api_secret_123456';
process.env.ANZ_WEBHOOK_SECRET = 'test_webhook_secret_key_xyz';
process.env.FRONTEND_URL = 'https://www.aussiesmartenergy.com.au';
process.env.ANZ_REQUEST_TIMEOUT_MS = '250';
process.env.DISABLE_PAYMENT_RATE_LIMIT = 'true';

const Payment = (await import('../models/Payment.js')).default;
const Enquiry = (await import('../models/Enquiry.js')).default;
const paymentRoutes = (await import('../routes/paymentRoutes.js')).default;
const healthRoutes = (await import('../routes/healthRoutes.js')).default;
const paymentController = await import('../controllers/paymentController.js');
const anzService = await import('../services/anzWorldlineService.js');
const {
    default: connectDB,
    __setDatabaseReadyForTests,
} = await import('../config/db.js');
const {
    reconcilePendingPayments,
    startPaymentReconciliationJob,
    stopPaymentReconciliationJob,
} = await import('../services/paymentReconciliationService.js');
const { __setNotificationSenderForTests } = await import('../services/paymentNotificationService.js');

// ── In-memory Mongoose-backed test store ────────────────────────────────────────
const paymentsStore = new Map();

const matchesFilter = (doc, filter = {}) => {
    for (const [k, v] of Object.entries(filter)) {
        if (k === '$or') {
            if (!v.some((sub) => matchesFilter(doc, sub))) return false;
            continue;
        }
        if (k === '$and') {
            if (!v.every((sub) => matchesFilter(doc, sub))) return false;
            continue;
        }
        if (k === 'customer.email') {
            if (doc.customer?.email !== v) return false;
            continue;
        }
        const val = doc[k];
        if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
            if (v.$exists === false && val !== undefined) return false;
            if (v.$ne !== undefined && val === v.$ne) return false;
            if (v.$nin && v.$nin.includes(val ?? '')) return false;
            if (v.$gte && (!val || new Date(val) < new Date(v.$gte))) return false;
            if (v.$lte && (!val || new Date(val) > new Date(v.$lte))) return false;
            if (v.$lt && (!val || new Date(val) >= new Date(v.$lt))) return false;
            continue;
        }
        if (v === null) {
            if (val !== null && val !== undefined) return false;
            continue;
        }
        if (val !== v) return false;
    }
    return true;
};

const wrapQuery = (res) => {
    const p = Promise.resolve(res);
    p.sort = () => p;
    p.limit = () => p;
    return p;
};

Payment.prototype.save = async function () {
    await this.validate();
    if (this.idempotencyKey) {
        for (const [id, existing] of paymentsStore.entries()) {
            if (id !== String(this._id) && existing.idempotencyKey === this.idempotencyKey) {
                const dupErr = new Error(`E11000 duplicate key error collection: payments index: idempotencyKey_1 dup key: { idempotencyKey: "${this.idempotencyKey}" }`);
                dupErr.code = 11000;
                throw dupErr;
            }
        }
    }
    const now = new Date();
    if (!this.createdAt) this.createdAt = now;
    this.updatedAt = now;
    paymentsStore.set(String(this._id), this);
    return this;
};

Payment.findById = (id) => wrapQuery(paymentsStore.get(String(id)) || null);

Payment.findOne = (filter = {}) => {
    const all = Array.from(paymentsStore.values()).filter((d) => matchesFilter(d, filter));
    all.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return wrapQuery(all[0] || null);
};

Payment.find = (filter = {}) => {
    const all = Array.from(paymentsStore.values()).filter((d) => matchesFilter(d, filter));
    all.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    return wrapQuery(all);
};

Payment.findOneAndUpdate = async (filter = {}, update = {}) => {
    const doc = await Payment.findOne(filter);
    if (!doc) return null;
    if (update.$set) {
        Object.assign(doc, update.$set);
    }
    await doc.save();
    return doc;
};

Payment.updateMany = async (filter = {}, update = {}) => {
    const docs = await Payment.find(filter);
    let modifiedCount = 0;
    for (const doc of docs) {
        if (update.$set) Object.assign(doc, update.$set);
        await doc.save();
        modifiedCount++;
    }
    return { modifiedCount };
};

Enquiry.create = async (data) => data;

// ── Express test server ─────────────────────────────────────────────────────────
const app = express();
app.use(express.json({
    verify: (req, _res, buf) => {
        if (req.originalUrl && req.originalUrl.startsWith('/api/payments/webhook')) {
            req.rawBody = buf;
        }
    },
}));
app.use('/api/health', healthRoutes);
app.use('/api/payments', paymentRoutes);

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

const apiCall = async (method, path, body = null, headers = {}) => {
    const raw = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
    const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
            ...(raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...headers,
        },
        body: raw,
    });
    const json = await res.json();
    return { status: res.status, json };
};

const signWebhook = (payloadStr, secret = process.env.ANZ_WEBHOOK_SECRET, keyId = 'key-1') => ({
    'X-GCS-Signature': crypto.createHmac('sha256', secret).update(Buffer.from(payloadStr, 'utf8')).digest('base64'),
    'X-GCS-KeyId': keyId,
});

// ── Mock ANZ SDK & Email Sender ─────────────────────────────────────────────────
let mockState = {};
let sentEmails = [];

const resetMocks = () => {
    sentEmails = [];
    mockState = {
        createCount: 0,
        createDelayMs: 0,
        getCheckoutCount: 0,
        getPaymentCount: 0,
        captureCount: 0,
        checkoutBehavior: null,
        paymentBehavior: null,
        captureBehavior: null,
    };
};

__setNotificationSenderForTests(async (payload) => {
    sentEmails.push(payload);
    return true;
});

anzService.__setSdkClientForTests({
    hostedCheckout: {
        createHostedCheckout: async (_merchantId, reqBody) => {
            mockState.createCount += 1;
            if (mockState.createDelayMs > 0) {
                await new Promise((r) => setTimeout(r, mockState.createDelayMs));
            }
            const id = `hc_test_${mockState.createCount}_${Date.now()}`;
            return {
                status: 201,
                isSuccess: true,
                body: {
                    hostedCheckoutId: id,
                    partialRedirectUrl: `checkout/${id}`,
                    RETURNMAC: 'ret_mac_test',
                    merchantReference: reqBody.order.references.merchantReference,
                },
            };
        },
        getHostedCheckout: async (_merchantId, hcId) => {
            mockState.getCheckoutCount += 1;
            if (typeof mockState.checkoutBehavior === 'function') {
                return mockState.checkoutBehavior(hcId);
            }
            return { status: 200, isSuccess: true, body: { status: 'IN_PROGRESS' } };
        },
    },
    payments: {
        getPayment: async (_merchantId, txnId) => {
            mockState.getPaymentCount += 1;
            if (typeof mockState.paymentBehavior === 'function') {
                return mockState.paymentBehavior(txnId);
            }
            return {
                status: 200,
                isSuccess: true,
                body: { id: txnId, status: 'CAPTURED', statusOutput: { statusCategory: 'COMPLETED', statusCode: 9 } },
            };
        },
        capturePayment: async (_merchantId, txnId) => {
            mockState.captureCount += 1;
            if (typeof mockState.captureBehavior === 'function') {
                return mockState.captureBehavior(txnId);
            }
            return {
                status: 202,
                isSuccess: true,
                body: { id: `${txnId}_cap`, status: 'CAPTURE_REQUESTED' },
            };
        },
    },
});

const baseCustomer = {
    firstName: 'Alex',
    lastName: 'Taylor',
    email: 'alex.taylor@example.com',
    phone: '0412345678',
    address: '10 George St Sydney',
    amount: 2499,
    projectNumber: 'PRJ-1001',
};

const results = [];
const runTest = async (name, fn) => {
    paymentsStore.clear();
    resetMocks();
    __setDatabaseReadyForTests(true);
    await fn();
    results.push(`PASS: ${name}`);
};

try {
    // 1. Webhook arrives BEFORE customer returns to /payment/result
    await runTest('1. Webhook arrives before customer returns', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-1' });
        assert.strictEqual(created.status, 201);
        const { paymentId, hostedCheckoutId } = created.json.data;

        const payload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_before_1',
            type: 'payment.paid',
            payment: {
                id: 'txn_before_1',
                status: 'PAID',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });

        const wh = await apiCall('POST', '/api/payments/webhook', payload, signWebhook(payload));
        assert.strictEqual(wh.status, 200);
        await paymentController.__flushPendingWebhooksForTests();

        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
        assert.strictEqual(paymentsStore.get(paymentId).gatewayStatus, 'PAID');
        assert.strictEqual(paymentsStore.get(paymentId).confirmationEmailSent, true);
        assert.strictEqual(sentEmails.length, 1);

        // Customer later loads /payment/result
        const statusRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(statusRes.status, 200);
        assert.strictEqual(statusRes.json.data.status, 'SUCCESS');
        assert.strictEqual(statusRes.json.data.verificationState, 'verified');
        assert.strictEqual(mockState.getCheckoutCount, 0);
        assert.strictEqual(sentEmails.length, 1); // No duplicate email
    });

    // 2. Customer returns BEFORE webhook arrives (intermediate status -> later webhook resolves)
    await runTest('2. Return before webhook (intermediate PENDING -> webhook SUCCESS)', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-2' });
        const { paymentId, hostedCheckoutId } = created.json.data;

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    paymentStatusCategory: 'PENDING_PAYMENT',
                    payment: { id: 'txn_return_first', status: 'AUTHORIZATION_REQUESTED' },
                },
            },
        });

        const check1 = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(check1.json.data.status, 'PENDING');
        assert.strictEqual(check1.json.data.gatewayStatus, 'AUTHORIZATION_REQUESTED');
        assert.strictEqual(check1.json.data.verificationState, 'verified');
        assert.strictEqual(sentEmails.length, 0);

        const whPayload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_after_1',
            type: 'payment.captured',
            payment: {
                id: 'txn_return_first',
                status: 'CAPTURED',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });
        const wh = await apiCall('POST', '/api/payments/webhook', whPayload, signWebhook(whPayload));
        assert.strictEqual(wh.status, 200);
        await paymentController.__flushPendingWebhooksForTests();

        const check2 = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(check2.json.data.status, 'SUCCESS');
        assert.strictEqual(sentEmails.length, 1);
    });

    // 3. Webhook missing (e.g. stuck on methodurl.psp-solutions.com) -> reconciliation job recovers it
    await runTest('3. Webhook missing -> background reconciliation job recovers payment & cleans >72h orphans', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-3' });
        const { paymentId } = created.json.data;
        const p = paymentsStore.get(paymentId);
        // Age payment by 5 minutes so it falls in the 2m..72h reconciliation window
        p.createdAt = new Date(Date.now() - 5 * 60 * 1000);
        p.lastVerifiedAt = null;
        p.lastSyncAttemptAt = null;

        // Also create an orphan >72h PENDING with no gateway IDs
        const orphan = new Payment({
            orderId: 'ORD-ANZ-ORPHAN-72H',
            customer: { firstName: 'Orphan', lastName: 'User', email: 'orphan@example.com', phone: '0412345678' },
            amount: 100,
            amountInCents: 10000,
            currency: 'AUD',
            status: 'PENDING',
            hostedCheckoutId: '',
            transactionId: '',
            createdAt: new Date(Date.now() - 75 * 60 * 60 * 1000),
        });
        paymentsStore.set(String(orphan._id), orphan);

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: { payment: { id: 'txn_reconciled_1', status: 'CAPTURED' } },
            },
        });

        const rec = await reconcilePendingPayments({ batchDelayMs: 0 });
        assert.strictEqual(rec.checked, 1);
        assert.strictEqual(rec.expiredMarkedFailed, 1);
        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
        assert.strictEqual(paymentsStore.get(paymentId).transactionId, 'txn_reconciled_1');
        assert.strictEqual(paymentsStore.get(String(orphan._id)).status, 'FAILED');
        assert.strictEqual(sentEmails.length, 1);

        // Multi-instance lock check: running again immediately skips p (already SUCCESS anyway, also cooldown works)
        const rec2 = await reconcilePendingPayments({ batchDelayMs: 0 });
        assert.strictEqual(rec2.checked, 0);
    });

    // 4. Gateway timeout / error -> does NOT alter status, returns verificationState: 'unavailable'
    await runTest('4. Gateway timeout / 503 preserves status and sets verificationState=unavailable', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-4' });
        const { paymentId } = created.json.data;

        mockState.checkoutBehavior = () => new Promise(() => {}); // Hangs beyond 250ms timeout
        const timeoutRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(timeoutRes.status, 200);
        assert.strictEqual(timeoutRes.json.data.status, 'PENDING');
        assert.strictEqual(timeoutRes.json.data.verificationState, 'unavailable');
        assert.strictEqual(timeoutRes.json.data.verificationDelayed, true);
        assert.ok(paymentsStore.get(paymentId).lastGatewayError.includes('timed out'));

        // HTTP 503 isSuccess: false
        mockState.checkoutBehavior = () => ({
            status: 503,
            isSuccess: false,
            body: { errors: [{ id: 'SERVICE_UNAVAILABLE', message: 'Gateway down' }] },
        });
        const errRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(errRes.status, 200);
        assert.strictEqual(errRes.json.data.status, 'PENDING');
        assert.strictEqual(errRes.json.data.verificationState, 'unavailable');
    });

    // 5. PENDING_CAPTURE auto-capture + post-capture re-check
    await runTest('5. PENDING_CAPTURE auto-captures once and re-checks via GetPayment', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-5' });
        const { paymentId } = created.json.data;

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_auth_cap_1',
                        status: 'PENDING_CAPTURE',
                        statusOutput: { isAuthorized: true },
                    },
                },
            },
        });
        mockState.paymentBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: { id: 'txn_auth_cap_1', status: 'CAPTURED', statusOutput: { statusCategory: 'COMPLETED', statusCode: 9 } },
        });

        const [r1, r2] = await Promise.all([
            apiCall('GET', `/api/payments/${paymentId}/status`),
            apiCall('GET', `/api/payments/${paymentId}/status`),
        ]);
        assert.strictEqual(r1.json.data.status, 'SUCCESS');
        assert.strictEqual(r2.json.data.status, 'SUCCESS');
        assert.strictEqual(mockState.captureCount, 1);
        assert.strictEqual(mockState.getPaymentCount, 1);
        assert.strictEqual(sentEmails.length, 1);
    });

    // 6. Duplicate webhook, invalid signature, and stale webhook protection
    await runTest('6. Duplicate webhook, invalid signature, and stale webhook protection', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-6' });
        const { paymentId, hostedCheckoutId } = created.json.data;

        const paidPayload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_dup_check',
            type: 'payment.paid',
            payment: {
                id: 'txn_dup_check',
                status: 'PAID',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });

        // Invalid signature -> 400
        const badSig = await apiCall('POST', '/api/payments/webhook', paidPayload, {
            'X-GCS-Signature': 'invalid_sig',
            'X-GCS-KeyId': 'key-1',
        });
        assert.strictEqual(badSig.status, 400);
        assert.strictEqual(paymentsStore.get(paymentId).status, 'PENDING');

        // Valid webhook -> 200 immediate ACK + updates DB + sends 1 email
        const ok1 = await apiCall('POST', '/api/payments/webhook', paidPayload, signWebhook(paidPayload));
        assert.strictEqual(ok1.status, 200);
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
        assert.strictEqual(sentEmails.length, 1);

        // Duplicate webhook -> 200, ignored idempotently, no 2nd email
        const okDup = await apiCall('POST', '/api/payments/webhook', paidPayload, signWebhook(paidPayload));
        assert.strictEqual(okDup.status, 200);
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(sentEmails.length, 1);

        // Stale intermediate webhook -> never downgrades SUCCESS
        const stalePayload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_stale_99',
            type: 'payment.authorization_requested',
            payment: {
                id: 'txn_dup_check',
                status: 'AUTHORIZATION_REQUESTED',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });
        await apiCall('POST', '/api/payments/webhook', stalePayload, signWebhook(stalePayload));
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
    });

    // 7. Explicit ANZ status mapping & GET /api/health/live
    await runTest('7. Explicit ANZ status mapping & /api/health/live', async () => {
        const m = anzService.mapWorldlineStatusToInternal;
        assert.strictEqual(m('PAID', {}), 'SUCCESS');
        assert.strictEqual(m('CAPTURED', {}), 'SUCCESS');

        for (const pending of ['CREATED', 'REDIRECTED', 'PENDING_PAYMENT', 'PENDING_COMPLETION', 'AUTHORIZATION_REQUESTED', 'CAPTURE_REQUESTED', 'IN_PROGRESS', 'PAYMENT_CREATED', 'PENDING_CAPTURE']) {
            assert.strictEqual(m(pending, { createdPaymentOutput: { payment: { status: pending }, paymentStatusCategory: 'SUCCESSFUL' } }), 'PENDING', `Expected PENDING for ${pending}`);
        }

        for (const failed of ['REJECTED', 'REJECTED_CAPTURE', 'CLIENT_NOT_ELIGIBLE_FOR_SELECTED_PAYMENT_PRODUCT', 'EXPIRED_NO_SESSION', 'NO_CHECKOUT_SESSION']) {
            assert.strictEqual(m(failed, {}), 'FAILED', `Expected FAILED for ${failed}`);
        }

        for (const cancelled of ['CANCELLED', 'CANCELLED_BY_CONSUMER', 'REVERSED']) {
            assert.strictEqual(m(cancelled, {}), 'CANCELLED', `Expected CANCELLED for ${cancelled}`);
        }

        for (const refunded of ['REFUNDED', 'REFUND_REQUESTED']) {
            assert.strictEqual(m(refunded, {}), 'REFUNDED', `Expected REFUNDED for ${refunded}`);
        }

        const liveRes = await apiCall('GET', '/api/health/live');
        assert.strictEqual(liveRes.status, 200);
        assert.strictEqual(liveRes.json.status, 'alive');
    });

    // 8. Bug 1: Webhook refund.rejected ordering preserves SUCCESS and never maps to REFUNDED/SUCCESS/FAILED
    await runTest('8. Refund rejected webhook ordering preserves SUCCESS and avoids FAILED/SUCCESS/REFUNDED mapping', async () => {
        const m = anzService.mapWorldlineStatusToInternal;
        assert.strictEqual(
            m('refund.rejected', { refund: { status: 'REJECTED' } }),
            'REFUND_REJECTED'
        );
        assert.strictEqual(
            m('refund.rejected', {
                payment: { id: 'txn_rf_1', status: 'CAPTURED', statusOutput: { statusCategory: 'COMPLETED', statusCode: 9 } },
                refund: { id: 'rf_1', status: 'REJECTED' },
            }),
            'REFUND_REJECTED'
        );
        assert.strictEqual(m('payment.refund_rejected', {}), 'REFUND_REJECTED');
        assert.strictEqual(m('refund.cancelled', { refund: { status: 'CANCELLED' } }), 'REFUND_REJECTED');
        assert.strictEqual(m('payment.refunded', { payment: { status: 'REFUNDED' } }), 'REFUNDED');

        // Settled SUCCESS payment receiving signed refund.rejected webhook must stay SUCCESS & retain gatewayStatus=CAPTURED
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-8-succ' });
        const { paymentId, orderId, hostedCheckoutId } = created.json.data;

        const paidPayload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_8_paid',
            type: 'payment.captured',
            payment: {
                id: 'txn_8_cap',
                status: 'CAPTURED',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });
        await apiCall('POST', '/api/payments/webhook', paidPayload, signWebhook(paidPayload));
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
        assert.strictEqual(paymentsStore.get(paymentId).gatewayStatus, 'CAPTURED');

        const refundRejectedPayload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_8_refund_rej',
            type: 'refund.rejected',
            refund: {
                id: 'rf_8_1',
                status: 'REJECTED',
                refundOutput: { references: { merchantReference: orderId } },
            },
        });
        const rejRes = await apiCall('POST', '/api/payments/webhook', refundRejectedPayload, signWebhook(refundRejectedPayload));
        assert.strictEqual(rejRes.status, 200);
        await paymentController.__flushPendingWebhooksForTests();

        const updatedSuccess = paymentsStore.get(paymentId);
        assert.strictEqual(updatedSuccess.status, 'SUCCESS');
        assert.strictEqual(updatedSuccess.gatewayStatus, 'CAPTURED');
        assert.strictEqual(updatedSuccess.transactionId, 'txn_8_cap');
        assert.ok(updatedSuccess.processedWebhookIds.includes('evt_8_refund_rej'));

        // A PENDING payment receiving refund.rejected must remain PENDING (neither SUCCESS, FAILED, nor REFUNDED)
        const pendingCreated = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-8-pend' });
        const pendId = pendingCreated.json.data.paymentId;
        const pendRefundRej = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_8_pend_rej',
            type: 'refund.rejected',
            refund: {
                id: 'rf_8_2',
                status: 'REJECTED',
                refundOutput: { references: { merchantReference: pendingCreated.json.data.orderId } },
            },
        });
        await apiCall('POST', '/api/payments/webhook', pendRefundRej, signWebhook(pendRefundRej));
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(pendId).status, 'PENDING');
    });

    // 9. Bug 2: Concurrent idempotencyKey coalescing and E11000 duplicate-key conflict handling
    await runTest('9. Simultaneous duplicate createPayment requests coalesce to one checkout session & handle E11000', async () => {
        mockState.createDelayMs = 40;
        const idemKey = 'idem_concurrent_1';

        const [r1, r2, r3] = await Promise.all([
            apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: idemKey }),
            apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: idemKey }),
            apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: idemKey }),
        ]);

        assert.strictEqual(mockState.createCount, 1);
        assert.strictEqual(paymentsStore.size, 1);

        const statuses = [r1.status, r2.status, r3.status].sort();
        assert.deepStrictEqual(statuses, [200, 200, 201]);
        assert.strictEqual(r1.json.data.paymentId, r2.json.data.paymentId);
        assert.strictEqual(r2.json.data.paymentId, r3.json.data.paymentId);
        assert.strictEqual(r1.json.data.hostedCheckoutId, r2.json.data.hostedCheckoutId);
        assert.strictEqual(r1.json.data.redirectUrl, r3.json.data.redirectUrl);

        // Simulate cross-instance E11000 uniqueness conflict while original record already exists
        const origFindOne = Payment.findOne;
        let skipFirstFind = true;
        Payment.findOne = (filter = {}) => {
            if (skipFirstFind && filter.idempotencyKey === idemKey) {
                skipFirstFind = false;
                const p = Promise.resolve(null);
                p.sort = () => p;
                p.limit = () => p;
                return p;
            }
            return origFindOne(filter);
        };
        try {
            const conflictRes = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: idemKey });
            assert.strictEqual(conflictRes.status, 200);
            assert.strictEqual(conflictRes.json.reusedSession, true);
            assert.strictEqual(conflictRes.json.data.hostedCheckoutId, r1.json.data.hostedCheckoutId);
            assert.strictEqual(mockState.createCount, 1);
        } finally {
            Payment.findOne = origFindOne;
        }
    });

    // 10. Bug 3: Database startup readiness guard, single-flight reconnect, and reconciler singleton
    await runTest('10. DB readiness guard returns 503 when disconnected, deduplicates connectDB retries & reconciler job', async () => {
        // 10a. Payment endpoints blocked with 503 while DB is not ready; /health/live stays 200 & /health/ready stays 503
        __setDatabaseReadyForTests(false);
        const liveWhileDown = await apiCall('GET', '/api/health/live');
        assert.strictEqual(liveWhileDown.status, 200);
        const readyWhileDown = await apiCall('GET', '/api/health/ready');
        assert.strictEqual(readyWhileDown.status, 503);

        const blockedCreate = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-10-down' });
        assert.strictEqual(blockedCreate.status, 503);
        assert.strictEqual(blockedCreate.json.retryable, true);

        const blockedWebhook = await apiCall('POST', '/api/payments/webhook', '{}', signWebhook('{}'));
        assert.strictEqual(blockedWebhook.status, 503);

        const skippedRec = await reconcilePendingPayments({ forceAll: true, batchDelayMs: 0 });
        assert.strictEqual(skippedRec.skipped, true);

        // 10b. Single-flight connectDB & non-hanging failure recovery
        const origConnect = mongoose.connect;
        let connectCalls = 0;
        mongoose.connect = async () => {
            connectCalls += 1;
            await new Promise((r) => setTimeout(r, 30));
            throw new Error('Simulated transient Atlas timeout');
        };
        try {
            const [c1, c2] = await Promise.all([
                connectDB({ autoRetry: false }),
                connectDB({ autoRetry: false }),
            ]);
            assert.strictEqual(connectCalls, 1);
            assert.strictEqual(c1, false);
            assert.strictEqual(c2, false);
        } finally {
            mongoose.connect = origConnect;
        }

        // 10c. Reconciler job singleton prevents duplicate intervals
        const h1 = startPaymentReconciliationJob(60000);
        const h2 = startPaymentReconciliationJob(60000);
        assert.strictEqual(h1, h2);
        stopPaymentReconciliationJob();
    });

    console.log(results.join('\n'));
    console.log(`\nALL ${results.length}/10 TEST SUITES PASSED.`);
} finally {
    stopPaymentReconciliationJob();
    __setDatabaseReadyForTests(null);
    server.close();
}
