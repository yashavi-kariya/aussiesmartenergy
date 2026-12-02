import mongoose from 'mongoose';

let connectInFlight = null;
let reconnectTimer = null;
let listenersAttached = false;
let autoRetryEnabled = false;
let onConnectedCallback = null;
let currentBackoffMs = 5000;
let databaseReadyOverride = null;

export const isDatabaseConnected = () => {
    if (typeof databaseReadyOverride === 'boolean') {
        return databaseReadyOverride;
    }
    return mongoose.connection.readyState === 1;
};

/**
 * Test-only hook for mocked offline integration tests.
 */
export const __setDatabaseReadyForTests = (ready) => {
    databaseReadyOverride = ready;
};

/**
 * Express middleware that blocks payment operations with HTTP 503 until MongoDB is ready.
 */
export const requireDatabaseReady = (req, res, next) => {
    if (!isDatabaseConnected()) {
        return res.status(503).json({
            success: false,
            retryable: true,
            message: 'Payment service is warming up (database connecting). Please retry shortly.',
        });
    }
    return next();
};

const clearReconnectTimer = () => {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
};

const scheduleReconnect = (baseDelayMs = 5000, maxDelayMs = 30000) => {
    if (!autoRetryEnabled || reconnectTimer || connectInFlight || mongoose.connection.readyState === 1) {
        return;
    }

    const delay = currentBackoffMs;
    currentBackoffMs = Math.min(maxDelayMs, currentBackoffMs * 2);

    console.warn(`Scheduling MongoDB reconnect in ${Math.round(delay / 1000)}s...`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        attemptConnect({ baseDelayMs, maxDelayMs }).catch(() => {});
    }, delay);

    if (typeof reconnectTimer.unref === 'function') {
        reconnectTimer.unref();
    }
};

const attachConnectionListeners = (baseDelayMs, maxDelayMs) => {
    if (listenersAttached) return;
    listenersAttached = true;

    mongoose.connection.on('connected', () => {
        clearReconnectTimer();
        currentBackoffMs = baseDelayMs;
        if (typeof onConnectedCallback === 'function') {
            onConnectedCallback();
        }
    });

    mongoose.connection.on('reconnected', () => {
        clearReconnectTimer();
        currentBackoffMs = baseDelayMs;
        console.log('MongoDB reconnected successfully');
        if (typeof onConnectedCallback === 'function') {
            onConnectedCallback();
        }
    });

    mongoose.connection.on('disconnected', () => {
        console.warn('MongoDB disconnected');
        if (autoRetryEnabled) {
            scheduleReconnect(baseDelayMs, maxDelayMs);
        }
    });

    mongoose.connection.on('error', (err) => {
        console.error('MongoDB connection error:', err.message);
    });
};

const attemptConnect = async ({ baseDelayMs = 5000, maxDelayMs = 30000 } = {}) => {
    if (mongoose.connection.readyState === 1) {
        clearReconnectTimer();
        if (typeof onConnectedCallback === 'function') {
            onConnectedCallback();
        }
        return true;
    }

    if (connectInFlight) {
        return connectInFlight;
    }

    // Read MongoDB connection details from the environment with a local fallback.
    const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/aussiesmartenergy';

    connectInFlight = (async () => {
        try {
            // Mask credentials before logging so secrets never appear in Render logs.
            const maskedUri = mongoUri.replace(/:([^:@]+)@/, ':****@');
            console.log(`Connecting to MongoDB: ${maskedUri}`);

            // Open the Mongoose connection without running any application queries.
            await mongoose.connect(mongoUri, {
                serverSelectionTimeoutMS: 10000,
            });

            clearReconnectTimer();
            currentBackoffMs = baseDelayMs;
            console.log('MongoDB connected successfully');
            if (typeof onConnectedCallback === 'function') {
                onConnectedCallback();
            }
            return true;
        } catch (error) {
            // Keep the HTTP process alive so /health/live can still answer quickly.
            console.error('MongoDB connection failed:', error.message);
            if (autoRetryEnabled) {
                scheduleReconnect(baseDelayMs, maxDelayMs);
            }
            return false;
        } finally {
            connectInFlight = null;
        }
    })();

    return connectInFlight;
};

const connectDB = async (options = {}) => {
    const {
        autoRetry = false,
        retryDelayMs = 5000,
        maxRetryDelayMs = 30000,
        onConnected = null,
    } = options;

    if (autoRetry) {
        autoRetryEnabled = true;
    }
    if (typeof onConnected === 'function') {
        onConnectedCallback = onConnected;
    }
    currentBackoffMs = retryDelayMs;
    attachConnectionListeners(retryDelayMs, maxRetryDelayMs);

    return attemptConnect({
        baseDelayMs: retryDelayMs,
        maxDelayMs: maxRetryDelayMs,
    });
};

export default connectDB;
