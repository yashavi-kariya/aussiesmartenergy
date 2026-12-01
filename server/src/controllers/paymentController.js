import Payment from '../models/Payment.js';
import Enquiry from '../models/Enquiry.js';
import {
    createHostedCheckoutSession,
    getHostedCheckoutStatus,
    getPaymentByIdFromGateway,
    mapWorldlineStatusToInternal,
    verifyAndParseWebhook,
} from '../services/anzWorldlineService.js';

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

// In-flight verification coalescing to prevent duplicate gateway calls and duplicate captures
const inFlightSyncs = new Map();

const coalesceSync = async (key, fn) => {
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
 */
const syncPaymentWithGateway = async (payment, queryParams = {}, { allowReverifyTerminal = false } = {}) => {
    const syncKey = String(payment._id);
    return coalesceSync(syncKey, async () => {
        // Reload fresh copy from DB to guard against concurrent updates
        const freshPayment = await Payment.findById(payment._id);
        if (!freshPayment) return { payment, verificationDelayed: false };

        if (!allowReverifyTerminal && (freshPayment.status === 'SUCCESS' || freshPayment.status === 'REFUNDED')) {
            return { payment: freshPayment, verificationDelayed: false };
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
        if (freshPayment.hostedCheckoutId) {
            statusResult = await getHostedCheckoutStatus(freshPayment.hostedCheckoutId, queryParams, options);
        } else if (freshPayment.transactionId) {
            statusResult = await getPaymentByIdFromGateway(freshPayment.transactionId, options);
        } else {
            return { payment: freshPayment, verificationDelayed: false };
        }

        if (statusResult.captureTriggered) {
            freshPayment.captureRequested = true;
            freshPayment.capturedAt = freshPayment.capturedAt || new Date();
        }

        if (canTransitionStatus(freshPayment.status, statusResult.status)) {
            freshPayment.status = statusResult.status;
        }

        if (statusResult.transactionId && !freshPayment.transactionId) {
            freshPayment.transactionId = statusResult.transactionId;
        } else if (statusResult.transactionId && statusResult.status === 'SUCCESS') {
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
        return { payment: freshPayment, verificationDelayed: false };
    });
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

        // Idempotency / duplicate payment guard
        if (idempotencyKey) {
            const existingByKey = await Payment.findOne({ idempotencyKey });
            if (existingByKey) {
                if (existingByKey.status === 'SUCCESS') {
                    return res.status(409).json({
                        success: false,
                        alreadyPaid: true,
                        message: 'This payment has already been completed.',
                        data: {
                            paymentId: existingByKey._id,
                            orderId: existingByKey.orderId,
                            status: existingByKey.status,
                        },
                    });
                }
                if (existingByKey.status === 'PENDING' && existingByKey.redirectUrl) {
                    return res.status(200).json({
                        success: true,
                        reusedSession: true,
                        message: 'Existing checkout session reused.',
                        data: {
                            paymentId: existingByKey._id,
                            orderId: existingByKey.orderId,
                            hostedCheckoutId: existingByKey.hostedCheckoutId,
                            redirectUrl: existingByKey.redirectUrl,
                            amount: existingByKey.amount,
                            currency: existingByKey.currency,
                            isMock: Boolean(existingByKey.rawResponse?.isMock),
                        },
                    });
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
                return res.status(200).json({
                    success: true,
                    reusedSession: true,
                    message: 'Existing checkout session reused.',
                    data: {
                        paymentId: recentPending._id,
                        orderId: recentPending.orderId,
                        hostedCheckoutId: recentPending.hostedCheckoutId,
                        redirectUrl: recentPending.redirectUrl,
                        amount: recentPending.amount,
                        currency: recentPending.currency,
                        isMock: Boolean(recentPending.rawResponse?.isMock),
                    },
                });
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
            currency: currency.toUpperCase(),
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
        await payment.save();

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

        res.status(201).json({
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
        });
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

        // Only query ANZ Worldline when status is still PENDING
        if (payment.status === 'PENDING' && (payment.hostedCheckoutId || payment.transactionId)) {
            try {
                const syncResult = await syncPaymentWithGateway(payment, req.query);
                payment = syncResult.payment;
            } catch (verr) {
                verificationDelayed = true;
                console.warn('⚠️ Could not verify status with ANZ API, returning local record status:', verr.message);
                try {
                    payment.lastGatewayError = verr.message;
                    await payment.save();
                } catch (_) {}
            }
        }

        return res.json({
            success: true,
            data: formatPaymentResponse(payment, {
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
 * Handle ANZ Worldline Webhooks
 * @route POST /api/payments/webhook
 */
export const handleWebhook = async (req, res) => {
    try {
        const verification = await verifyAndParseWebhook(req);
        if (!verification.valid) {
            return res.status(400).json({
                success: false,
                message: verification.reason || 'Invalid webhook signature.',
            });
        }

        const event = verification.event || req.body || {};
        const eventId = event.id ? String(event.id).trim() : '';

        // Extract identifiers matching Online Payments SDK WebhooksEvent schema
        const hostedCheckoutId =
            event.payment?.hostedCheckoutSpecificOutput?.hostedCheckoutId ||
            event.hostedCheckoutId ||
            event.payment?.hostedCheckoutId ||
            '';
        const transactionId = event.payment?.id || event.refund?.id || '';
        const merchantReference =
            event.payment?.paymentOutput?.references?.merchantReference ||
            event.payment?.paymentOutput?.references?.merchantOrderId ||
            event.merchantReference ||
            event.merchantOrderId ||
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
            console.warn('⚠️ [ANZ Webhook] No matching payment record found for event:', {
                eventId,
                hostedCheckoutId,
                transactionId,
                merchantReference,
            });
            return res.status(200).json({ success: true, message: 'Webhook acknowledged.' });
        }

        // Strict idempotency check by ANZ event.id
        if (eventId && Array.isArray(payment.processedWebhookIds) && payment.processedWebhookIds.includes(eventId)) {
            return res.status(200).json({
                success: true,
                duplicate: true,
                message: 'Webhook event already processed.',
            });
        }

        await coalesceSync(String(payment._id), async () => {
            const freshPayment = await Payment.findById(payment._id);
            if (!freshPayment) return;

            if (eventId && freshPayment.processedWebhookIds?.includes(eventId)) {
                return;
            }

            const eventTypeOrStatus = event.type || event.payment?.status || event.refund?.status || '';
            const webhookRawPaymentStatus = String(event.payment?.status || '').toUpperCase();

            // Store transactionId immediately if provided and not yet set
            if (transactionId && !freshPayment.transactionId) {
                freshPayment.transactionId = transactionId;
            }

            // If authorized and awaiting capture, perform authoritative capture & verification via ANZ API
            if (
                webhookRawPaymentStatus === 'PENDING_CAPTURE' &&
                !freshPayment.capturedAt &&
                !freshPayment.captureRequested &&
                (freshPayment.hostedCheckoutId || transactionId)
            ) {
                try {
                    const statusResult = freshPayment.hostedCheckoutId
                        ? await getHostedCheckoutStatus(freshPayment.hostedCheckoutId, {}, {
                            existingTransactionId: transactionId || freshPayment.transactionId,
                            alreadyCaptured: false,
                        })
                        : await getPaymentByIdFromGateway(transactionId, { alreadyCaptured: false });

                    if (statusResult.captureTriggered) {
                        freshPayment.captureRequested = true;
                        freshPayment.capturedAt = new Date();
                    }
                    if (canTransitionStatus(freshPayment.status, statusResult.status)) {
                        freshPayment.status = statusResult.status;
                    }
                    if (statusResult.rawStatus) {
                        freshPayment.gatewayStatus = String(statusResult.rawStatus);
                    }
                } catch (capErr) {
                    console.warn('⚠️ [ANZ Webhook] Capture/verify fallback error:', capErr.message);
                }
            } else {
                const mappedStatus = mapWorldlineStatusToInternal(eventTypeOrStatus, event, {
                    captureSucceeded: Boolean(freshPayment.capturedAt || freshPayment.captureRequested),
                });

                if (canTransitionStatus(freshPayment.status, mappedStatus)) {
                    freshPayment.status = mappedStatus;
                }
                if (event.payment?.status || event.type) {
                    freshPayment.gatewayStatus = String(event.payment?.status || event.type);
                }
            }

            if (freshPayment.status === 'SUCCESS') {
                freshPayment.lastGatewayError = '';
            }
            freshPayment.lastVerifiedAt = new Date();
            freshPayment.rawResponse = event;

            if (eventId) {
                const updatedIds = [...(freshPayment.processedWebhookIds || []), eventId].slice(-50);
                freshPayment.processedWebhookIds = updatedIds;
            }

            await freshPayment.save();
        });

        return res.json({ success: true, message: 'Webhook received and processed.' });
    } catch (error) {
        console.error('❌ Error processing webhook:', error);
        return res.status(500).json({ success: false, message: 'Webhook processing error.' });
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

export default {
    createPayment,
    getPaymentStatus,
    handleWebhook,
    getAdminPayments,
    syncPaymentStatus,
};
