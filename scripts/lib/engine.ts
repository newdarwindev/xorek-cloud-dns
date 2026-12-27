import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import {
  requireSafe,
  Hold,
  reason,
  planFor,
  nextRows,
  reverse,
  rowsKey,
  routeToWithdraw,
  authorityCheck,
  parseInput,
} from './model.ts'
import type { Input, Row, Change, Plan } from './model.ts'
import { Ledger } from './ledger.ts'
import type { Receipt } from './ledger.ts'
import { verifyDns, questions, withdrawnQuestions } from './dns.ts'

export interface Panel {
  environment: Input['environment']
  returnsToList?: boolean
  read(input: Input, refresh: boolean): Promise<Row[]>
  commit(input: Input, c: Change, current: Row[], onAttempt: () => void): Promise<void>
}
export type Probe = (input: Input, changes: Change[], rows?: Row[]) => Promise<string>
export type CheckWithdrawal = (input: Input, route: string) => Promise<boolean>
export const checkDNS: Probe = async (input, changes, rows) => {
  requireSafe(input.environment === 'live', 'NO_SIMULATION_DNS')
  return (await verifyDns(input.zone, questions(changes, rows), { budgetMs: 6500 })).status
}
export const checkWithdrawal: CheckWithdrawal = async (input, route) => {
  requireSafe(input.environment === 'live', 'NO_SIMULATION_DNS')
  return (await verifyDns(input.zone, withdrawnQuestions(route), { budgetMs: 6500 })).status === 'Verified'
}
export type Challenge = Readonly<{
  seal: string
  expires: number
  nonce: string
  text: string
  decision: string
}>
export type Approval = Readonly<{ challenge: Challenge }>
type Options = { probe?: Probe; withdrawn?: CheckWithdrawal; now?: () => number; delays?: number[] }

export class Engine {
  panel: Panel
  ledger: Ledger
  now: () => number
  probe: Probe
  withdrawn: CheckWithdrawal
  delays: number[]
  #issued = new WeakSet<Challenge>()
  #approved = new WeakSet<Approval>()
  constructor(panel: Panel, ledger: Ledger, opts: Options = {}) {
    this.panel = panel
    this.ledger = ledger
    this.now = opts.now ?? Date.now
    this.probe = opts.probe || checkDNS
    this.withdrawn = opts.withdrawn || checkWithdrawal
    this.delays = opts.delays ?? [0, 250, 750, 1500]
  }
  async snapshot(input: Input, refresh = true) {
    requireSafe(this.panel.environment === input.environment, 'ENVIRONMENT_MISMATCH')
    return this.panel.read(input, refresh)
  }
  async plan(raw: Input, refresh = true) {
    const input = parseInput(raw)
    return planFor(input, await this.snapshot(input, refresh), 'apply', undefined, this.now())
  }
  #seal(p: Plan, decision: string, expires: number, nonce: string) {
    return this.ledger.tag({
      input: p.input,
      purpose: p.purpose,
      parent: p.parent ?? null,
      rows: rowsKey(p.initial),
      steps: p.steps,
      decision,
      expires,
      nonce,
    })
  }
  #consistent(plan: Plan) {
    const rebuilt = planFor(plan.input, plan.initial, plan.purpose, plan.parent, this.now())
    requireSafe(this.ledger.tag(rebuilt) === this.ledger.tag(plan), 'PLAN_CHANGED')
    requireSafe(plan.purpose === 'rollback' ? !!plan.parent : !plan.parent, 'UNSCOPED_ROLLBACK')
    requireSafe(!plan.steps.some((s) => s.action === 'conflict'), 'CONFLICT')
  }
  challenge(plan: Plan, decision: string): Challenge {
    this.#consistent(plan)
    requireSafe(
      plan.steps.some((s) => s.action === 'write'),
      'NOTHING_TO_APPROVE'
    )
    requireSafe(
      /^[A-Za-z0-9][A-Za-z0-9._/@+-]{2,127}$/.test(decision) &&
        !/^(unknown|pending|fictional|none|alias|tbd|test)$/i.test(decision),
      'DECISION_REQUIRED'
    )
    const nonce = randomUUID(),
      expires = this.now() + 300000
    const seal = this.#seal(plan, decision, expires, nonce)
    const text = [plan.purpose.toUpperCase(), plan.input.zone, decision, seal.slice(0, 16)].join(' ')
    const c = Object.freeze({ seal, expires, nonce, text, decision })
    this.#issued.add(c)
    return c
  }
  approve(c: Challenge, typed: string): Approval {
    requireSafe(
      this.#issued.delete(c) && typed === c.text && this.now() < c.expires,
      'APPROVAL_DECLINED_OR_EXPIRED'
    )
    const a = Object.freeze({ challenge: c })
    this.#approved.add(a)
    return a
  }
  #validate(plan: Plan, approval: Approval) {
    const { seal, decision, expires, nonce } = approval.challenge
    requireSafe(
      this.now() < expires &&
        this.now() >= expires - 300000 &&
        seal === this.#seal(plan, decision, expires, nonce),
      'STALE_APPROVAL'
    )
    requireSafe(plan.input.environment === this.panel.environment, 'ENVIRONMENT_MISMATCH')
  }
  #original(id: string, input: Input) {
    const r = this.ledger.read(id)
    requireSafe(
      r.scope === this.ledger.scope(input) && r.request === this.ledger.tag(input),
      'RUN_REQUEST_MISMATCH'
    )
    return r
  }
  #remaining(r: Receipt, input: Input) {
    const children = this.ledger.forZone(input).filter((x) => x.parent === r.id && x.purpose === 'rollback')
    const reversed = new Set(children.flatMap((x) => x.confirmed.map((i) => x.undo![i])))
    return [...r.confirmed].reverse().filter((i) => !reversed.has(i))
  }
  async rollbackPlan(raw: Input, id: string) {
    const input = parseInput(raw)
    const r = this.#original(id, input)
    requireSafe(r.purpose === 'apply' && !r.pending && r.confirmed.length, 'ROLLBACK_UNCONFIRMED')
    this.ledger.assertClear(input)
    const indices = this.#remaining(r, input)
    requireSafe(indices.length, 'ALREADY_REVERSED')
    const current = await this.snapshot(input)
    let restored = current.slice()
    // Reconstruct the last committed post-state even after partial undo. Ignore no-op steps.
    for (const i of r.confirmed.filter((i) => !indices.includes(i)))
      restored = nextRows(restored, input.changes[i])
    requireSafe(this.ledger.state(restored) === r.current, 'ROLLBACK_DRIFT')
    const back = { ...input, changes: indices.map((i) => reverse(input.changes[i])) }
    const plan = planFor(back, current, 'rollback', r.id, this.now())
    this.#rollbacks.set(plan, { source: input, indices })
    return plan
  }
  #rollbacks = new WeakMap<Plan, { source: Input; indices: number[] }>()
  #checkRollback(plan: Plan, receipt: Receipt, approval: Approval) {
    const context = this.#rollbacks.get(plan)
    requireSafe(context && plan.parent, 'UNSCOPED_ROLLBACK')
    const r = this.#original(plan.parent, context.source)
    requireSafe(
      !r.pending && r.purpose === 'apply' && r.approval !== this.ledger.tag(approval.challenge.decision),
      'SEPARATE_ROLLBACK_DECISION_REQUIRED'
    )
    const indices = this.#remaining(r, context.source)
    const inverse = parseInput({
      ...context.source,
      changes: indices.map((i) => reverse(context.source.changes[i])),
    })
    requireSafe(
      this.ledger.tag(indices) === this.ledger.tag(context.indices) &&
        this.ledger.tag(inverse) === this.ledger.tag(plan.input),
      'ROLLBACK_SCOPE_CHANGED'
    )
    receipt.undo = indices
  }
  async #probe(input: Input, changes: Change[], rows?: Row[]) {
    try {
      return await this.probe(input, changes, rows)
    } catch {
      return 'Pending'
    }
  }
  async execute(plan: Plan, approval?: Approval): Promise<Receipt> {
    const receipt = this.ledger.make(plan)
    let unlock: (() => void) | undefined
    try {
      this.#consistent(plan)
      if (!plan.steps.some((s) => s.action === 'write')) {
        requireSafe(this.ledger.state(await this.snapshot(plan.input)) === receipt.from, 'PLAN_CHANGED')
        receipt.status = 'Unchanged'
        return receipt
      }
      requireSafe(approval && this.#approved.delete(approval), 'APPROVAL_REQUIRED')
      this.#validate(plan, approval)
      unlock = this.ledger.lock(plan.input)
      this.ledger.assertClear(plan.input)
      if (plan.purpose === 'rollback') this.#checkRollback(plan, receipt, approval)
      receipt.approval = this.ledger.tag(approval.challenge.decision)
      this.ledger.save(receipt)
      let current = plan.initial
      for (const { index, change, action } of plan.steps) {
        if (action !== 'write') continue
        this.#validate(plan, approval)
        authorityCheck(change, this.now())
        const route = routeToWithdraw(change)
        if (route) requireSafe(await this.withdrawn(plan.input, route), 'ROUTE_WITHDRAWAL_PENDING')
        const actual = await this.snapshot(plan.input)
        requireSafe(rowsKey(actual) === rowsKey(current), 'CONCURRENT_CHANGE')
        const expected = nextRows(current, change)
        const target = this.ledger.state(expected)
        let attempted = false,
          uncertain = false
        try {
          await this.panel.commit(plan.input, change, actual, () => {
            requireSafe(!attempted, 'DUPLICATE_ATTEMPT')
            this.#validate(plan, approval)
            requireSafe(this.ledger.state(actual) === receipt.current, 'CONCURRENT_CHANGE')
            receipt.pending = { index, expected: target }
            receipt.attempts++
            receipt.status = 'Pending'
            this.ledger.save(receipt)
            attempted = true
          })
          requireSafe(attempted, 'NO_SUBMIT_WITNESS')
        } catch (e) {
          if (!attempted) throw e
          uncertain = true
        }
        let confirmed = false
        for (const [pass, delay] of this.delays.entries()) {
          if (delay) await pause(delay)
          let seen: Row[]
          // The newly returned list is already a full observation. Always
          // refresh after an uncertain save, before the next write and at the end.
          try {
            seen = await this.snapshot(plan.input, uncertain || pass > 0 || !this.panel.returnsToList)
          } catch (e) {
            if (e instanceof Hold && !['READ_TIMEOUT', 'PANEL_LOADING'].includes(e.message)) break
            continue
          }
          const stamp = this.ledger.state(seen)
          if (stamp === target) {
            confirmed = true
            break
          }
          if (stamp !== receipt.current) break
          uncertain = true
        }
        if (uncertain || !confirmed) {
          receipt.publication = await this.#probe(plan.input, [change], expected)
          receipt.recoveries++
        }
        requireSafe(confirmed, 'SAVE_UNCERTAIN')
        delete receipt.pending
        receipt.confirmed.push(index)
        receipt.current = target
        current = expected
        receipt.status = 'Saved'
        this.ledger.save(receipt)
      }
      requireSafe(this.ledger.state(await this.snapshot(plan.input)) === receipt.current, 'FINAL_DRIFT')
      return receipt
    } catch (e) {
      receipt.issue = reason(e)
      receipt.status = receipt.pending ? 'Pending' : receipt.confirmed.length ? 'Partial' : 'Held'
      return receipt
    } finally {
      try {
        this.ledger.save(receipt)
      } finally {
        unlock?.()
      }
    }
  }
  // Reconciliation never calls commit. An unchanged panel after a timeout is not permission to retry.
  async reconcile(raw: Input, id: string) {
    let input = parseInput(raw)
    const prior = this.ledger.read(id)
    if (prior.purpose === 'rollback') {
      requireSafe(prior.parent && prior.undo, 'MISSING_ROLLBACK_SOURCE')
      this.#original(prior.parent, input)
      input = parseInput({ ...input, changes: prior.undo.map((i) => reverse(input.changes[i])) })
    }
    this.#original(id, input)
    const unlock = this.ledger.lock(input, true)
    try {
      const r = this.#original(id, input)
      const actual = await this.snapshot(input)
      const state = this.ledger.state(actual)
      if (r.pending) {
        const { index, expected } = r.pending
        r.publication = await this.#probe(
          input,
          [input.changes[index]],
          state === expected ? actual : undefined
        )
        if (state === expected) {
          r.current = expected
          r.confirmed.push(index)
          delete r.pending
          r.status = r.operations.some((o) => o.action === 'write' && !r.confirmed.includes(o.index))
            ? 'Partial'
            : 'Reconciled'
          delete r.issue
        } else {
          r.status = 'Pending'
          r.issue = state === r.current ? 'NO_CONFIRMED_SAVE' : 'AMBIGUOUS_DRIFT'
        }
        r.recoveries++
        this.ledger.save(r)
      } else {
        requireSafe(state === r.current, 'DRIFT')
        if (r.confirmed.length) {
          r.publication = await this.#probe(
            input,
            r.confirmed.map((i) => input.changes[i]),
            actual
          )
          this.ledger.save(r)
        }
      }
      return r
    } finally {
      unlock()
    }
  }
}
