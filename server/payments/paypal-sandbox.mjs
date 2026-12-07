import { Buffer } from 'node:buffer'

const BASE_URL = 'https://api-m.sandbox.paypal.com'
const PROVIDER_ID = /^[A-Z0-9]{5,32}$/
const LOCAL_ID = /^[A-Za-z0-9._:-]{1,127}$/
const REQUEST_ID = /^[A-Za-z0-9-]{1,38}$/

export class PayPalSandboxError extends Error {
  constructor(code, status) {
    super(code)
    this.code = code
    this.status = status
  }
}

function requireValue(condition, code) {
  if (!condition) throw new PayPalSandboxError(code)
}

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value)
}

export function usdValue(cents) {
  requireValue(Number.isSafeInteger(cents) && cents > 0, 'INVALID_EXPECTED_AMOUNT')
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
}

function amountMatches(amount, cents) {
  if (amount?.currency_code !== 'USD' || !matches(/^(?:0|[1-9]\d{0,13})(?:\.\d{1,2})?$/, amount.value)) return false
  const [whole, fraction = ''] = amount.value.split('.')
  return `${whole}.${fraction.padEnd(2, '0')}` === usdValue(cents)
}

function verifyOrderBinding(order, expected) {
  const units = order?.purchase_units
  requireValue(matches(PROVIDER_ID, expected.paypalOrderId) && order?.id === expected.paypalOrderId && order.intent === 'CAPTURE', 'ORDER_MISMATCH')
  requireValue(Array.isArray(units) && units.length === 1, 'PURCHASE_UNIT_MISMATCH')
  const unit = units[0]
  requireValue(matches(LOCAL_ID, expected.orderId) && matches(LOCAL_ID, expected.attemptId) &&
    unit?.reference_id === expected.orderId && unit?.custom_id === expected.attemptId, 'ORDER_ASSOCIATION_MISMATCH')
  requireValue(matches(PROVIDER_ID, expected.merchantId) && unit?.payee?.merchant_id === expected.merchantId, 'PAYEE_MISMATCH')
  requireValue(amountMatches(unit.amount, expected.usdCents), 'ORDER_AMOUNT_MISMATCH')
  return unit
}

// A provider observation is not a persisted Website Orders status.
export function observePayPalOrder(order, expected) {
  const unit = verifyOrderBinding(order, expected)
  const captures = unit.payments?.captures ?? []
  requireValue(Array.isArray(captures) && captures.length <= 1, 'CONFLICTING_CAPTURES')
  if (captures.length === 0) {
    requireValue(!expected.captureId && order.status !== 'COMPLETED', 'CAPTURE_MISSING')
    return { orderStatus: order.status, capture: null }
  }
  const capture = captures[0]
  requireValue(matches(PROVIDER_ID, capture?.id) && (!expected.captureId || expected.captureId === capture.id), 'CAPTURE_ID_MISMATCH')
  requireValue(amountMatches(capture.amount, expected.usdCents), 'CAPTURE_AMOUNT_MISMATCH')
  requireValue(!capture.payee || capture.payee.merchant_id === expected.merchantId, 'CAPTURE_PAYEE_MISMATCH')
  const supported = ['COMPLETED', 'PENDING', 'DECLINED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED']
  requireValue(supported.includes(capture.status), 'UNKNOWN_CAPTURE_STATUS')
  requireValue(capture.status !== 'COMPLETED' || (order.status === 'COMPLETED' && capture.final_capture === true), 'CAPTURE_NOT_FINAL')
  return {
    orderStatus: order.status,
    capture: { id: capture.id, status: capture.status, grossUsdCents: expected.usdCents, currency: 'USD' },
  }
}

export function createPayPalSandboxClient({ clientId, clientSecret, merchantId, webhookId }, { fetchImpl = globalThis.fetch } = {}) {
  requireValue(typeof clientId === 'string' && clientId && typeof clientSecret === 'string' && clientSecret && matches(PROVIDER_ID, merchantId), 'SANDBOX_NOT_CONFIGURED')
  let cachedToken
  let tokenRequest

  async function request(path, options) {
    let response
    try {
      response = await fetchImpl(BASE_URL + path, {
        ...options, redirect: 'error', signal: AbortSignal.timeout(10000),
      })
    } catch {
      throw new PayPalSandboxError('PAYPAL_OUTCOME_UNCERTAIN')
    }
    if (!response.ok) throw new PayPalSandboxError('PAYPAL_HTTP_ERROR', response.status)
    try {
      return await response.json()
    } catch {
      throw new PayPalSandboxError('PAYPAL_OUTCOME_UNCERTAIN')
    }
  }

  async function accessToken() {
    if (cachedToken?.usableUntil > Date.now()) return cachedToken.value
    if (!tokenRequest) {
      tokenRequest = request('/v1/oauth2/token', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      }).then(body => {
        requireValue(typeof body?.access_token === 'string' && body.access_token &&
          Number.isFinite(body.expires_in) && body.expires_in > 0, 'PAYPAL_INVALID_TOKEN_RESPONSE')
        cachedToken = { value: body.access_token, usableUntil: Date.now() + Math.max(0, body.expires_in - 60) * 1000 }
        return cachedToken.value
      }).finally(() => { tokenRequest = undefined })
    }
    return tokenRequest
  }

  async function call(path, { method = 'GET', body, requestId } = {}) {
    const token = await accessToken()
    try {
      return await request(path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(requestId ? { 'PayPal-Request-Id': requestId, Prefer: 'return=representation' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    } catch (error) {
      if (error.status === 401 && cachedToken?.value === token) cachedToken = undefined
      // Never automatically repeat a mutation after an uncertain response.
      throw error
    }
  }

  function resourcePath(path, id) {
    requireValue(matches(PROVIDER_ID, id), 'INVALID_PROVIDER_ID')
    return `${path}/${id}`
  }

  const ordersPath = '/v2/checkout/orders'
  return Object.freeze({
    async verifyCredentials() { await accessToken() },
    async createOrder(snapshot) {
      const { orderId, attemptId, usdCents, shipping, createRequestId } = snapshot
      requireValue(matches(LOCAL_ID, orderId) && matches(LOCAL_ID, attemptId) &&
        matches(REQUEST_ID, createRequestId), 'INVALID_PERSISTED_ATTEMPT')
      requireValue(typeof shipping?.fullName === 'string' && shipping.fullName.trim() &&
        typeof shipping?.address?.address_line_1 === 'string' && shipping.address.address_line_1.trim() &&
        matches(/^[A-Z]{2}$/, shipping.address.country_code), 'INVALID_PERSISTED_SHIPPING')
      const order = await call(ordersPath, {
        method: 'POST', requestId: createRequestId,
        body: {
          intent: 'CAPTURE',
          purchase_units: [{
            reference_id: orderId, custom_id: attemptId,
            payee: { merchant_id: merchantId },
            amount: { currency_code: 'USD', value: usdValue(usdCents) },
            shipping: { name: { full_name: shipping.fullName }, address: shipping.address },
          }],
          payment_source: { paypal: { experience_context: { shipping_preference: 'SET_PROVIDED_ADDRESS' } } },
        },
      })
      const expected = { ...snapshot, merchantId, paypalOrderId: order?.id }
      verifyOrderBinding(order, expected)
      return { paypalOrderId: order.id }
    },

    async reconcileOrder(snapshot) {
      const order = await call(resourcePath(ordersPath, snapshot.paypalOrderId))
      return observePayPalOrder(order, { ...snapshot, merchantId })
    },

    async captureApprovedOrder(snapshot) {
      requireValue(matches(REQUEST_ID, snapshot.captureRequestId) && snapshot.captureRequestId !== snapshot.createRequestId, 'INVALID_CAPTURE_REQUEST_ID')
      const expected = { ...snapshot, merchantId }
      const path = resourcePath(ordersPath, snapshot.paypalOrderId)
      const before = observePayPalOrder(await call(path), expected)
      if (before.capture || before.orderStatus !== 'APPROVED') return before
      await call(`${path}/capture`, { method: 'POST', requestId: snapshot.captureRequestId, body: {} })
      // Retrieve independently: capture responses can omit binding and payee fields.
      return observePayPalOrder(await call(path), expected)
    },

    retrieveCapture(captureId) {
      return call(resourcePath('/v2/payments/captures', captureId))
    },

    async verifyWebhook(headers, event) {
      requireValue(matches(/^[A-Za-z0-9-]{5,128}$/, webhookId), 'SANDBOX_WEBHOOK_NOT_CONFIGURED')
      if (!event || typeof event !== 'object' || !matches(LOCAL_ID, event.id) || typeof event.event_type !== 'string') return false
      const body = { webhook_id: webhookId, webhook_event: event }
      for (const [key, header] of Object.entries({
        auth_algo: 'auth-algo', cert_url: 'cert-url', transmission_id: 'transmission-id',
        transmission_sig: 'transmission-sig', transmission_time: 'transmission-time',
      })) {
        const value = headers.get(`paypal-${header}`)
        if (!value || value.length > 4096) return false
        body[key] = value
      }
      const result = await call('/v1/notifications/verify-webhook-signature', { method: 'POST', body })
      return result?.verification_status === 'SUCCESS'
    },
  })
}
