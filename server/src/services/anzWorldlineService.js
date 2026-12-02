import crypto from 'crypto';
import https from 'https';
import onlinePaymentsSdk from 'onlinepayments-sdk-nodejs';

/**
 * ANZ Worldline Solutions Payment Gateway Service
 * Integrates ANZ Worldline Hosted Checkout Page (CreateHostedCheckout) and Status verification APIs.
 * Official Docs: https://docs.anzworldline-solutions.com.au/en/integration/basic-integration-methods/hosted-checkout-page
 */

let sdkClient = null;
let sdkClientKey = '';

const DEFAULT_GATEWAY_TIMEOUT_MS = 15000;

const getGatewayTimeoutMs = () => {
    const parsed = Number(process.env.ANZ_REQUEST_TIMEOUT_MS);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_GATEWAY_TIMEOUT_MS;
};

/**
 * Bound any gateway SDK request so stalled sockets never hang Express handlers indefinitely.
 */
const withTimeout = (promise, timeoutMs, operationName) => {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error(`ANZ Worldline ${operationName} timed out after ${timeoutMs}ms`);
            err.code = 'GATEWAY_TIMEOUT';
            reject(err);
        }, timeoutMs);
    });

    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
};

const extractGatewayErrorMessage = (response, fallbackMessage = 'ANZ Worldline Gateway error') => {
    const errObj = response?.body?.errors?.[0];
    if (errObj) {
        return errObj.message || errObj.id || errObj.code || fallbackMessage;
    }
    if (response?.status) {
        return `${fallbackMessage} (HTTP ${response.status})`;
    }
    return fallbackMessage;
};

/**
 * Mask credential string for safe diagnostic logging
 */
export const maskCredential = (val) => {
    if (!val) return '[NOT CONFIGURED]';
    const trimmed = String(val).trim();
    if (trimmed.length <= 8) return '****';
    return `${trimmed.substring(0, 4)}...${trimmed.substring(trimmed.length - 4)}`;
};

export const isPlaceholder = (val) => {
    if (!val) return true;
    const lower = String(val).trim().toLowerCase();
    return (
        lower === '' ||
        lower === 'your_anz_api_key' ||
        lower === 'your_api_key_id' ||
        lower === 'your_api_key_here' ||
        lower === 'sandbox_api_key' ||
        lower === 'your_merchant_id' ||
        lower === 'your_merchant_id_here' ||
        lower === 'sandbox_merchant_id' ||
        lower === 'your_anz_merchant_id' ||
        lower === 'your_secret_api_key' ||
        lower === 'your_api_secret_here' ||
        lower === 'sandbox_api_secret' ||
        lower === 'your_anz_api_secret'
    );
};

export const getCredentials = () => {
    const paymentMode = (process.env.PAYMENT_MODE || '').trim().toLowerCase();
    const env = (
        process.env.ANZ_ENV ||
        process.env.ANZ_ENVIRONMENT ||
        process.env.ANZ_WORLDLINE_ENVIRONMENT ||
        (paymentMode === 'production' ? 'production' : 'sandbox')
    ).trim().toLowerCase();

    const apiKeyId = process.env.ANZ_API_KEY || process.env.ANZ_WORLDLINE_API_KEY;
    const secretApiKey = process.env.ANZ_API_SECRET || process.env.ANZ_WORLDLINE_API_SECRET;
    const merchantId = process.env.ANZ_MERCHANT_ID || process.env.ANZ_WORLDLINE_MERCHANT_ID;

    const isProd = env === 'production' || env === 'prod' || paymentMode === 'production';
    const isSimulation = paymentMode === 'simulation' && !isProd;

    const defaultEndpoint = isProd
        ? 'payment.anzworldline-solutions.com.au'
        : 'payment.preprod.anzworldline-solutions.com.au';

    const configuredEndpoint = process.env.ANZ_API_ENDPOINT || process.env.ANZ_WORLDLINE_API_ENDPOINT;
    const rawEndpoint = configuredEndpoint ? configuredEndpoint : defaultEndpoint;

    const host = rawEndpoint
        .replace(/^https?:\/\//i, '')
        .replace(/\/.*$/, '')
        .trim();

    return { env, paymentMode, isProd, isSimulation, apiKeyId, secretApiKey, merchantId, rawEndpoint, host };
};

/**
 * Perform safe server-side verification of ANZ Worldline environment variables
 */
export const verifyAnzWorldlineConfig = () => {
    const { env, isProd, isSimulation, apiKeyId, secretApiKey, merchantId, host } = getCredentials();
    const missingOrInvalid = [];

    if (!merchantId || isPlaceholder(merchantId)) {
        missingOrInvalid.push('ANZ_MERCHANT_ID');
    }
    if (!apiKeyId || isPlaceholder(apiKeyId)) {
        missingOrInvalid.push('ANZ_API_KEY');
    }
    if (!secretApiKey || isPlaceholder(secretApiKey)) {
        missingOrInvalid.push('ANZ_API_SECRET');
    }

    if (missingOrInvalid.length > 0) {
        if (isProd) {
            console.error(`❌ [ANZ Worldline Production Error] Missing or unconfigured required production environment variable(s): ${missingOrInvalid.join(', ')}`);
        } else {
            console.warn(`⚠️ [ANZ Worldline Config Notice] Unconfigured environment variable(s): ${missingOrInvalid.join(', ')}.`);
        }
        return {
            isValid: false,
            missingVars: missingOrInvalid,
            message: `ANZ Worldline Gateway Configuration Error: Missing required environment variable(s): ${missingOrInvalid.join(', ')}. Please update server/.env with valid credentials.`,
        };
    }

    const expectedProdHost = 'payment.anzworldline-solutions.com.au';
    const isProdHost = host.toLowerCase() === expectedProdHost;

    if (isProd && !isProdHost) {
        console.warn(`⚠️ [ANZ Worldline Config Warning] Production mode active, but endpoint '${host}' does not match official ANZ Worldline production endpoint 'https://${expectedProdHost}/'.`);
    }

    console.log(`🔒 [ANZ Worldline Config Verified] Mode: ${isProd ? 'PRODUCTION' : (isSimulation ? 'SIMULATION' : 'SANDBOX')} | Environment: ${env} | Endpoint: https://${host}/ | Merchant ID: ${maskCredential(merchantId)} | API Key: ${maskCredential(apiKeyId)}`);

    return {
        isValid: true,
        env,
        host,
        isProd,
        merchantIdMasked: maskCredential(merchantId),
        apiKeyIdMasked: maskCredential(apiKeyId),
    };
};

/**
 * Initialize ANZ Worldline SDK Client
 */
const getSdkClient = () => {
    const { isProd, apiKeyId, secretApiKey, merchantId, host } = getCredentials();
    const currentKey = `${host}|${merchantId || ''}|${apiKeyId || ''}`;
    if (sdkClient && sdkClientKey === currentKey) return sdkClient;

    const verification = verifyAnzWorldlineConfig();

    if (!verification.isValid) {
        if (isProd) {
            console.error(`❌ [ANZ Worldline SDK] Failed to initialize client in production mode due to unconfigured variables: ${verification.missingVars.join(', ')}`);
        }
        return null;
    }

    try {
        sdkClient = onlinePaymentsSdk.init({
            host,
            apiKeyId,
            secretApiKey,
            integrator: 'AussieSmartEnergy',
            connectionOptions: {
                agent: new https.Agent({
                    keepAlive: true,
                    timeout: getGatewayTimeoutMs(),
                }),
            },
        });
        sdkClientKey = currentKey;
        console.log(`✅ [ANZ Worldline SDK] Client initialized for https://${host}/ (Merchant: ${maskCredential(merchantId)})`);
        return sdkClient;
    } catch (err) {
        console.error('❌ [ANZ Worldline SDK] Failed to initialize SDK client:', err.message);
        return null;
    }
};

/**
 * Test-only helper to inject a mock SDK client during automated verification.
 */
export const __setSdkClientForTests = (client) => {
    sdkClient = client;
    if (client) {
        const { apiKeyId, merchantId, host } = getCredentials();
        sdkClientKey = `${host}|${merchantId || ''}|${apiKeyId || ''}`;
    } else {
        sdkClientKey = '';
    }
};

/**
 * Idempotently capture an authorized payment in PENDING_CAPTURE state.
 */
export const captureAuthorizedPayment = async (client, merchantId, paymentId, alreadyCaptured = false) => {
    if (!client || !merchantId || !paymentId) {
        return { attempted: false, captured: false, alreadyCaptured };
    }
    if (alreadyCaptured) {
        return { attempted: false, captured: true, alreadyCaptured: true, status: 'CAPTURE_REQUESTED' };
    }

    try {
        console.log(`⚡ [ANZ Worldline API] Auto-capturing authorized payment ${paymentId}...`);
        const capRes = await withTimeout(
            client.payments.capturePayment(
                merchantId,
                paymentId,
                { isFinal: true },
                { idempotence: { key: `cap_${paymentId}`.slice(0, 40) } }
            ),
            getGatewayTimeoutMs(),
            'capturePayment'
        );

        if (capRes?.isSuccess === false) {
            const errId = capRes?.body?.errors?.[0]?.id || '';
            const errMsg = extractGatewayErrorMessage(capRes, 'Capture request rejected');
            // 409 / already captured means funds were already captured by ANZ or an earlier call
            if (capRes.status === 409 || String(errId).includes('ALREADY') || String(errId).includes('NOT_ALLOWED')) {
                console.warn(`ℹ️ [ANZ Worldline API] Capture already processed or not needed for ${paymentId}: ${errMsg}`);
                return { attempted: true, captured: false, alreadyCapturedOrSettled: true, error: errMsg, response: capRes };
            }
            console.warn(`⚠️ [ANZ Worldline API] Auto-capture returned error for ${paymentId}: ${errMsg}`);
            return { attempted: true, captured: false, error: errMsg, response: capRes };
        }

        const captureStatus = capRes?.body?.status || 'CAPTURE_REQUESTED';
        console.log(`✅ [ANZ Worldline API] Auto-capture successful for ${paymentId}: ${captureStatus}`);
        return {
            attempted: true,
            captured: true,
            status: captureStatus,
            captureId: capRes?.body?.id || '',
            response: capRes,
        };
    } catch (capErr) {
        console.warn(`⚠️ [ANZ Worldline API] Auto-capture exception for ${paymentId}:`, capErr.message);
        return { attempted: true, captured: false, error: capErr.message };
    }
};

/**
 * Create Hosted Checkout Session via ANZ Worldline CreateHostedCheckout API
 */
export const createHostedCheckoutSession = async ({
    orderId,
    amountInCents,
    currency = 'AUD',
    returnUrl,
    customer = {},
    packageDetails = {},
    projectNumber = '',
}) => {
    const { isSimulation, merchantId, host } = getCredentials();
    const verification = verifyAnzWorldlineConfig();

    // In Production or Sandbox mode, configuration MUST be valid
    if (!verification.isValid && !isSimulation) {
        throw new Error(verification.message);
    }

    const client = getSdkClient();
    const formattedProjectNumber = projectNumber || orderId;

    const createHostedCheckoutRequest = {
        order: {
            amountOfMoney: {
                amount: amountInCents,
                currencyCode: currency.toUpperCase(),
            },
            customer: {
                contactDetails: {
                    emailAddress: customer.email || '',
                    phoneNumber: customer.phone || '',
                },
                personalInformation: {
                    name: {
                        firstName: customer.firstName || 'Customer',
                        surname: customer.lastName || 'Valued',
                    },
                },
                billingAddress: {
                    countryCode: customer.countryCode || 'AU',
                    street: customer.address || 'Australian Address',
                },
            },
            references: {
                merchantReference: formattedProjectNumber.substring(0, 50),
            },
        },
        cardPaymentMethodSpecificInput: {
            authorizationMode: 'SALE',
        },
        hostedCheckoutSpecificInput: {
            locale: 'en_AU',
            returnUrl,
            showResultPage: false,
        },
    };

    if (process.env.ANZ_TEMPLATE_VARIANT) {
        createHostedCheckoutRequest.hostedCheckoutSpecificInput.variant = process.env.ANZ_TEMPLATE_VARIANT;
    }

    if (client) {
        try {
            console.log(`📡 [ANZ Worldline API] Requesting createHostedCheckout for Merchant ${maskCredential(merchantId)} on host ${host}...`);
            const response = await withTimeout(
                client.hostedCheckout.createHostedCheckout(
                    merchantId,
                    createHostedCheckoutRequest,
                    { idempotence: { key: String(orderId).slice(0, 40) } }
                ),
                getGatewayTimeoutMs(),
                'createHostedCheckout'
            );

            if (response?.isSuccess === false) {
                const apiErrMsg = extractGatewayErrorMessage(response, `ANZ Worldline API Error (Status ${response?.status || 403})`);
                if (!isSimulation) {
                    throw new Error(`ANZ Worldline API Gateway Error: ${apiErrMsg}`);
                }
                console.warn(`⚠️ [ANZ Worldline Development Notice] Gateway returned ${apiErrMsg}. Development simulation active.`);
            } else {
                const body = response?.body || response;
                if (body && (body.redirectUrl || body.hostedCheckoutRedirectUrl || body.hostedCheckoutId || body.partialRedirectUrl)) {
                    let redirectUrl = body.redirectUrl || body.hostedCheckoutRedirectUrl;
                    if (!redirectUrl && body.partialRedirectUrl) {
                        const cleanPartial = body.partialRedirectUrl.replace(/^\//, '');
                        if (cleanPartial.startsWith('http://') || cleanPartial.startsWith('https://')) {
                            redirectUrl = cleanPartial;
                        } else if (cleanPartial.startsWith(host)) {
                            redirectUrl = `https://${cleanPartial}`;
                        } else {
                            redirectUrl = `https://${host}/${cleanPartial}`;
                        }
                    } else if (redirectUrl && !redirectUrl.startsWith('http')) {
                        redirectUrl = `https://${host}/${redirectUrl.replace(/^\//, '')}`;
                    }

                    return {
                        hostedCheckoutId: body.hostedCheckoutId,
                        partialRedirectUrl: body.partialRedirectUrl || '',
                        redirectUrl,
                        RETURNMAC: body.RETURNMAC || '',
                        isMock: false,
                        raw: response,
                    };
                }

                const apiErrMsg = extractGatewayErrorMessage(response, `ANZ Worldline API Error (Status ${response?.status || 403})`);
                if (!isSimulation) {
                    throw new Error(`ANZ Worldline API Gateway Error: ${apiErrMsg}`);
                }
                console.warn(`⚠️ [ANZ Worldline Development Notice] Gateway returned ${apiErrMsg}. Development simulation active.`);
            }
        } catch (error) {
            console.error('❌ [ANZ Worldline API] CreateHostedCheckout Exception:', error?.response || error?.message || error);

            if (!isSimulation) {
                throw new Error(error?.message || 'ANZ Worldline Payment Gateway communication failed.');
            }
        }
    } else if (!isSimulation) {
        throw new Error(`ANZ Worldline Payment Gateway is unavailable. ${verification.message}`);
    }

    // Local Test Simulation Mode - ONLY allowed if PAYMENT_MODE=simulation in local dev
    if (isSimulation) {
        const mockHostedCheckoutId = `hc_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        let frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
        if (frontendUrl.includes('aussiesmartenergy.com.au') && !frontendUrl.includes('www.aussiesmartenergy.com.au')) {
            frontendUrl = frontendUrl.replace('://aussiesmartenergy.com.au', '://www.aussiesmartenergy.com.au');
        }
        const amountVal = (amountInCents / 100).toFixed(2);
        const constructedRedirectUrl = `${frontendUrl}/hostedcheckout/HostedCheckout/${mockHostedCheckoutId}?returnUrl=${encodeURIComponent(returnUrl)}&amount=${amountVal}&projectNumber=${encodeURIComponent(formattedProjectNumber)}&email=${encodeURIComponent(customer.email || '')}`;

        console.log(`ℹ️ [Development Simulation Mode] Hosted Checkout Redirect URL: ${constructedRedirectUrl}`);

        return {
            hostedCheckoutId: mockHostedCheckoutId,
            partialRedirectUrl: `hostedcheckout/HostedCheckout/${mockHostedCheckoutId}`,
            redirectUrl: constructedRedirectUrl,
            RETURNMAC: 'test_return_mac',
            isMock: true,
        };
    }

    throw new Error('ANZ Worldline Payment Gateway could not initialize session.');
};

/**
 * Re-query GetPayment after an automatic capture so the live ANZ status (CAPTURED / CAPTURE_REQUESTED) is captured.
 */
const resolvePaymentWithAutoCapture = async (client, merchantId, paymentObj, options = {}) => {
    let effectivePayment = paymentObj;
    let rawStatus = effectivePayment?.status || '';
    let captureResult = null;

    if (
        effectivePayment?.id &&
        String(effectivePayment.status || '').toUpperCase() === 'PENDING_CAPTURE' &&
        effectivePayment.statusOutput?.isAuthorized !== false
    ) {
        captureResult = await captureAuthorizedPayment(
            client,
            merchantId,
            effectivePayment.id,
            Boolean(options.alreadyCaptured)
        );

        if (captureResult.captured || captureResult.alreadyCapturedOrSettled) {
            try {
                const recheckRes = await withTimeout(
                    client.payments.getPayment(merchantId, effectivePayment.id),
                    getGatewayTimeoutMs(),
                    'getPaymentAfterCapture'
                );
                if (recheckRes?.isSuccess !== false && recheckRes?.body) {
                    effectivePayment = recheckRes.body;
                    rawStatus = effectivePayment.status || captureResult.status || rawStatus;
                } else if (captureResult.status) {
                    rawStatus = captureResult.status;
                }
            } catch (recheckErr) {
                console.warn(`⚠️ [ANZ Worldline API] Post-capture re-check note for ${effectivePayment.id}:`, recheckErr.message);
                if (captureResult.status) {
                    rawStatus = captureResult.status;
                }
            }
        }
    }

    return {
        paymentObj: effectivePayment,
        rawStatus,
        captureResult,
    };
};

const createGatewayUnavailableError = (message, code = 'GATEWAY_UNAVAILABLE') => {
    const err = new Error(message);
    err.code = code;
    err.isGatewayUnavailable = true;
    return err;
};

/**
 * Retrieve direct Payment status by ANZ Payment/Transaction ID via GetPayment API
 */
export const getPaymentByIdFromGateway = async (transactionId, options = {}) => {
    if (!transactionId) {
        throw createGatewayUnavailableError('Transaction ID is required to fetch payment details.', 'MISSING_TXN_ID');
    }

    const { isSimulation, merchantId } = getCredentials();
    if (isSimulation && transactionId.startsWith('txn_sim_')) {
        return {
            status: 'SUCCESS',
            rawStatus: 'CAPTURED',
            transactionId,
            isMock: true,
        };
    }

    const client = getSdkClient();
    if (!client) {
        throw createGatewayUnavailableError('ANZ Worldline Gateway client is not configured on backend.');
    }

    let response;
    try {
        response = await withTimeout(
            client.payments.getPayment(merchantId, transactionId),
            getGatewayTimeoutMs(),
            'getPayment'
        );
    } catch (err) {
        throw createGatewayUnavailableError(err.message || 'Gateway API unreachable', err.code || 'GATEWAY_TIMEOUT');
    }

    if (!response || response.isSuccess === false) {
        throw createGatewayUnavailableError(
            extractGatewayErrorMessage(response, 'Failed to retrieve payment from ANZ Worldline'),
            'GATEWAY_ERROR_RESPONSE'
        );
    }

    const initialPaymentObj = response.body || response;
    const { paymentObj, rawStatus: resolvedRawStatus, captureResult } = await resolvePaymentWithAutoCapture(
        client,
        merchantId,
        initialPaymentObj,
        options
    );

    const rawStatus = resolvedRawStatus || paymentObj.status || paymentObj.statusOutput?.statusCategory || '';
    const mappedStatus = mapWorldlineStatusToInternal(rawStatus, { createdPaymentOutput: { payment: paymentObj } });

    return {
        status: mappedStatus,
        rawStatus,
        transactionId: paymentObj.id || transactionId,
        captureTriggered: Boolean(captureResult?.captured),
        captureError: captureResult?.error || '',
        response: paymentObj !== initialPaymentObj ? { ...response, body: paymentObj } : response,
        isMock: false,
    };
};

/**
 * Retrieve transaction status from ANZ Worldline GetHostedCheckout API
 */
export const getHostedCheckoutStatus = async (hostedCheckoutId, queryParams = {}, options = {}) => {
    if (!hostedCheckoutId) {
        throw createGatewayUnavailableError('Hosted Checkout ID is required to fetch status.', 'MISSING_CHECKOUT_ID');
    }

    const { isSimulation, merchantId } = getCredentials();
    const client = getSdkClient();

    // Query param override & mock check are strictly forbidden unless PAYMENT_MODE=simulation
    if (isSimulation) {
        if (queryParams.status) {
            const qStatus = String(queryParams.status).toUpperCase();
            if (['CANCELLED', 'FAILED', 'SUCCESS', 'PENDING'].includes(qStatus)) {
                return {
                    status: qStatus,
                    rawStatus: qStatus,
                    statusOutput: { statusCode: qStatus === 'SUCCESS' ? 9 : 0, statusCategory: qStatus },
                    transactionId: `txn_sim_${qStatus.toLowerCase()}_${Date.now()}`,
                    isMock: true,
                };
            }
        }

        if (hostedCheckoutId.startsWith('hc_')) {
            return {
                status: 'SUCCESS',
                rawStatus: 'CAPTURED',
                statusOutput: { statusCode: 9, statusCategory: 'COMPLETED' },
                transactionId: `txn_sim_${Date.now()}`,
                isMock: true,
            };
        }
    }

    if (!client) {
        throw createGatewayUnavailableError('ANZ Worldline Gateway client is not configured on backend.');
    }

    try {
        const response = await withTimeout(
            client.hostedCheckout.getHostedCheckout(merchantId, hostedCheckoutId),
            getGatewayTimeoutMs(),
            'getHostedCheckout'
        );

        console.log(`✅ [ANZ Worldline API] GetHostedCheckout Status for ${hostedCheckoutId}: HTTP ${response?.status ?? 200} (isSuccess=${response?.isSuccess !== false})`);

        if (!response || response.isSuccess === false) {
            if (options.existingTransactionId) {
                console.warn(`⚠️ [ANZ Worldline API] GetHostedCheckout failed for ${hostedCheckoutId}; falling back to GetPayment(${options.existingTransactionId}).`);
                return await getPaymentByIdFromGateway(options.existingTransactionId, options);
            }
            throw createGatewayUnavailableError(
                extractGatewayErrorMessage(response, 'ANZ Worldline GetHostedCheckout returned an error'),
                'GATEWAY_ERROR_RESPONSE'
            );
        }

        const body = response?.body || response;
        const createdPayment = body.createdPaymentOutput?.payment;
        const transactionId = createdPayment?.id || body.paymentId || options.existingTransactionId || '';

        // If hosted checkout has no embedded payment details yet, check GetPayment directly if we have a transactionId
        if (!createdPayment && options.existingTransactionId) {
            try {
                return await getPaymentByIdFromGateway(options.existingTransactionId, options);
            } catch (fallbackErr) {
                console.warn('⚠️ [ANZ Worldline API] GetPayment fallback note:', fallbackErr.message);
            }
        }

        const { paymentObj: effectivePayment, rawStatus: capturedRawStatus, captureResult } = createdPayment
            ? await resolvePaymentWithAutoCapture(client, merchantId, createdPayment, options)
            : { paymentObj: null, rawStatus: '', captureResult: null };

        const rawStatus =
            capturedRawStatus ||
            effectivePayment?.status ||
            body.createdPaymentOutput?.paymentStatusCategory ||
            body.status ||
            '';

        const effectiveBody = effectivePayment && effectivePayment !== createdPayment
            ? {
                ...body,
                createdPaymentOutput: {
                    ...(body.createdPaymentOutput || {}),
                    payment: effectivePayment,
                },
            }
            : body;

        const mappedStatus = mapWorldlineStatusToInternal(rawStatus, effectiveBody);

        return {
            status: mappedStatus,
            rawStatus,
            transactionId,
            captureTriggered: Boolean(captureResult?.captured),
            captureError: captureResult?.error || '',
            response: effectiveBody !== body ? { ...response, body: effectiveBody } : response,
            isMock: false,
        };
    } catch (error) {
        console.error('❌ [ANZ Worldline API] GetHostedCheckout Error:', error?.message || error);
        throw createGatewayUnavailableError(
            `Failed to retrieve ANZ Worldline transaction status: ${error?.message || 'Gateway API unreachable'}`,
            error?.code || 'GATEWAY_UNAVAILABLE'
        );
    }
};

const REFUND_REJECTED_TOKENS = [
    'REFUND_REJECTED',
    'REFUND_FAILED',
    'REFUND_CANCELLED',
    'PAYMENT.REFUND_REJECTED',
    'REFUND.REJECTED',
    'REFUND.FAILED',
    'REFUND.CANCELLED',
];
const REFUNDED_TOKENS = ['REFUNDED', 'REFUND_REQUESTED', 'REFUNDED_BY_MERCHANT'];
const CANCELLED_TOKENS = ['CANCELLED', 'CANCELLED_BY_CONSUMER', 'CANCELLED_BY_MERCHANT', 'REVERSED'];
const FAILED_TOKENS = [
    'REJECTED',
    'REJECTED_CAPTURE',
    'CLIENT_NOT_ELIGIBLE_FOR_SELECTED_PAYMENT_PRODUCT',
    'FAILED',
    'CHARGEBACKED',
    'UNSUCCESSFUL',
    'EXPIRED_NO_SESSION',
    'NO_CHECKOUT_SESSION',
];
const PENDING_TOKENS = [
    'CREATED',
    'REDIRECTED',
    'PENDING_PAYMENT',
    'PENDING_COMPLETION',
    'AUTHORIZATION_REQUESTED',
    'CAPTURE_REQUESTED',
    'PENDING_CAPTURE',
    'IN_PROGRESS',
    'PAYMENT_CREATED',
    'PENDING_APPROVAL',
    'PENDING_FRAUD_APPROVAL',
    'WAITING_FOR_PAYMENT',
    'PENDING_MERCHANT',
    'PENDING_CONNECT_OR_3RD_PARTY',
    'REQUIRES_APPROVAL',
    'STATUS_UNKNOWN',
];
const SUCCESS_TOKENS = ['PAID', 'CAPTURED', 'COMPLETED', 'PAYMENT_CREATED_SUCCESS', '9', '91', '900'];

export const KNOWN_WORLDLINE_STATUSES = new Set([
    ...REFUND_REJECTED_TOKENS,
    ...REFUNDED_TOKENS,
    ...CANCELLED_TOKENS,
    ...FAILED_TOKENS,
    ...PENDING_TOKENS,
    ...SUCCESS_TOKENS,
]);

export const isKnownWorldlineStatus = (rawStatus) => {
    const normalized = String(rawStatus || '').trim().toUpperCase();
    if (!normalized) return false;
    if (KNOWN_WORLDLINE_STATUSES.has(normalized)) return true;
    const suffix = normalized.includes('.') ? normalized.split('.').pop() : '';
    return Boolean(suffix && KNOWN_WORLDLINE_STATUSES.has(suffix));
};

/**
 * Central mapping of ANZ Worldline status strings to internal payment statuses.
 * Explicit intermediate/terminal payment statuses take precedence over coarse category hints.
 */
export const mapWorldlineStatusToInternal = (rawStatus, responseObj = {}) => {
    const checkoutStatus = String(responseObj?.status || '').toUpperCase();
    const category = String(
        responseObj?.createdPaymentOutput?.paymentStatusCategory ||
        responseObj?.paymentStatusCategory ||
        ''
    ).toUpperCase();

    const createdPayment =
        responseObj?.createdPaymentOutput?.payment ||
        responseObj?.payment ||
        responseObj?.refund ||
        (responseObj?.statusOutput ? responseObj : null);

    const pStatus = String(createdPayment?.status || '').toUpperCase();
    const statusCategory = String(
        createdPayment?.statusOutput?.statusCategory ||
        responseObj?.statusOutput?.statusCategory ||
        ''
    ).toUpperCase();
    const statusCode = createdPayment?.statusOutput?.statusCode ?? responseObj?.statusOutput?.statusCode;
    const statusUpper = String(rawStatus || '').toUpperCase();

    const refundObj = responseObj?.refund || null;
    const refundStatus = String(refundObj?.status || '').toUpperCase();
    const refundStatusCategory = String(refundObj?.statusOutput?.statusCategory || '').toUpperCase();
    const hasRefundContext = Boolean(refundObj) || statusUpper.includes('REFUND') || pStatus.includes('REFUND');

    // 0. Rejected / failed / cancelled refund events must NOT map to REFUNDED, SUCCESS, or ordinary FAILED
    if (
        hasRefundContext && (
            REFUND_REJECTED_TOKENS.includes(statusUpper) ||
            REFUND_REJECTED_TOKENS.includes(refundStatus) ||
            REFUND_REJECTED_TOKENS.includes(pStatus) ||
            FAILED_TOKENS.includes(refundStatus) ||
            CANCELLED_TOKENS.includes(refundStatus) ||
            FAILED_TOKENS.includes(refundStatusCategory) ||
            CANCELLED_TOKENS.includes(refundStatusCategory) ||
            statusUpper.includes('REJECT') ||
            statusUpper.includes('FAIL') ||
            statusUpper.includes('CANCEL') ||
            statusUpper.includes('REVERS') ||
            statusUpper.includes('CHARGEBACK') ||
            refundStatus.includes('REJECT') ||
            refundStatus.includes('FAIL') ||
            refundStatus.includes('CANCEL') ||
            (Boolean(refundObj) && (FAILED_TOKENS.includes(pStatus) || CANCELLED_TOKENS.includes(pStatus)))
        )
    ) {
        return 'REFUND_REJECTED';
    }

    // 1. Refunded states (only positive refund confirmation / request events reach here)
    if (
        REFUNDED_TOKENS.includes(pStatus) ||
        REFUNDED_TOKENS.includes(refundStatus) ||
        REFUNDED_TOKENS.includes(statusUpper) ||
        statusUpper.endsWith('.REFUNDED') ||
        statusUpper.endsWith('.REFUND_REQUESTED') ||
        statusUpper.endsWith('.REFUNDED_BY_MERCHANT') ||
        refundStatus.includes('REFUND') ||
        statusUpper.includes('REFUND')
    ) {
        return 'REFUNDED';
    }

    // 2. Cancelled / Reversed states
    if (
        CANCELLED_TOKENS.includes(pStatus) ||
        CANCELLED_TOKENS.includes(statusUpper) ||
        CANCELLED_TOKENS.includes(checkoutStatus) ||
        CANCELLED_TOKENS.includes(category) ||
        statusUpper.includes('CANCELLED') ||
        statusUpper.endsWith('.REVERSED')
    ) {
        return 'CANCELLED';
    }

    // 3. Failed / Rejected / Ineligible states
    if (
        FAILED_TOKENS.includes(pStatus) ||
        FAILED_TOKENS.includes(statusUpper) ||
        FAILED_TOKENS.includes(checkoutStatus) ||
        FAILED_TOKENS.includes(category) ||
        FAILED_TOKENS.includes(statusCategory) ||
        statusUpper.includes('REJECTED') ||
        statusUpper.includes('FAILED') ||
        statusUpper.endsWith('.CHARGEBACKED')
    ) {
        return 'FAILED';
    }

    // 4. Explicit Pending / Intermediate / Awaiting-Capture states (must keep polling)
    if (
        PENDING_TOKENS.includes(pStatus) ||
        PENDING_TOKENS.includes(statusUpper) ||
        statusUpper.endsWith('.PENDING_CAPTURE') ||
        statusUpper.endsWith('.AUTHORIZATION_REQUESTED') ||
        statusUpper.endsWith('.CAPTURE_REQUESTED') ||
        statusUpper.endsWith('.CREATED') ||
        statusUpper.endsWith('.REDIRECTED')
    ) {
        return 'PENDING';
    }

    // 5. Confirmed settled / paid states
    if (
        SUCCESS_TOKENS.includes(pStatus) ||
        SUCCESS_TOKENS.includes(statusUpper) ||
        statusUpper.endsWith('.PAID') ||
        statusUpper.endsWith('.CAPTURED') ||
        (!pStatus && (category === 'SUCCESSFUL' || statusCategory === 'COMPLETED' || statusCode === 9 || statusCode === 91))
    ) {
        return 'SUCCESS';
    }

    const unmappedCandidate = pStatus || statusUpper || checkoutStatus;
    if (unmappedCandidate) {
        console.warn(`[ANZ] Unmapped status: ${unmappedCandidate}`);
    }

    // 6. Checkout-level pending fallback
    if (PENDING_TOKENS.includes(checkoutStatus) || PENDING_TOKENS.includes(statusCategory)) {
        return 'PENDING';
    }

    return 'PENDING';
};

const safeTimingCompare = (a, b) => {
    const bufA = Buffer.from(String(a), 'utf8');
    const bufB = Buffer.from(String(b), 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
};

/**
 * Verify ANZ Worldline Webhook signature and return the verified/parsed event.
 * Always awaits SDK verification and hashes exact rawBody bytes.
 */
export const verifyAndParseWebhook = async (req) => {
    const { isProd } = getCredentials();
    const signature = req.headers['x-gcs-signature'] || req.headers['x-anz-signature'];
    const keyId = req.headers['x-gcs-keyid'];
    const webhookSecret = process.env.ANZ_WORLDLINE_WEBHOOK_SECRET || process.env.ANZ_WEBHOOK_SECRET;

    const rawBody = req.rawBody
        ? req.rawBody
        : Buffer.isBuffer(req.body)
            ? req.body
            : typeof req.body === 'string'
                ? req.body
                : JSON.stringify(req.body || {});

    let parsedBody = req.body;
    if (Buffer.isBuffer(req.body) || typeof req.body === 'string') {
        try {
            parsedBody = JSON.parse(req.body.toString('utf8'));
        } catch {
            return { valid: false, reason: 'Malformed webhook JSON payload.' };
        }
    }

    if (!signature || !webhookSecret) {
        if (isProd) {
            console.warn('⚠️ [ANZ Webhook Rejected] Missing signature header or secret key in production mode.');
            return { valid: false, reason: 'Missing signature header or webhook secret in production mode.' };
        }
        return { valid: true, event: parsedBody, unverifiedDev: true };
    }

    // Standard Worldline / ANZ Online Payments webhook headers: X-GCS-Signature + X-GCS-KeyId
    if (req.headers['x-gcs-signature'] && keyId) {
        try {
            const webhooksHelper = onlinePaymentsSdk.webhooks.init({
                getSecretKey: async () => webhookSecret,
            });
            const event = await webhooksHelper.unmarshal(rawBody, req.headers);
            return { valid: true, event };
        } catch (err) {
            console.warn('⚠️ [ANZ Webhook Rejected] SDK signature verification failed:', err.message);
            return { valid: false, reason: err.message };
        }
    }

    // Fallback HMAC-SHA256 verification when custom header x-anz-signature is used without X-GCS-KeyId
    try {
        const expectedBase64 = crypto
            .createHmac('sha256', webhookSecret)
            .update(rawBody)
            .digest('base64');
        const expectedHex = crypto
            .createHmac('sha256', webhookSecret)
            .update(rawBody)
            .digest('hex');

        if (safeTimingCompare(signature, expectedBase64) || safeTimingCompare(signature, expectedHex)) {
            return { valid: true, event: parsedBody };
        }
        console.warn('⚠️ [ANZ Webhook Rejected] HMAC signature mismatch.');
        return { valid: false, reason: 'Signature mismatch.' };
    } catch (err) {
        console.warn('⚠️ [ANZ Webhook Rejected] Signature verification error:', err.message);
        return { valid: false, reason: err.message };
    }
};

/**
 * Backward-compatible async signature check helper
 */
export const verifyWebhookSignature = async (req) => {
    const result = await verifyAndParseWebhook(req);
    return result.valid;
};

export default {
    createHostedCheckoutSession,
    getHostedCheckoutStatus,
    getPaymentByIdFromGateway,
    captureAuthorizedPayment,
    mapWorldlineStatusToInternal,
    verifyAndParseWebhook,
    verifyWebhookSignature,
};
