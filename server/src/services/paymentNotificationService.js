import Payment from '../models/Payment.js';

let customNotificationSender = null;

/**
 * Test-only hook to intercept email/alert dispatches without external network calls.
 */
export const __setNotificationSenderForTests = (senderFn) => {
    customNotificationSender = senderFn;
};

const getEmailProviderConfig = () => {
    const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
    const webhookUrl = (process.env.PAYMENT_EMAIL_WEBHOOK_URL || '').trim();
    const emailFrom = (process.env.EMAIL_FROM || 'Aussie Smart Energy <no-reply@aussiesmartenergy.com.au>').trim();
    const adminEmail = (process.env.ADMIN_NOTIFICATION_EMAIL || '').trim();
    const adminWebhookUrl = (process.env.ADMIN_ALERT_WEBHOOK_URL || webhookUrl).trim();

    return {
        resendApiKey,
        webhookUrl,
        emailFrom,
        adminEmail,
        adminWebhookUrl,
        hasCustomerTransport: Boolean(customNotificationSender || resendApiKey || webhookUrl),
        hasAdminTransport: Boolean(customNotificationSender || (resendApiKey && adminEmail) || adminWebhookUrl),
    };
};

const dispatchEmailPayload = async ({ to, subject, html, text, metadata }) => {
    if (customNotificationSender) {
        return await customNotificationSender({ to, subject, html, text, metadata });
    }

    const { resendApiKey, webhookUrl, emailFrom } = getEmailProviderConfig();

    if (resendApiKey) {
        const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${resendApiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                from: emailFrom,
                to: Array.isArray(to) ? to : [to],
                subject,
                html,
                text,
            }),
        });
        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            throw new Error(`Resend API error (${res.status}): ${errText}`);
        }
        return true;
    }

    if (webhookUrl) {
        const headers = { 'Content-Type': 'application/json' };
        if (process.env.PAYMENT_EMAIL_WEBHOOK_SECRET) {
            headers['x-webhook-secret'] = process.env.PAYMENT_EMAIL_WEBHOOK_SECRET;
        }
        const res = await fetch(webhookUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify({ to, subject, html, text, metadata }),
        });
        if (!res.ok) {
            throw new Error(`Email webhook error (${res.status})`);
        }
        return true;
    }

    return false;
};

/**
 * Send a customer confirmation email at most once per confirmed SUCCESS payment.
 */
export const notifyCustomerPaymentSuccess = async (payment) => {
    if (!payment || payment.status !== 'SUCCESS' || payment.confirmationEmailSent) {
        return { sent: false, reason: 'not_eligible_or_already_sent' };
    }

    const recipientEmail = payment.customer?.email;
    if (!recipientEmail) {
        return { sent: false, reason: 'missing_customer_email' };
    }

    const config = getEmailProviderConfig();
    if (!config.hasCustomerTransport) {
        console.log(`ℹ️ [PaymentNotification] Payment ${payment.orderId} confirmed SUCCESS; confirmation email skipped (no mail provider configured).`);
        return { sent: false, reason: 'no_mail_transport_configured' };
    }

    // Atomically claim confirmationEmailSent so concurrent paths (webhook + status check + cron) never send twice
    const claimed = await Payment.findOneAndUpdate(
        { _id: payment._id, status: 'SUCCESS', confirmationEmailSent: { $ne: true } },
        { $set: { confirmationEmailSent: true, confirmationEmailSentAt: new Date() } },
        { new: true }
    );

    if (!claimed) {
        return { sent: false, reason: 'already_claimed' };
    }

    const formattedAmount = `$${Number(claimed.amount || 0).toLocaleString('en-AU', { minimumFractionDigits: 2 })} ${claimed.currency || 'AUD'}`;
    const firstName = claimed.customer?.firstName || 'Customer';
    const subject = `Payment Confirmed — ${claimed.orderId} | Aussie Smart Energy`;
    const text = [
        `Hi ${firstName},`,
        '',
        `Thank you for your payment to Aussie Smart Energy.`,
        `Order Reference: ${claimed.orderId}`,
        claimed.projectNumber ? `Project Reference: ${claimed.projectNumber}` : null,
        claimed.transactionId ? `Transaction ID: ${claimed.transactionId}` : null,
        `Amount Paid: ${formattedAmount}`,
        `Package: ${claimed.packageDetails?.title || 'Solar / Battery Package'}`,
        '',
        `If you have any questions, please reply or contact our support team quoting ${claimed.orderId}.`,
    ].filter(Boolean).join('\n');

    const html = `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#1e293b;">
            <h2 style="color:#003b73;">Payment Confirmed</h2>
            <p>Hi ${firstName},</p>
            <p>Thank you for your payment to <strong>Aussie Smart Energy</strong>. Your transaction has been verified.</p>
            <table style="width:100%;border-collapse:collapse;background:#f8fafc;border:1px solid #e2e8f0;">
                <tr><td style="padding:8px 12px;"><strong>Order ID</strong></td><td style="padding:8px 12px;">${claimed.orderId}</td></tr>
                ${claimed.projectNumber ? `<tr><td style="padding:8px 12px;"><strong>Project Ref</strong></td><td style="padding:8px 12px;">${claimed.projectNumber}</td></tr>` : ''}
                ${claimed.transactionId ? `<tr><td style="padding:8px 12px;"><strong>Transaction ID</strong></td><td style="padding:8px 12px;">${claimed.transactionId}</td></tr>` : ''}
                <tr><td style="padding:8px 12px;"><strong>Amount Paid</strong></td><td style="padding:8px 12px;color:#059669;font-weight:bold;">${formattedAmount}</td></tr>
            </table>
            <p style="font-size:12px;color:#64748b;margin-top:16px;">Please keep your Order ID for your records.</p>
        </div>
    `;

    try {
        await dispatchEmailPayload({
            to: recipientEmail,
            subject,
            text,
            html,
            metadata: {
                type: 'payment_success',
                paymentId: String(claimed._id),
                orderId: claimed.orderId,
                transactionId: claimed.transactionId || '',
            },
        });
        console.log(`📧 [PaymentNotification] Confirmation email sent for ${claimed.orderId}`);
        return { sent: true };
    } catch (err) {
        // Roll back claim on transport failure so a subsequent sync/retry can try again
        await Payment.findOneAndUpdate(
            { _id: claimed._id },
            { $set: { confirmationEmailSent: false, confirmationEmailSentAt: null } }
        ).catch(() => {});
        console.warn(`⚠️ [PaymentNotification] Failed to send confirmation email for ${claimed.orderId}:`, err.message);
        return { sent: false, error: err.message };
    }
};

/**
 * Optionally notify admin on FAILED or long-PENDING (>15 min) payments (at most once per payment).
 */
export const notifyAdminPaymentAlert = async (payment, reason = 'FAILED') => {
    if (!payment || payment.adminAlertSentAt) {
        return { sent: false };
    }

    const config = getEmailProviderConfig();
    if (!config.hasAdminTransport) {
        return { sent: false, reason: 'no_admin_transport_configured' };
    }

    const claimed = await Payment.findOneAndUpdate(
        { _id: payment._id, adminAlertSentAt: null },
        { $set: { adminAlertSentAt: new Date() } },
        { new: true }
    );
    if (!claimed) {
        return { sent: false };
    }

    const target = config.adminEmail || 'admin-alert';
    const subject = `[Payment Alert: ${reason}] ${claimed.orderId} ($${claimed.amount} ${claimed.currency})`;
    const text = `Payment ${claimed.orderId} (${claimed.status}) triggered alert: ${reason}. Gateway status: ${claimed.gatewayStatus || 'N/A'}. Error: ${claimed.lastGatewayError || 'None'}.`;

    try {
        await dispatchEmailPayload({
            to: target,
            subject,
            text,
            html: `<p>${text}</p>`,
            metadata: {
                type: 'admin_payment_alert',
                reason,
                paymentId: String(claimed._id),
                orderId: claimed.orderId,
                status: claimed.status,
            },
        });
        return { sent: true };
    } catch (err) {
        console.warn(`⚠️ [PaymentNotification] Admin alert dispatch warning for ${claimed.orderId}:`, err.message);
        return { sent: false, error: err.message };
    }
};

export default {
    notifyCustomerPaymentSuccess,
    notifyAdminPaymentAlert,
    __setNotificationSenderForTests,
};
