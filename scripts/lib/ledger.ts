import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { requireSafe, Hold, rowsKey, before, after, VERSION } from './model.ts'
import type { Plan, Row, Input } from './model.ts'

export function privateRead(path: string, limit = 1_048_576): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    requireSafe(
      st.isFile() && st.uid === process.getuid!() && !(st.mode & 0o077) && st.size <= limit,
      'PRIVATE_FILE_REQUIRED'
    )
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}
export function privateJson(file: string) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(privateRead(file)))
  } catch (e) {
    if (e instanceof Hold) throw e
    throw new Hold('INVALID_PRIVATE_JSON')
  }
}
export function createFile(path: string, data: string | Buffer) {
  const fd = openSync(
    path,
    constants.O_CREAT | constants.O_WRONLY | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600
  )
  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
export function privateDir(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const st = lstatSync(root)
  requireSafe(
    st.isDirectory() && !st.isSymbolicLink() && st.uid === process.getuid!() && !(st.mode & 0o077),
    'UNSAFE_STATE_DIRECTORY'
  )
  return root
}
type Redacted = null | { type: string; ttl: number; fingerprint: string }
export type Receipt = {
  id: string
  version: string
  environment: Input['environment']
  purpose: Plan['purpose']
  parent?: string
  createdAt: string
  updatedAt: string
  request: string
  scope: string
  zone: string
  from: string
  current: string
  status: 'Prepared' | 'Unchanged' | 'Saved' | 'Held' | 'Partial' | 'Pending' | 'Reconciled'
  operations: { index: number; op: string; before: Redacted; after: Redacted; action: string }[]
  confirmed: number[]
  attempts: number
  recoveries: number
  issue?: string
  pending?: { index: number; expected: string }
  approval?: string
  publication?: string
  undo?: number[]
}
export class Ledger {
  root: string
  #key: Buffer
  constructor(root = join(homedir(), '.local', 'state', 'xorek-cloud-dns')) {
    this.root = privateDir(root)
    const path = join(root, '.receipt-key')
    if (!existsSync(path)) {
      requireSafe(!readdirSync(root).some((f) => f.endsWith('.json')), 'RECEIPT_KEY_MISSING')
      try {
        createFile(path, randomBytes(32))
      } catch (e) {
        if (!existsSync(path)) throw e
      }
    }
    this.#key = privateRead(path, 32)
    requireSafe(this.#key.length === 32, 'INVALID_LOCAL_KEY')
  }
  tag(value: unknown): string {
    return createHmac('sha256', this.#key).update(JSON.stringify(value)).digest('hex')
  }
  state(rows: Row[]) {
    return this.tag(rowsKey(rows))
  }
  zone(input: Input) {
    return this.tag([input.environment, input.zone])
  }
  scope(input: Input) {
    return this.tag([input.environment, input.zone, input.account])
  }
  lock(input: Input, recoverInterrupted = false): () => void {
    const path = join(this.root, this.zone(input) + '.lock')
    const owner = {
      pid: process.pid,
      id: randomUUID(),
      zone: this.zone(input),
      at: new Date().toISOString(),
    }
    const token = JSON.stringify({ owner, mac: this.tag(owner) })
    try {
      createFile(path, token)
    } catch {
      requireSafe(recoverInterrupted, 'ZONE_LOCKED')
      // Only read-only reconciliation may reclaim the lock of a proven dead
      // process. Serialize recovery itself and never rely on elapsed time.
      const reclaim = path + '.recovery'
      try {
        createFile(reclaim, token)
      } catch {
        throw new Hold('ZONE_LOCKED')
      }
      try {
        const old = privateRead(path, 2048).toString()
        const lock = JSON.parse(old)
        const pid = lock?.owner?.pid
        requireSafe(
          Number.isSafeInteger(pid) &&
            pid > 0 &&
            lock.owner.zone === owner.zone &&
            lock.mac === this.tag(lock.owner),
          'UNVERIFIED_LOCK'
        )
        let gone = false
        try {
          process.kill(pid, 0)
        } catch (e) {
          gone = (e as NodeJS.ErrnoException).code === 'ESRCH'
        }
        requireSafe(gone && old === privateRead(path, 2048).toString(), 'ZONE_LOCKED')
        unlinkSync(path)
        try {
          createFile(path, token)
        } catch {
          throw new Hold('ZONE_LOCKED')
        }
      } finally {
        requireSafe(privateRead(reclaim, 2048).toString() === token, 'LOCK_CHANGED')
        unlinkSync(reclaim)
      }
    }
    return () => {
      requireSafe(privateRead(path).toString() === token, 'LOCK_CHANGED')
      unlinkSync(path)
    }
  }
  make(plan: Plan): Receipt {
    const stamp = new Date().toISOString()
    const mask = (r?: Row): Redacted => (r ? { type: r.type, ttl: r.ttl, fingerprint: this.tag(r) } : null)
    return {
      id: randomUUID(),
      version: VERSION,
      environment: plan.input.environment,
      purpose: plan.purpose,
      ...(plan.parent ? { parent: plan.parent } : {}),
      createdAt: stamp,
      updatedAt: stamp,
      zone: this.zone(plan.input),
      scope: this.scope(plan.input),
      request: this.tag(plan.input),
      from: this.state(plan.initial),
      current: this.state(plan.initial),
      status: 'Prepared',
      operations: plan.steps.map((s) => ({
        index: s.index,
        op: s.change.op,
        action: s.action,
        before: mask(before(s.change)),
        after: mask(after(s.change)),
      })),
      confirmed: [],
      attempts: 0,
      recoveries: 0,
    }
  }
  path(id: string) {
    requireSafe(
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id),
      'INVALID_RUN_ID'
    )
    return join(this.root, id + '.json')
  }
  save(receipt: Receipt) {
    receipt.updatedAt = new Date().toISOString()
    const dst = this.path(receipt.id),
      tmp = dst + '.' + randomUUID() + '.tmp'
    createFile(tmp, JSON.stringify({ receipt, mac: this.tag(receipt) }, null, 2) + '\n')
    renameSync(tmp, dst)
    const fd = openSync(this.root, constants.O_RDONLY)
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
  read(id: string): Receipt {
    const obj = privateJson(this.path(id))
    requireSafe(obj?.receipt?.id === id && obj.mac === this.tag(obj.receipt), 'RECEIPT_INVALID')
    return obj.receipt as Receipt
  }
  forZone(input: Input) {
    const tag = this.zone(input)
    return readdirSync(this.root)
      .filter((f) => f.endsWith('.json'))
      .map((f) => this.read(f.slice(0, -5)))
      .filter((r) => r.zone === tag)
  }
  assertClear(input: Input) {
    requireSafe(!this.forZone(input).some((r) => r.pending), 'PENDING_RUN_RECONCILE_FIRST')
  }
}
