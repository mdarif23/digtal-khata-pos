# Paper shop

Run an isolated sample checkout with Next.js and the ezPos v2 API. Use Node 22+.

1. In Account → Integrations choose an online-capable business and create a **sandbox** key with products:read, orders:read and orders:write.
2. Copy .env.example to .env.local. Set EZPOS_API_URL to the API origin and EZPOS_SECRET_KEY to the server-only sandbox secret. Keep this file private.
3. Run `npm ci` and `npm run dev`, then open http://127.0.0.1:3100. For a compiled local test use `npm run build` followed by `npm start`.
4. Choose a quantity, review the API total and confirm a fictional cash-on-delivery order. Refresh its order and payment status. Interrupt a request and retry in the same tab to reuse the order reference.

The sandbox has ten notebooks. Reset the sandbox key from Integrations to clear its sample orders. The API rejects live keys with the sandbox header. Receipts use a signed order number and do not expose credentials. Only the fixed fictional buyer is supported. No payment gateway, customer login or shipment is connected. Do not publish this sample or repurpose the sample route for live checkout. See the commercial website guide for customer ownership checks and payment verification.
