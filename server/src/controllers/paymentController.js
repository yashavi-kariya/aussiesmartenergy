import Payment from '../models/Payment.js';
import Enquiry from '../models/Enquiry.js';
import {
    createHostedCheckoutSession,
    mapWorldlineStatusToInternal,
    verifyAndParseWebhook,
} from '../services/anzWorldlineService.js';
import {
    coalesceSync,
    canTransitionStatus,
    syncPaymentWithGateway,
} from '../services/paymentSyncService.js';
import { reconcilePendingPayments } from '../services/paymentReconciliationService.js';
import {
    notifyCustomerPaymentSuccess,
    notifyAdminPaymentAlert,
} from '../services/paymentNotificationService.js';

export { canTransitionStatus, syncPaymentWithGateway };

const pendingWebhookJobs = new Set();

export const __flushPendingWebhooksForTests = async () => {
    while (pendingWebhookJobs.size > 0) {
        await Promise.all(Array.from(pendingWebhookJobs));
    }
};

// Server-side Package Price Directory for Validation
const PACKAGE_PRICES = {
    '24kwh': 2499,
    '32kwh': 3499,
    '40kwh': 4499,
    '6.6kw-24kwh': 4999,
    '10kw-32kwh': 6999,
    '13.3kw-40kwh': 8999,
    'goodwe-24kwh': 2499,
    'goodwe-32kwh': 3499,
    'goodwe-40kwh': 4499,
};

const formatPaymentResponse = (payment, extra = {}) => ({
    paymentId: payment._id,
    orderId: payment.orderId,
    projectNumber: payment.projectNumber || '',
    status: payment.status,
    gatewayStatus: payment.gatewayStatus || '',
    transactionId: payment.transactionId || '',
    amount: payment.amount,
    currency: payment.currency,
    customer: {
        firstName: payment.customer?.firstName || '',
    },
    packageDetails: payment.packageDetails,
    lastVerifiedAt: payment.lastVerifiedAt || null,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
    ...extra,
});

/**
 * Create a new Payment order and ANZ Worldline Hosted Checkout Session
 * @route POST /api/payments/create
 */
export const createPayment = async (req, res, next) => {
    try {
        const {
            firstName,
            lastName,
            email,
            phone,
            address,
            amount,
            projectNumber,
            currency = 'AUD',
            packageDetails = {},
        } = req.body;

        const idempotencyKey = String(req.body.idempotencyKey || req.get('x-idempotency-key') || '').trim();

        // Input validation
        if (!firstName || !lastName || !email || !phone) {
            return res.status(400).json({
                success: false,
                message: 'First name, last name, email, and phone number are required.',
            });
        }

        if (/\d/.test(firstName) || /\d/.test(lastName)) {
            return res.status(400).json({
                success: false,
                message: 'First name and last name cannot contain numeric digits.',
            });
        }

        if (/[a-zA-Z]/.test(phone)) {
            return res.status(400).json({
                success: false,
                message: 'Phone number cannot contain alphabetic letters.',
            });
        }

        const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
        if (email.includes(',') || email.includes(';') || (email.match(/@/g) || []).length > 1 || !emailRegex.test(email.trim())) {
            return res.status(400).json({
                success: false,
                message: 'Only a single valid email address is allowed.',
            });
        }

        // Server-side amount validation
        const rawAmount = amount !== undefined && amount !== null && amount !== '' ? amount : packageDetails.price;
        let validatedAmount = Number(rawAmount);

        const pkgId = (packageDetails.packageId || '').toLowerCase();
        if (pkgId && PACKAGE_PRICES[pkgId]) {
            validatedAmount = PACKAGE_PRICES[pkgId];
        }

        if (!validatedAmount || isNaN(validatedAmount) || validatedAmount <= 0) {
            return res.status(400).json({
                success: false,
                message: 'A valid payment amount is required.',
            });
        }

        if (validatedAmount > 100000) {
            return res.status(400).json({
                success: false,
                message: 'Payment amount cannot exceed $100,000.00 AUD.',
            });
        }

        const normalizedCurrency = String(currency || 'AUD').trim().toUpperCase();
        if (normalizedCurrency !== 'AUD') {
            return res.status(400).json({
                success: false,
                message: 'Only AUD currency is supported.',
            });
        }

        const amountInCents = Math.round(validatedAmount * 100);
        if (amountInCents < 100) {
            return res.status(400).json({
                success: false,
                message: 'Minimum payment amount is $1.00 AUD.',
            });
        }
        const normalizedEmail = email.trim().toLowerCase();
        const normalizedProjectNumber = (projectNumber || '').trim();

const buildExistingKeyOutcome = (existing) => {
    if (!existing) return null;

    if (existing.status === 'SUCCESS') {
        return {
            httpStatus: 409,
            created: false,
            body: {
                success: false,
                alreadyPaid: true,
                message: 'This payment has already been completed.',
                data: {
                    paymentId: existing._id,
                    orderId: existing.orderId,
                    status: existing.status,
                },
            },
        };
    }

    if (existing.status === 'PENDING' && existing.redirectUrl) {
        return {
            httpStatus: 200,
            created: false,
            body: {
                success: true,
                reusedSession: true,
                message: 'Existing checkout session reused.',
                data: {
                    paymentId: existing._id,
                    orderId: existing.orderId,
                    hostedCheckoutId: existing.hostedCheckoutId,
                    redirectUrl: existing.redirectUrl,
                    amount: existing.amount,
                    currency: existing.currency,
                    isMock: Boolean(existing.rawResponse?.isMock),
                },
            },
        };
    }

    if (existing.status === 'PENDING') {
        return {
            httpStatus: 409,
            created: false,
            body: {
                success: false,
                inProgress: true,
                message: 'Payment initialization is already in progress. Please wait a moment and try again.',
                data: {
                    paymentId: existing._id,
                    orderId: existing.orderId,
                    status: existing.status,
                },
            },
        };
    }

    return null;
};

const resolveDuplicateKeyConflict = async (idempotencyKey) => {
    if (!idempotencyKey) return null;

    let existing = await Payment.findOne({ idempotencyKey });
    if (existing && existing.status === 'PENDING' && !existing.redirectUrl) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        existing = await Payment.findOne({ idempotencyKey });
    }

    return buildExistingKeyOutcome(existing);
};

        // Idempotency / duplicate payment guard coalesced across concurrent identical requests
        const lockKey = idempotencyKey
            ? `create:idem:${idempotencyKey}`
            : `create:anon:${normalizedEmail}:${amountInCents}:${normalizedProjectNumber}`;

        let isLeader = false;
        const outcome = await coalesceSync(lockKey, async () => {
            isLeader = true;

            if (idempotencyKey) {
                const existingByKey = await Payment.findOne({ idempotencyKey });
                if (existingByKey) {
                    const existingOutcome = buildExistingKeyOutcome(existingByKey);
                    if (existingOutcome) {
                        return existingOutcome;
                    }
                    // Previous attempt with this key failed or was cancelled; clear key so retry can create a fresh session
                    existingByKey.idempotencyKey = undefined;
                    await existingByKey.save();
                }
            } else {
                // Fallback guard against rapid accidental double-POSTs within 15 seconds
                const recentCutoff = new Date(Date.now() - 15000);
                const recentPending = await Payment.findOne({
                    'customer.email': normalizedEmail,
                    amountInCents,
                    projectNumber: normalizedProjectNumber,
                    status: 'PENDING',
                    redirectUrl: { $ne: '' },
                    createdAt: { $gte: recentCutoff },
                }).sort({ createdAt: -1 });

                if (recentPending) {
                    return buildExistingKeyOutcome(recentPending);
                }
            }

            const orderId = `ORD-ANZ-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;

            // Step 1: Create PENDING payment record in database
            const paymentData = {
                orderId,
                projectNumber: normalizedProjectNumber,
                customer: {
                    firstName: firstName.trim(),
                    lastName: lastName.trim(),
                    email: normalizedEmail,
                    phone: phone.trim(),
                    address: (address || '').trim(),
                },
                amount: validatedAmount,
                amountInCents,
                currency: normalizedCurrency,
                status: 'PENDING',
                packageDetails: {
                    title: packageDetails.title || 'Solar / Battery Package',
                    packageId: packageDetails.packageId || 'custom',
                    formType: packageDetails.formType || 'general',
                    description: packageDetails.description || '',
                },
            };
            if (idempotencyKey) {
                paymentData.idempotencyKey = idempotencyKey;
            }

            const payment = new Payment(paymentData);
            try {
                await payment.save();
            } catch (saveErr) {
                const isDupKey =
                    saveErr?.code === 11000 ||
                    saveErr?.code === 11001 ||
                    String(saveErr?.message || '').includes('E11000');
                if (isDupKey && idempotencyKey) {
                    const conflictOutcome = await resolveDuplicateKeyConflict(idempotencyKey);
                    if (conflictOutcome) {
                        return conflictOutcome;
                    }
                }
                throw saveErr;
            }

            // Step 1b: Create matching Enquiry record for Admin Dashboard
            try {
                await Enquiry.create({
                    firstName: firstName.trim(),
                    lastName: lastName.trim(),
                    email: normalizedEmail,
                    phone: phone.trim(),
                    address: (address || '').trim(),
                    message: `Pay Online Payment: $${validatedAmount} AUD (Ref: ${normalizedProjectNumber || orderId})`,
                    formType: packageDetails.formType || 'finance-plan',
                    source: 'website',
                });
            } catch (eErr) {
                console.warn('⚠️ Could not save matching enquiry record:', eErr.message);
            }

            // Step 2: Build Return URL for ANZ Hosted Checkout
            const reqOrigin = req.get('origin') || req.get('referer');
            let frontendUrl = (process.env.FRONTEND_URL || '').trim();
            if (!frontendUrl && reqOrigin) {
                try {
                    const parsed = new URL(reqOrigin);
                    frontendUrl = `${parsed.protocol}//${parsed.host}`;
                } catch (_) {}
            }

            // Production safety guard: Normalize apex domain to www
            if (frontendUrl.includes('aussiesmartenergy.com.au') && !frontendUrl.includes('www.aussiesmartenergy.com.au')) {
                frontendUrl = frontendUrl.replace('://aussiesmartenergy.com.au', '://www.aussiesmartenergy.com.au');
            }

            if (!frontendUrl) {
                frontendUrl = process.env.NODE_ENV === 'production'
                    ? 'https://www.aussiesmartenergy.com.au'
                    : 'http://localhost:5173';
            }
            frontendUrl = frontendUrl.replace(/\/$/, '');
            const returnUrl = `${frontendUrl}/payment/result?paymentId=${payment._id}`;

            // Step 3: Create Hosted Checkout Session via ANZ Worldline Service
            let checkoutSession;
            try {
                checkoutSession = await createHostedCheckoutSession({
                    orderId: payment.orderId,
                    projectNumber: normalizedProjectNumber || payment.orderId,
                    amountInCents,
                    currency: payment.currency,
                    returnUrl,
                    customer: payment.customer,
                    packageDetails: payment.packageDetails,
                });
            } catch (sessionErr) {
                // Prevent orphan PENDING records: mark FAILED immediately with error diagnostics if session init fails
                payment.status = 'FAILED';
                payment.lastGatewayError = sessionErr.message || 'Session creation failed';
                payment.rawResponse = {
                    error: sessionErr.message || 'Session creation failed',
                    failedAt: new Date().toISOString(),
                };
                await payment.save();
                throw sessionErr;
            }

            // Step 4: Update payment record with checkout details
            payment.hostedCheckoutId = checkoutSession.hostedCheckoutId;
            payment.redirectUrl = checkoutSession.redirectUrl;
            payment.rawResponse = checkoutSession.raw || { isMock: checkoutSession.isMock };
            await payment.save();

            return {
                httpStatus: 201,
                created: true,
                body: {
                    success: true,
                    message: 'Hosted checkout session created successfully.',
                    data: {
                        paymentId: payment._id,
                        orderId: payment.orderId,
                        hostedCheckoutId: payment.hostedCheckoutId,
                        redirectUrl: payment.redirectUrl,
                        amount: payment.amount,
                        currency: payment.currency,
                        isMock: checkoutSession.isMock || false,
                    },
                },
            };
        });

        if (!isLeader && outcome.created && outcome.httpStatus === 201) {
            return res.status(200).json({
                ...outcome.body,
                reusedSession: true,
                message: 'Existing checkout session reused.',
            });
        }

        return res.status(outcome.httpStatus).json(outcome.body);
    } catch (error) {
        console.error('❌ Error creating payment:', error?.message || error);
        return res.status(400).json({
            success: false,
            message: error.message || 'Payment initiation failed. Please verify gateway configuration.',
        });
    }
};

/**
 * Find a payment record by Mongo _id, hostedCheckoutId, orderId, or transactionId.
 * Excludes short user-supplied projectNumber on public lookups to prevent enumeration.
 */
const findPaymentByIdentifier = async (paymentId, queryCheckoutId = '') => {
    if (paymentId && paymentId !== 'undefined' && /^[0-9a-fA-F]{24}$/.test(paymentId)) {
        const byId = await Payment.findById(paymentId);
        if (byId) return byId;
    }

    const lookupId = queryCheckoutId || paymentId;
    if (!lookupId || lookupId === 'undefined') return null;

    return (
        (await Payment.findOne({ hostedCheckoutId: lookupId })) ||
        (await Payment.findOne({ orderId: lookupId })) ||
        (await Payment.findOne({ transactionId: lookupId }))
    );
};

/**
 * Get current Payment Status and verify with ANZ Worldline
 * @route GET /api/payments/:paymentId/status
 */
export const getPaymentStatus = async (req, res, next) => {
    try {
        const { paymentId } = req.params;
        const { hostedCheckoutId: queryCheckoutId } = req.query;

        let payment = await findPaymentByIdentifier(paymentId, queryCheckoutId);

        if (!payment) {
            return res.status(404).json({
                success: false,
                message: 'Payment record not found.',
            });
        }

        let verificationDelayed = false;
        let verificationState = 'verified';
        let statusMessage;

        // Only query ANZ Worldline when status is still PENDING
        if (payment.status === 'PENDING' && (payment.hostedCheckoutId || payment.transactionId)) {
            try {
                const syncResult = await syncPaymentWithGateway(payment, req.query);
                payment = syncResult.payment;
                verificationState = syncResult.verificationState || 'verified';
                verificationDelayed = Boolean(syncResult.verificationDelayed);
            } catch (verr) {
                verificationDelayed = true;
                verificationState = 'unavailable';
                statusMessage = 'Verification temporarily unavailable. Please wait or check again shortly.';
                console.warn('⚠️ [PaymentStatus] Gateway unavailable, preserving last known status:', verr.message);
                const reloaded = await Payment.findById(payment._id).catch(() => null);
                if (reloaded) {
                    payment = reloaded;
                }
            }
        } else if (payment.status === 'SUCCESS' && !payment.confirmationEmailSent) {
            await notifyCustomerPaymentSuccess(payment).catch(() => {});
        }

        return res.json({
            success: true,
            message: statusMessage,
            data: formatPaymentResponse(payment, {
                verificationState,
                verificationDelayed,
                verified: payment.status === 'SUCCESS',
            }),
        });
    } catch (error) {
        console.error('❌ Error fetching payment status:', error);
        next(error);
    }
};

/**
 * Process a verified ANZ Worldline webhook event asynchronously after 200 ACK.
 */
export const processWebhookEvent = async (event) => {
    const eventId = event?.id ? String(event.id).trim() : '';
    const eventType = String(event?.type || '').trim();
    const hostedCheckoutId =
        event?.payment?.hostedCheckoutSpecificOutput?.hostedCheckoutId ||
        event?.hostedCheckoutId ||
        event?.payment?.hostedCheckoutId ||
        '';
    const paymentTransactionId = event?.payment?.id || '';
    const transactionId = paymentTransactionId || event?.refund?.id || '';
    const merchantReference =
        event?.payment?.paymentOutput?.references?.merchantReference ||
        event?.payment?.paymentOutput?.references?.merchantOrderId ||
        event?.refund?.refundOutput?.references?.merchantReference ||
        event?.refund?.refundOutput?.references?.merchantOrderId ||
        event?.merchantReference ||
        event?.merchantOrderId ||
        '';

    // Prioritized lookup: hostedCheckoutId -> transactionId -> orderId -> latest projectNumber
    let payment = null;
    if (hostedCheckoutId) {
        payment = await Payment.findOne({ hostedCheckoutId });
    }
    if (!payment && transactionId) {
        payment = await Payment.findOne({ transactionId });
    }
    if (!payment && merchantReference) {
        payment =
            (await Payment.findOne({ orderId: merchantReference })) ||
            (await Payment.findOne({ projectNumber: merchantReference }).sort({ createdAt: -1 }));
    }

    if (!payment) {
        console.warn('⚠️ [ANZ Webhook] No matching payment record found:', {
            eventId,
            eventType,
            hostedCheckoutId,
            transactionId,
            merchantReference,
            signatureValid: true,
        });
        return { matched: false };
    }

    if (eventId && Array.isArray(payment.processedWebhookIds) && payment.processedWebhookIds.includes(eventId)) {
        console.log('ℹ️ [ANZ Webhook] Duplicate event ignored:', {
            eventId,
            eventType,
            merchantReference,
            hostedCheckoutId,
            matchedPaymentId: String(payment._id),
            signatureValid: true,
            duplicate: true,
        });
        return { matched: true, duplicate: true, status: payment.status };
    }

    return coalesceSync(String(payment._id), async () => {
        const freshPayment = await Payment.findById(payment._id);
        if (!freshPayment) return { matched: false };

        if (eventId && freshPayment.processedWebhookIds?.includes(eventId)) {
            return { matched: true, duplicate: true, status: freshPayment.status };
        }

        const previousStatus = freshPayment.status;
        const eventTypeOrStatus = eventType || event.payment?.status || event.refund?.status || '';
        const webhookRawPaymentStatus = String(event.payment?.status || '').toUpperCase();

        if (paymentTransactionId && !freshPayment.transactionId) {
            freshPayment.transactionId = paymentTransactionId;
        }

        if (
            webhookRawPaymentStatus === 'PENDING_CAPTURE' &&
            !freshPayment.capturedAt &&
            !freshPayment.captureRequested &&
            (freshPayment.hostedCheckoutId || paymentTransactionId || freshPayment.transactionId)
        ) {
            // Reconcile via ANZ API so auto-capture + post-capture re-check run idempotently
            if (eventId) {
                freshPayment.processedWebhookIds = [...(freshPayment.processedWebhookIds || []), eventId].slice(-50);
                await freshPayment.save();
            }
            const syncRes = await syncPaymentWithGateway(freshPayment);
            console.log('✅ [ANZ Webhook] Processed PENDING_CAPTURE via gateway sync:', {
                eventId,
                eventType,
                merchantReference,
                hostedCheckoutId,
                matchedPaymentId: String(freshPayment._id),
                signatureValid: true,
                previousStatus,
                updatedStatus: syncRes.payment.status,
            });
            return { matched: true, duplicate: false, status: syncRes.payment.status };
        }

        const mappedStatus = mapWorldlineStatusToInternal(eventTypeOrStatus, event);

        if (mappedStatus === 'REFUND_REJECTED') {
            console.warn('ℹ️ [ANZ Webhook] Refund rejected/cancelled event recorded without downgrading payment:', {
                eventId,
                eventType,
                matchedPaymentId: String(freshPayment._id),
                preservedStatus: freshPayment.status,
            });
        } else {
            if (canTransitionStatus(freshPayment.status, mappedStatus)) {
                freshPayment.status = mappedStatus;
            }
            const rawGatewayStatus = event.payment?.status || event.refund?.status || eventType;
            if (rawGatewayStatus) {
                freshPayment.gatewayStatus = String(rawGatewayStatus);
            }
        }

        if (freshPayment.status === 'SUCCESS') {
            freshPayment.lastGatewayError = '';
        }
        freshPayment.lastVerifiedAt = new Date();
        freshPayment.rawResponse = event;

        if (eventId) {
            freshPayment.processedWebhookIds = [...(freshPayment.processedWebhookIds || []), eventId].slice(-50);
        }

        await freshPayment.save();

        if (freshPayment.status === 'SUCCESS') {
            await notifyCustomerPaymentSuccess(freshPayment).catch(() => {});
        } else if (freshPayment.status === 'FAILED' && previousStatus !== 'FAILED') {
            await notifyAdminPaymentAlert(freshPayment, 'FAILED').catch(() => {});
        }

        console.log('✅ [ANZ Webhook] Processed event:', {
            eventId,
            eventType,
            merchantReference,
            hostedCheckoutId,
            matchedPaymentId: String(freshPayment._id),
            signatureValid: true,
            previousStatus,
            updatedStatus: freshPayment.status,
        });

        return { matched: true, duplicate: false, status: freshPayment.status };
    });
};

/**
 * Handle ANZ Worldline Webhooks
 * Always returns 200 quickly after valid signature verification, then processes safely.
 * @route POST /api/payments/webhook
 */
export const handleWebhook = async (req, res) => {
    try {
        const verification = await verifyAndParseWebhook(req);
        if (!verification.valid) {
            console.warn('⚠️ [ANZ Webhook] Invalid signature rejected:', {
                reason: verification.reason || 'Signature verification failed',
                signatureValid: false,
            });
            return res.status(400).json({
                success: false,
                message: verification.reason || 'Invalid webhook signature.',
            });
        }

        const event = verification.event || req.body || {};

        // Acknowledge ANZ immediately so gateway never retries due to processing latency
        res.status(200).json({
            success: true,
            received: true,
            message: 'Webhook received and queued for processing.',
        });

        const jobPromise = new Promise((resolve) => {
            setImmediate(async () => {
                try {
                    await processWebhookEvent(event);
                } catch (procErr) {
                    console.error('❌ [ANZ Webhook] Async processing error:', procErr?.message || procErr);
                } finally {
                    pendingWebhookJobs.delete(jobPromise);
                    resolve();
                }
            });
        });
        pendingWebhookJobs.add(jobPromise);
    } catch (error) {
        console.error('❌ Error verifying webhook:', error);
        if (!res.headersSent) {
            return res.status(500).json({ success: false, message: 'Webhook verification error.' });
        }
    }
};

/**
 * Admin: Get all payments list with filters and statistics
 * @route GET /api/payments/admin/all
 */
export const getAdminPayments = async (req, res, next) => {
    try {
        const {
            page = 1,
            limit = 10,
            search = '',
            status = '',
            sortBy = 'createdAt',
            sortOrder = 'desc',
        } = req.query;

        const pageNum = parseInt(page, 10) || 1;
        const limitNum = parseInt(limit, 10) || 10;
        const skip = (pageNum - 1) * limitNum;

        const filter = {};
        if (status) {
            filter.status = status.toUpperCase();
        }

        if (search) {
            filter.$or = [
                { orderId: { $regex: search, $options: 'i' } },
                { projectNumber: { $regex: search, $options: 'i' } },
                { transactionId: { $regex: search, $options: 'i' } },
                { 'customer.firstName': { $regex: search, $options: 'i' } },
                { 'customer.lastName': { $regex: search, $options: 'i' } },
                { 'customer.email': { $regex: search, $options: 'i' } },
                { 'customer.phone': { $regex: search, $options: 'i' } },
                { 'packageDetails.title': { $regex: search, $options: 'i' } },
            ];
        }

        const ALLOWED_SORT_FIELDS = ['createdAt', 'updatedAt', 'amount', 'status', 'orderId'];
        const safeSortBy = ALLOWED_SORT_FIELDS.includes(sortBy) ? sortBy : 'createdAt';
        const sort = { [safeSortBy]: sortOrder === 'asc' ? 1 : -1 };

        const [payments, total, statsAgg] = await Promise.all([
            Payment.find(filter).sort(sort).skip(skip).limit(limitNum),
            Payment.countDocuments(filter),
            Payment.aggregate([
                {
                    $group: {
                        _id: '$status',
                        count: { $sum: 1 },
                        revenue: {
                            $sum: {
                                $cond: [{ $eq: ['$status', 'SUCCESS'] }, '$amount', 0],
                            },
                        },
                    },
                },
            ]),
        ]);

        let totalCount = 0;
        let successCount = 0;
        let pendingCount = 0;
        let failedCount = 0;
        let cancelledCount = 0;
        let totalRevenue = 0;

        statsAgg.forEach((s) => {
            totalCount += s.count;
            if (s._id === 'SUCCESS') {
                successCount = s.count;
                totalRevenue = s.revenue;
            } else if (s._id === 'PENDING') {
                pendingCount = s.count;
            } else if (s._id === 'FAILED') {
                failedCount = s.count;
            } else if (s._id === 'CANCELLED') {
                cancelledCount = s.count;
            }
        });

        const stats = {
            total: totalCount,
            success: successCount,
            pending: pendingCount,
            failed: failedCount,
            cancelled: cancelledCount,
            totalRevenue,
        };

        res.json({
            success: true,
            data: {
                payments,
                pagination: {
                    total,
                    page: pageNum,
                    limit: limitNum,
                    totalPages: Math.ceil(total / limitNum) || 1,
                },
                stats,
            },
        });
    } catch (error) {
        console.error('❌ Error fetching admin payments:', error);
        next(error);
    }
};

/**
 * Admin: Synchronize payment status directly with ANZ Worldline
 * @route POST /api/payments/:paymentId/sync
 */
export const syncPaymentStatus = async (req, res, next) => {
    try {
        const { paymentId } = req.params;
        const payment = await Payment.findById(paymentId);
        if (!payment) {
            return res.status(404).json({ success: false, message: 'Payment record not found.' });
        }

        if (payment.hostedCheckoutId || payment.transactionId) {
            try {
                const syncResult = await syncPaymentWithGateway(payment, {}, { allowReverifyTerminal: true });
                return res.json({
                    success: true,
                    message: `Payment status synchronized: ${syncResult.payment.status}`,
                    data: syncResult.payment,
                });
            } catch (err) {
                console.warn('⚠️ Could not sync with ANZ API:', err.message);
                return res.status(400).json({
                    success: false,
                    message: `ANZ Gateway sync failed: ${err.message}`,
                    data: payment,
                });
            }
        }

        // No hosted checkout session or transaction ID was created for this payment record
        if (payment.status === 'PENDING') {
            payment.status = 'FAILED';
            payment.rawResponse = {
                ...payment.rawResponse,
                syncNote: 'Marked FAILED: No ANZ Hosted Checkout ID found for this record.',
                syncedAt: new Date().toISOString(),
            };
            await payment.save();
        }
        return res.json({
            success: true,
            message: 'No ANZ Hosted Checkout session exists for this transaction. Status updated to FAILED.',
            data: payment,
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Admin: Reconcile all PENDING payments against ANZ Worldline immediately
 * @route POST /api/payments/admin/sync-pending
 */
export const syncAllPendingPayments = async (req, res, next) => {
    try {
        const result = await reconcilePendingPayments({ forceAll: true });
        return res.json({
            success: true,
            message: result.skipped
                ? result.message
                : `Reconciliation complete: checked ${result.checked}, updated ${result.updated}, errors ${result.errors}.`,
            data: result,
        });
    } catch (error) {
        next(error);
    }
};

export default {
    createPayment,
    getPaymentStatus,
    handleWebhook,
    getAdminPayments,
    syncPaymentStatus,
    syncAllPendingPayments,
};
