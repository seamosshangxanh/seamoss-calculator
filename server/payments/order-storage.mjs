const SANDBOX_SHEET = '1hmkrzBGFGposYy6dTPYxGJHR9_ozlRFEGih01SAu_vQ'

function requireStorage(condition) {
  if (!condition) throw new Error('ORDER_STORAGE_IDENTITY_MISMATCH')
}

function validateUrl(value) {
  requireStorage(typeof value === 'string' && /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(value))
  return value
}

export async function connectOrderStorage(env, fetchImpl = globalThis.fetch) {
  const target = env.VERCEL_ENV
  const environment = env.WEBSITE_ORDER_MASTER_ENVIRONMENT
  requireStorage((target === 'production' && environment === 'production') ||
    (['preview', 'development', undefined].includes(target) && environment === 'sandbox'))
  const sandbox = environment === 'sandbox'
  const url = validateUrl(sandbox ? env.WEBSITE_ORDER_MASTER_SANDBOX_API_URL : env.WEBSITE_ORDER_MASTER_API_URL)
  const secret = sandbox ? env.WEBSITE_ORDER_MASTER_SANDBOX_SECRET : env.WEBSITE_ORDER_MASTER_SECRET
  requireStorage(typeof secret === 'string' && secret.length >= (sandbox ? 32 : 1))
  if (sandbox) {
    const storageId = env.WEBSITE_ORDER_MASTER_SANDBOX_STORAGE_ID
    requireStorage(typeof storageId === 'string' && /^[A-Za-z0-9-]{20,80}$/.test(storageId) &&
      url !== env.WEBSITE_ORDER_MASTER_API_URL && secret !== env.WEBSITE_ORDER_MASTER_SECRET)
    // Preflight without credentials or a mutation. An old production script must not receive even a nonce.
    const response = await fetchImpl(url, { cache: 'no-store', signal: AbortSignal.timeout(8000) })
    const identity = await response.json()
    requireStorage(response.ok && identity?.ok === true && identity.environment === 'sandbox' &&
      identity.storage_id === storageId && identity.spreadsheet_id === SANDBOX_SHEET &&
      identity.delivery_enabled === false && identity.protocol === 'm2-sandbox-1')
  }
  return Object.freeze({
    async send(payload) {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          ...payload, secret, environment,
          ...(sandbox ? { storage_id: env.WEBSITE_ORDER_MASTER_SANDBOX_STORAGE_ID } : {}),
        }),
      })
      requireStorage(response.ok)
      return response.json()
    },
  })
}
