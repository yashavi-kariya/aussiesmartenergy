# Live $1.00 Payment Test & Log Capture Checklist

Use this checklist to verify the deployed ANZ Worldline payment flow end-to-end with one approved `$1.00 AUD` transaction.

---

## 1. Pre-Test: Confirm Render Environment Variables

In **Render Dashboard -> Backend Service -> Environment -> Environment Variables**, confirm these keys are set (do not share or paste values in logs/chat):

- `NODE_ENV=production`
- `PAYMENT_MODE=production`
- `ANZ_ENVIRONMENT=production`
- `ANZ_API_ENDPOINT=payment.anzworldline-solutions.com.au`
- `ANZ_MERCHANT_ID` (live merchant ID)
- `ANZ_API_KEY` (live API key ID)
- `ANZ_API_SECRET` (live secret API key)
- `ANZ_WEBHOOK_SECRET` (live webhook secret key)
- `FRONTEND_URL=https://www.aussiesmartenergy.com.au`
- `RESEND_API_KEY` (required if testing confirmation email delivery)
- `EMAIL_FROM` (e.g., `Aussie Smart Energy <no-reply@aussiesmartenergy.com.au>`)
- `ADMIN_NOTIFICATION_EMAIL` (optional, for `FAILED` / `>15m PENDING` admin alerts)

Also confirm in the **ANZ Worldline Merchant Portal**:
- **Webhook Notification URL**: `https://aussiesmartenergy.onrender.com/api/payments/webhook` *(or your live backend URL)*
- **Allowed Return URL**: `https://www.aussiesmartenergy.com.au/payment/result`

---

## 2. Perform the `$1.00` Test Payment

1. Open `https://www.aussiesmartenergy.com.au/pay-online` in a standard browser (e.g., Chrome or Safari).
2. Enter:
   - Amount: `1` (`$1.00 AUD`)
   - Project / Reference Number: e.g., `LIVE-TEST-01`
   - An email address for a mailbox you control
   - Valid name and 10-digit Australian phone number
3. Click **Proceed to ANZ Worldline Checkout** and complete the `$1.00` card payment on ANZ Hosted Checkout (including any 3DS2 prompt).
4. Once redirected back to `/payment/result?paymentId=...`, **note**:
   - The **Order ID** shown on screen (format `ORD-ANZ-...`)
   - The **exact local & UTC timestamp** of the payment

---

## 3. What to Check in Render Logs

Open **Render Dashboard -> Logs** around the test timestamp and search for these exact strings:

1. **Background reconciliation job started on boot**:
   - Search: `Scheduled job active (every 180s)`
   - Expected line: `⏱️ [PaymentReconciliation] Scheduled job active (every 180s).`
2. **Webhook received, verified, and processed**:
   - Search: `[ANZ Webhook]`
   - Confirm lines include `eventId`, `eventType`, `signatureValid: true`, and DB update result (`updatedStatus: 'SUCCESS'`), with **no** `Invalid signature rejected`.
3. **Unrecognized ANZ status warnings**:
   - Search: `Unmapped status`
   - Expected: zero matches (if any `[ANZ] Unmapped status: <status>` appears, copy the status string so it can be added explicitly).
4. **Errors or temporary gateway unavailability**:
   - Search: `unavailable` and `Error`
   - Check for any `ANZ Worldline` timeout, `5xx`, or `verificationState` issues.

---

## 4. Run `verifyLivePayment.js` & Gateway Status Scan

From the repo root (with `server/.env` pointing to the same MongoDB database):

```bash
# Verify the live test payment (read-only)
node server/src/scripts/verifyLivePayment.js <ORDER_ID>

# Also scan distinct gatewayStatus values across all payments
node server/src/scripts/verifyLivePayment.js <ORDER_ID> --scan-statuses
```

*(You can pass `<orderId>`, MongoDB `<paymentId>`, or `<hostedCheckoutId>`.)*

---

## 5. What to Send Back for Review

Share these three items (with any secrets, tokens, or personal details removed):

1. The full console output of `node server/src/scripts/verifyLivePayment.js <ORDER_ID> --scan-statuses`.
2. The matching **Render log lines** for `[ANZ Webhook]`, `Scheduled job active (every 180s)`, any `Unmapped status`, and any `unavailable` / error lines.
3. The distinct `gatewayStatus` table output from `--scan-statuses`.

*(Optional for ANZ support escalation: run `node server/src/scripts/exportStuckPaymentsReport.js --days 30` to generate `server/reports/stuck-payments-<date>.csv` and copy the printed support message.)*

---

## 6. Manual Confirmation Checks

- [ ] Confirmation email arrived **exactly once** in the test mailbox (check both **Inbox** and **Spam/Junk**).
- [ ] `/payment/result?paymentId=...` displayed **Payment Successful!** (`status: SUCCESS`) without freezing.
- [ ] Refreshing `/payment/result` kept the receipt and did **not** trigger a duplicate charge or a second email.
- [ ] `/admin/payments` shows **`SUCCESS`**, accurate amount (`$1.00 AUD`), `gatewayStatus` (`CAPTURED` / `PAID`), and `Transaction ID`.
