import { randomUUID } from 'node:crypto'
import { connectOrderStorage } from './order-storage.mjs'
import { createPayPalSandboxClient } from './paypal-sandbox.mjs'

// Internal only, after caller has independently authorized the specific attempt.
// Do not expose this service to browser routes without an order-specific capability.
export async function connectSandboxLifecycle(env) {
  if (env.WEBSITE_ORDER_MASTER_ENVIRONMENT !== 'sandbox' || env.VERCEL_ENV === 'production') throw new Error('SANDBOX_REQUIRED')
  const storage = await connectOrderStorage(env)
  const paypal = createPayPalSandboxClient({
    clientId:env.PAYPAL_SANDBOX_CLIENT_ID, clientSecret:env.PAYPAL_SANDBOX_CLIENT_SECRET,
    merchantId:env.PAYPAL_SANDBOX_MERCHANT_ID, webhookId:env.PAYPAL_SANDBOX_WEBHOOK_ID,
  })
  const health = await storage.send({operation:'storageHealth',request_timestamp:Date.now(),nonce:randomUUID()})
  if (!health?.ok || health.environment !== 'sandbox' || health.delivery_enabled !== false ||
    health.storage_id !== env.WEBSITE_ORDER_MASTER_SANDBOX_STORAGE_ID ||
    health.merchant_id !== env.PAYPAL_SANDBOX_MERCHANT_ID) throw new Error('SANDBOX_MERCHANT_OR_STORAGE_MISMATCH')
  return createSandboxLifecycle({ storage, paypal, merchantId:env.PAYPAL_SANDBOX_MERCHANT_ID })
}

export function createSandboxLifecycle({ storage, paypal, merchantId }) {
  async function send(operation, orderId, data = {}) {
    const result = await storage.send({
      operation:`sandboxPayment${operation}`, internal_order_id:orderId, request_timestamp:Date.now(), nonce:randomUUID(), ...data,
    })
    if (!result?.ok) throw new Error('PAYMENT_STORAGE_NOT_CONFIRMED')
    if (result.attempt && result.attempt.merchantId !== merchantId) throw new Error('SANDBOX_MERCHANT_MISMATCH')
    return result
  }

  async function observe(attempt, provider, event) {
    if (!provider.capture) return { status:'PAYMENT_PENDING', phase:attempt.phase }
    return send('Observe',attempt.orderId,{
      attempt_id:attempt.attemptId,
      observation:{
        orderId:attempt.orderId, attemptId:attempt.attemptId, paypalOrderId:attempt.paypalOrderId, merchantId:attempt.merchantId,
        captureId:provider.capture.id, status:provider.capture.status, currency:provider.capture.currency,
        grossUsdCents:provider.capture.grossUsdCents,
      },
      ...(event ? {provider_event_id:event.id,provider_event_type:event.event_type} : {}),
    })
  }

  return Object.freeze({
    verifyCredentials: () => paypal.verifyCredentials(),
    async prepare(orderId) {
      return (await send('Prepare',orderId)).attempt
    },
    async read(attempt) {
      return send('Read',attempt.orderId,{attempt_id:attempt.attemptId})
    },
    async create(attempt, storedShipping) {
      const claim = await send('Claim',attempt.orderId,{attempt_id:attempt.attemptId,action:'create'})
      if (!claim.claimed) return claim.attempt
      const created = await paypal.createOrder({...claim.attempt,shipping:storedShipping})
      return (await send('Associate',attempt.orderId,{
        attempt_id:claim.attempt.attemptId,claim_token:claim.token,paypal_order_id:created.paypalOrderId,
      })).attempt
    },
    async capture(attempt) {
      const current = (await send('Read',attempt.orderId,{attempt_id:attempt.attemptId})).attempt
      if (!current.paypalOrderId) return {status:'PAYMENT_PENDING',phase:current.phase}
      const provider = await paypal.reconcileOrder(current)
      if (provider.capture || provider.orderStatus !== 'APPROVED') return observe(current,provider)
      const claim = await send('Claim',current.orderId,{attempt_id:current.attemptId,action:'capture'})
      if (!claim.claimed) return {status:claim.attempt.status,phase:claim.attempt.phase}
      const outcome = await paypal.captureApprovedOrder(claim.attempt)
      return observe(claim.attempt,outcome)
    },
    async reconcile(attempt) {
      const current = (await send('Read',attempt.orderId,{attempt_id:attempt.attemptId})).attempt
      if (!current.paypalOrderId) return {status:'PAYMENT_PENDING',phase:current.phase}
      return observe(current,await paypal.reconcileOrder(current))
    },
    async reconcileWebhook(attempt, headers, event) {
      if (!await paypal.verifyWebhook(headers,event)) return {verified:false}
      if (!['PAYMENT.CAPTURE.COMPLETED','PAYMENT.CAPTURE.PENDING','PAYMENT.CAPTURE.DENIED','PAYMENT.CAPTURE.REFUNDED'].includes(event.event_type)) {
        return {verified:true,requiresReview:true}
      }
      const providerId = event.resource?.supplementary_data?.related_ids?.order_id
      if (!attempt && typeof providerId === 'string') {
        attempt = (await send('Lookup',null,{paypal_order_id:providerId})).attempt
      }
      if (!attempt) return {verified:true,requiresReview:true}
      const current = (await send('Read',attempt.orderId,{attempt_id:attempt.attemptId})).attempt
      if (!current.paypalOrderId || event.resource?.supplementary_data?.related_ids?.order_id !== current.paypalOrderId) {
        return {verified:true,requiresReview:true}
      }
      const provider = await paypal.reconcileOrder(current)
      if (!provider.capture || (event.resource_type === 'capture' && event.resource?.id !== provider.capture.id)) {
        return {verified:true,requiresReview:true}
      }
      return {verified:true,...await observe(current,provider,event)}
    },
  })
}
