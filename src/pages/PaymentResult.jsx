import { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams, Link, useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import {
  CheckCircle2, XCircle, AlertTriangle, RefreshCw,
  Home, PhoneCall, Copy, Check, Clock, RotateCcw
} from 'lucide-react';
import api from '../utils/api';
import SEO from '../components/SEO';

const MAX_AUTO_POLLS = 5;
const AUTO_POLL_INTERVAL_MS = 3000;

const PaymentResult = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const paymentId = searchParams.get('paymentId');
  const hostedCheckoutId = searchParams.get('hostedCheckoutId');
  const queryStatus = searchParams.get('status');

  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [payment, setPayment] = useState(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [pollCount, setPollCount] = useState(0);

  const isMountedRef = useRef(true);
  const inFlightRef = useRef(false);

  const idToUse = paymentId || hostedCheckoutId;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const verifyPayment = useCallback(async ({ background = false } = {}) => {
    if (!idToUse) {
      if (isMountedRef.current) {
        setError('Invalid or missing Payment Reference in query parameters.');
        setLoading(false);
        setChecking(false);
      }
      return;
    }

    if (inFlightRef.current) return;
    inFlightRef.current = true;

    if (isMountedRef.current) {
      if (background) {
        setChecking(true);
      } else {
        setLoading(true);
      }
      setError('');
    }

    try {
      const response = await api.get(`/payments/${encodeURIComponent(idToUse)}/status`, {
        params: { hostedCheckoutId, status: queryStatus },
        timeout: 15000,
      });

      if (!isMountedRef.current) return;

      if (response.data && response.data.success && response.data.data) {
        setPayment(response.data.data);
      } else {
        setError(response.data?.message || 'Could not verify transaction status.');
      }
    } catch (err) {
      console.error('Payment status verification error:', err);
      if (!isMountedRef.current) return;
      // Keep existing payment summary visible if we already fetched it once
      setError(
        err.code === 'ECONNABORTED'
          ? 'Verification timed out while contacting the payment server. Please check status again.'
          : err.response?.data?.message || 'Unable to verify payment status right now. Please try again.'
      );
    } finally {
      inFlightRef.current = false;
      if (isMountedRef.current) {
        setLoading(false);
        setChecking(false);
      }
    }
  }, [idToUse, hostedCheckoutId, queryStatus]);

  // Initial verification on mount / query change
  useEffect(() => {
    setPollCount(0);
    verifyPayment({ background: false });
  }, [verifyPayment]);

  // Bounded automatic background re-check when payment is PENDING (never infinite)
  useEffect(() => {
    if (!payment || payment.status !== 'PENDING') return;
    if (pollCount >= MAX_AUTO_POLLS) return;

    const timer = setTimeout(() => {
      setPollCount((c) => c + 1);
      verifyPayment({ background: true });
    }, AUTO_POLL_INTERVAL_MS);

    return () => clearTimeout(timer);
  }, [payment, pollCount, verifyPayment]);

  const handleManualRefresh = () => {
    setPollCount(0);
    verifyPayment({ background: Boolean(payment) });
  };

  const handleSafeRetry = () => {
    if (payment?.packageDetails?.formType === 'pay-online-invoice') {
      navigate('/pay-online');
      return;
    }
    navigate('/');
  };

  const copyToClipboard = (text) => {
    if (!text) return;
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const formatDate = (dateStr) => {
    if (!dateStr) return 'N/A';
    return new Date(dateStr).toLocaleString('en-AU', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const formatAmount = (val, curr = 'AUD') => {
    if (val === undefined || val === null) return 'N/A';
    return `$${Number(val).toLocaleString('en-AU', { minimumFractionDigits: 2 })} ${curr}`;
  };

  return (
    <main className="min-h-screen bg-slate-50/50 pt-36 sm:pt-40 lg:pt-44 pb-20 flex items-center justify-center px-4">
      <SEO
        title="Payment Confirmation | Aussie Smart Energy"
        description="Aussie Smart Energy payment confirmation."
        canonical="/payment/result"
        noIndex={true}
      />
      <motion.div
        initial={{ opacity: 0, y: 25 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className="w-full max-w-xl bg-white rounded-3xl shadow-xl border border-slate-200/80 overflow-hidden"
      >
        {/* Loading State */}
        {loading && (
          <div className="p-12 text-center space-y-4">
            <RefreshCw className="w-12 h-12 text-[#006ab7] animate-spin mx-auto" />
            <h2 className="text-2xl font-extrabold text-[#003b73]">Verifying Payment Status</h2>
            <p className="text-sm text-slate-500 max-w-sm mx-auto">
              Please wait while our backend securely verifies your transaction status with ANZ Worldline Solutions...
            </p>
          </div>
        )}

        {/* Error State (when no payment object could be loaded) */}
        {!loading && error && !payment && (
          <div className="p-8 text-center space-y-6">
            <div className="w-16 h-16 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center mx-auto">
              <XCircle className="w-10 h-10" />
            </div>
            <div>
              <h2 className="text-2xl font-extrabold text-slate-800">Verification Delayed</h2>
              <p className="text-sm text-slate-500 mt-2">{error}</p>
            </div>
            <div className="flex flex-col sm:flex-row justify-center gap-3">
              {idToUse && (
                <button
                  onClick={handleManualRefresh}
                  disabled={checking}
                  className="px-6 py-3 rounded-xl bg-[#003b73] hover:bg-[#002850] text-white font-bold text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-4 h-4 ${checking ? 'animate-spin' : ''}`} />
                  <span>Check Payment Status</span>
                </button>
              )}
              <Link
                to="/"
                className="px-6 py-3 rounded-xl bg-slate-100 text-slate-700 font-bold text-sm hover:bg-slate-200 transition-colors"
              >
                Back to Home
              </Link>
            </div>
          </div>
        )}

        {/* Verified SUCCESS State */}
        {!loading && payment && payment.status === 'SUCCESS' && (
          <div>
            <div className="bg-gradient-to-r from-emerald-600 to-teal-700 p-8 text-center text-white relative overflow-hidden">
              <div className="w-16 h-16 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center mx-auto mb-4 border border-white/30">
                <CheckCircle2 className="w-10 h-10 text-white" />
              </div>
              <span className="inline-block px-3 py-1 rounded-full bg-white/20 text-xs font-bold uppercase tracking-wider mb-2">
                ANZ Worldline Payment Verified
              </span>
              <h1 className="text-2xl sm:text-3xl font-black">Payment Successful!</h1>
              <p className="text-emerald-100 text-sm mt-1">
                Thank you, {payment.customer?.firstName}! Your order has been placed and confirmed.
              </p>
            </div>

            <div className="p-6 sm:p-8 space-y-6">
              <div className="rounded-2xl bg-slate-50 border border-slate-200/80 p-5 space-y-3">
                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-500 font-medium">Status</span>
                  <span className="px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700 font-bold text-xs uppercase">
                    {payment.status}
                  </span>
                </div>

                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-500 font-medium">Order ID</span>
                  <span className="font-mono font-bold text-slate-800 flex items-center gap-1.5">
                    {payment.orderId}
                    <button
                      onClick={() => copyToClipboard(payment.orderId)}
                      className="p-1 text-slate-400 hover:text-slate-600 transition-colors"
                      title="Copy Order ID"
                    >
                      {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  </span>
                </div>

                {payment.projectNumber && (
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-slate-500 font-medium">Project / Reference No.</span>
                    <span className="font-mono font-bold text-slate-800 text-xs">{payment.projectNumber}</span>
                  </div>
                )}

                {payment.transactionId && (
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-slate-500 font-medium">Transaction ID</span>
                    <span className="font-mono font-bold text-slate-800 text-xs">{payment.transactionId}</span>
                  </div>
                )}

                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-500 font-medium">Package</span>
                  <span className="font-bold text-[#003b73]">{payment.packageDetails?.title || 'Solar Package'}</span>
                </div>

                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-500 font-medium">Amount Paid</span>
                  <span className="font-extrabold text-emerald-600 text-lg">
                    {formatAmount(payment.amount, payment.currency)}
                  </span>
                </div>

                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-500 font-medium">Date &amp; Time</span>
                  <span className="text-xs text-slate-600">{formatDate(payment.createdAt)}</span>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <Link
                  to="/"
                  className="flex-1 flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-[#003b73] hover:bg-[#002850] text-white font-extrabold text-sm shadow-md transition-all"
                >
                  <Home className="w-4 h-4" /> Return to Home
                </Link>
                <Link
                  to="/contact"
                  className="flex-1 flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm transition-all"
                >
                  <PhoneCall className="w-4 h-4" /> Contact Support
                </Link>
              </div>
            </div>
          </div>
        )}

        {/* Verified CANCELLED State */}
        {!loading && payment && payment.status === 'CANCELLED' && (
          <div>
            <div className="bg-gradient-to-r from-amber-500 to-orange-600 p-8 text-center text-white">
              <div className="w-16 h-16 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center mx-auto mb-4 border border-white/30">
                <AlertTriangle className="w-10 h-10 text-white" />
              </div>
              <h1 className="text-2xl font-black">Payment Cancelled</h1>
              <p className="text-amber-100 text-sm mt-1">
                You cancelled the checkout session before completing payment.
              </p>
            </div>

            <div className="p-6 sm:p-8 space-y-6">
              <div className="rounded-2xl bg-amber-50 border border-amber-200 p-4 text-xs text-amber-800 leading-relaxed space-y-1">
                <p>
                  No charges were processed for Order <strong>{payment.orderId}</strong> ({formatAmount(payment.amount, payment.currency)}).
                </p>
                <p>You can try completing your order again whenever you are ready.</p>
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  onClick={handleSafeRetry}
                  className="flex-1 py-3 px-4 rounded-xl bg-[#006ab7] hover:bg-[#005596] text-white font-extrabold text-sm shadow-md transition-all text-center cursor-pointer"
                >
                  Try Again
                </button>
                <Link
                  to="/"
                  className="flex-1 py-3 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm transition-all text-center"
                >
                  Back to Home
                </Link>
              </div>
            </div>
          </div>
        )}

        {/* Verified FAILED State */}
        {!loading && payment && payment.status === 'FAILED' && (
          <div>
            <div className="bg-gradient-to-r from-rose-600 to-red-700 p-8 text-center text-white">
              <div className="w-16 h-16 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center mx-auto mb-4 border border-white/30">
                <XCircle className="w-10 h-10 text-white" />
              </div>
              <h1 className="text-2xl font-black">Payment Failed</h1>
              <p className="text-rose-100 text-sm mt-1">
                The transaction was declined or could not be completed.
              </p>
            </div>

            <div className="p-6 sm:p-8 space-y-6">
              <div className="rounded-2xl bg-rose-50 border border-rose-200 p-4 text-xs text-rose-800 leading-relaxed space-y-1">
                <p>
                  Order <strong>{payment.orderId}</strong> ({formatAmount(payment.amount, payment.currency)}) could not be charged.
                </p>
                {payment.transactionId && (
                  <p className="font-mono text-[11px]">Reference: {payment.transactionId}</p>
                )}
                <p>Please check your payment details or contact your card issuer.</p>
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  onClick={handleSafeRetry}
                  className="flex-1 py-3 px-4 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-extrabold text-sm shadow-md transition-all text-center cursor-pointer"
                >
                  Retry Payment
                </button>
                <Link
                  to="/"
                  className="flex-1 py-3 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm transition-all text-center"
                >
                  Back to Home
                </Link>
              </div>
            </div>
          </div>
        )}

        {/* Verified REFUNDED State */}
        {!loading && payment && payment.status === 'REFUNDED' && (
          <div>
            <div className="bg-gradient-to-r from-slate-700 to-slate-800 p-8 text-center text-white">
              <div className="w-16 h-16 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center mx-auto mb-4 border border-white/30">
                <RotateCcw className="w-10 h-10 text-white" />
              </div>
              <h1 className="text-2xl font-black">Payment Refunded</h1>
              <p className="text-slate-200 text-sm mt-1">
                This transaction has been refunded.
              </p>
            </div>

            <div className="p-6 sm:p-8 space-y-6">
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-5 space-y-2.5 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-medium">Order ID</span>
                  <span className="font-mono font-bold text-slate-800">{payment.orderId}</span>
                </div>
                {payment.transactionId && (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 font-medium">Transaction ID</span>
                    <span className="font-mono font-bold text-slate-800 text-xs">{payment.transactionId}</span>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-medium">Amount</span>
                  <span className="font-bold text-slate-800">{formatAmount(payment.amount, payment.currency)}</span>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <Link
                  to="/"
                  className="flex-1 py-3 px-4 rounded-xl bg-[#003b73] hover:bg-[#002850] text-white font-extrabold text-sm text-center transition-all"
                >
                  Back to Home
                </Link>
                <Link
                  to="/contact"
                  className="flex-1 py-3 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm text-center transition-all"
                >
                  Contact Support
                </Link>
              </div>
            </div>
          </div>
        )}

        {/* Verified PENDING State */}
        {!loading && payment && payment.status === 'PENDING' && (
          <div>
            <div className="bg-gradient-to-r from-blue-600 to-indigo-700 p-8 text-center text-white">
              <div className="w-16 h-16 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center mx-auto mb-4 border border-white/30">
                <Clock className="w-10 h-10 text-white" />
              </div>
              <h1 className="text-2xl font-black">Payment Pending Confirmation</h1>
              <p className="text-blue-100 text-sm mt-1">
                Your payment reference {payment.orderId} is awaiting confirmation.
              </p>
            </div>

            <div className="p-6 sm:p-8 space-y-5">
              <div className="rounded-2xl bg-slate-50 border border-slate-200/80 p-4 space-y-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-medium">Order ID</span>
                  <span className="font-mono font-bold text-slate-800 text-xs">{payment.orderId}</span>
                </div>
                {payment.transactionId && (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 font-medium">Transaction Ref</span>
                    <span className="font-mono font-bold text-slate-800 text-xs">{payment.transactionId}</span>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-medium">Amount</span>
                  <span className="font-bold text-[#003b73]">{formatAmount(payment.amount, payment.currency)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-medium">Status</span>
                  <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-bold text-xs uppercase">
                    {payment.status}
                  </span>
                </div>
              </div>

              <div className="rounded-2xl bg-blue-50 border border-blue-200 p-4 text-xs text-blue-900 leading-relaxed text-center space-y-1">
                <p>
                  We are awaiting final confirmation from the ANZ Worldline Gateway. Please do not submit another payment while this transaction is pending.
                </p>
                {pollCount < MAX_AUTO_POLLS && (
                  <p className="font-semibold text-[#006ab7]">
                    {checking
                      ? `Checking with ANZ Worldline... (${pollCount}/${MAX_AUTO_POLLS})`
                      : `Automatically checking confirmation shortly... (${pollCount}/${MAX_AUTO_POLLS})`}
                  </p>
                )}
                {error && <p className="text-rose-600 font-semibold mt-1">{error}</p>}
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  onClick={handleManualRefresh}
                  disabled={checking}
                  className="flex-1 py-3 px-4 rounded-xl bg-[#003b73] hover:bg-[#002850] text-white font-extrabold text-sm shadow-md transition-all text-center cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  <RefreshCw className={`w-4 h-4 ${checking ? 'animate-spin' : ''}`} />
                  <span>{checking ? 'Checking Status...' : 'Check Status Again'}</span>
                </button>
                <Link
                  to="/"
                  className="flex-1 py-3 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm transition-all text-center"
                >
                  Back to Home
                </Link>
              </div>
            </div>
          </div>
        )}
      </motion.div>
    </main>
  );
};

export default PaymentResult;
