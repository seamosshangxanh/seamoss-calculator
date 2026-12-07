/* global process */
import { connectSandboxLifecycle } from '../server/payments/sandbox-lifecycle.mjs'

export default async function handler(req,res) {
  const env = process.env
  res.setHeader('Cache-Control','no-store')
  if (env.VERCEL_ENV !== 'preview' || env.M2_SANDBOX_CHECKOUT !== '1' || !env.PAYPAL_SANDBOX_WEBHOOK_ID) {
    return res.status(404).json({ok:false})
  }
  if (req.method !== 'POST') return res.status(405).json({ok:false})
  const requiredHeaders = ['auth-algo','cert-url','transmission-id','transmission-sig','transmission-time']
  if (!requiredHeaders.every(name => {
    const value = req.headers?.[`paypal-${name}`]
    return typeof value === 'string' && value.length > 0 && value.length <= 4096
  })) return res.status(403).json({ok:false})
  try {
    const headers = new Headers()
    for (const [key,value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(key,value)
    const result = await (await connectSandboxLifecycle(env)).reconcileWebhook(null,headers,req.body)
    if (!result.verified) return res.status(403).json({ok:false})
    if (result.requiresReview) return res.status(409).json({ok:false})
    if (result.paid_notifications_pending) return res.status(503).json({ok:false})
    return res.status(200).json({ok:true})
  } catch {
    return res.status(503).json({ok:false})
  }
}
