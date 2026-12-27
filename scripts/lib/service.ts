import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { z } from 'zod'
import { hostname, requireSafe } from './model.ts'
const path = z.string().regex(/^\/(?!\/)[a-z0-9/_-]*(?:\.[a-z]+)?$/i)
const host = z
  .string()
  .refine(hostname)
  .transform((s) => s.toLowerCase())
export const serviceSchema = z.strictObject({
  host,
  signInPath: path,
  title: z.string().min(3).max(128),
  denialPath: path,
  denialStatus: z.union([z.literal(401), z.literal(403)]),
  existing: z
    .array(
      z
        .strictObject({
          host,
          path,
          expectedTitle: z.string().min(1).optional(),
          expectedBody: z.string().min(1).max(128).optional(),
          expectedBytes: z.number().int().positive().optional(),
        })
        .refine((v) => !!(v.expectedTitle || v.expectedBody || v.expectedBytes))
    )
    .max(10)
    .default([]),
  readOnly: z.strictObject({ path, marker: z.string().min(3).max(120) }).optional(),
})
export type Service = z.infer<typeof serviceSchema>
export type WebResult = { code: number; body: string; location?: string; type: string }
type Read = (url: string) => Promise<WebResult>
export const get: Read = async (target) =>
  new Promise((resolve, reject) => {
    const url = new URL(target)
    const client = url.protocol === 'http:' ? http : https
    const req = client.get(
      url,
      {
        agent: false,
        headers: { 'User-Agent': 'Xorek DNS CLI/1.0', 'Accept-Encoding': 'identity' },
        signal: AbortSignal.timeout(7500),
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 1_048_576) {
            res.destroy(new Error('RESPONSE_LIMIT'))
            return
          }
          chunks.push(chunk)
        })
        res.on('error', reject)
        res.on('end', () =>
          resolve({
            code: res.statusCode || 0,
            location: res.headers.location,
            body: Buffer.concat(chunks).toString('utf8'),
            type: res.headers['content-type'] ?? '',
          })
        )
      }
    )
    req.on('error', reject)
  })
async function certificate(host: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const socket = tls.connect({ host, port: 443, servername: host, rejectUnauthorized: true }, () => {
      const ok = socket.authorized && !tls.checkServerIdentity(host, socket.getPeerCertificate())
      socket.end()
      resolve(ok)
    })
    socket.setTimeout(6500, () => socket.destroy(new Error('TIMEOUT')))
    socket.on('error', reject)
  })
}
function exactLocation(res: WebResult, origin: string, dest: string) {
  return (
    !!res.location &&
    [301, 302, 303, 307, 308].includes(res.code) &&
    new URL(res.location, origin).href === dest
  )
}
function titleOf(text: string) {
  return /<title(?:\s[^>]*)?>([^<]*)<\/title>/i.exec(text)?.[1]?.trim()
}
export type WebCheck = { check: string; ok: boolean; code?: number; ms: number; error?: string }
export async function services(zone: string, input: Service, read: Read = get, cert = certificate) {
  const s = serviceSchema.parse(input)
  requireSafe(
    hostname(zone) &&
      [s.host, ...s.existing.map((x) => x.host)].every((h) => h === zone || h.endsWith('.' + zone)),
    'SERVICE_OUTSIDE_ZONE'
  )
  const root = 'https://' + s.host,
    signIn = root + s.signInPath
  async function one(check: string, fn: () => Promise<{ ok: boolean; code?: number }>): Promise<WebCheck> {
    const began = Date.now()
    try {
      return { check, ...(await fn()), ms: Date.now() - began }
    } catch {
      return { check, ok: false, ms: Date.now() - began, error: 'CHECK_FAILED' }
    }
  }
  function request(check: string, url: string, test: (r: WebResult) => boolean) {
    return one(check, async () => {
      const r = await read(url)
      return { code: r.code, ok: test(r) }
    })
  }
  const work = [
    one('tls-hostname', async () => ({ ok: await cert(s.host) })),
    request('http-upgrade', 'http://' + s.host + '/', (r) =>
      exactLocation(r, 'http://' + s.host + '/', root + '/')
    ),
    request('https-sign-in-route', root + '/', (r) => exactLocation(r, root + '/', signIn)),
    request(
      'expected-sign-in',
      signIn,
      (r) =>
        r.code === 200 &&
        /text\/html/i.test(r.type) &&
        titleOf(r.body) === s.title &&
        /<form\b/i.test(r.body) &&
        /<(?:input|button)\b[^>]*type\s*=\s*["']?(?:password|submit)\b/i.test(r.body)
    ),
    request('anonymous-denial', root + s.denialPath, (r) => r.code === s.denialStatus && !r.location),
    ...s.existing.map((e, index) =>
      request(
        'existing-' + (index + 1),
        'https://' + e.host + e.path,
        (r) =>
          r.code === 200 &&
          !r.location &&
          (!e.expectedTitle || titleOf(r.body) === e.expectedTitle) &&
          (!e.expectedBody || r.body === e.expectedBody) &&
          (!e.expectedBytes || Buffer.byteLength(r.body) === e.expectedBytes)
      )
    ),
  ]
  if (s.readOnly) {
    const info = s.readOnly
    work.push(
      request(
        'approved-read',
        root + info.path,
        (r) => r.code === 200 && !r.location && r.body.includes(info.marker)
      )
    )
  }
  return Promise.all(work)
}
