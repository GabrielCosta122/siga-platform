import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createModuleLoader } from './test-module-loader.mjs'

const sync = createModuleLoader()('store/financial-sync.ts')
const empty = { loans: [], installments: [], commitments: [], transactions: [] }
const changed = title => ({ ...empty, transactions: [{ id: title, title }] })
class Storage { values = new Map(); getItem(k) { return this.values.get(k) ?? null } setItem(k, v) { this.values.set(k, String(v)) } removeItem(k) { this.values.delete(k) } }
const tick = () => new Promise(resolveTick => setImmediate(resolveTick))
const deferred = () => { let resolvePromise; let rejectPromise; const promise = new Promise((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject }); return { promise, resolve: resolvePromise, reject: rejectPromise } }
const user = '11111111-1111-4111-8111-111111111111'
const property = '22222222-2222-4222-8222-222222222222'
const coordinator = (overrides = {}) => {
  const statuses = [], storage = overrides.storage ?? new Storage()
  let snapshot = overrides.snapshot ?? empty, current = true, online = true
  const instance = new sync.FinanceSyncCoordinator({ storage, userId: user, propertyId: property,
    getSnapshot: () => snapshot, send: overrides.send ?? (async op => op.baseRevision + 1),
    isCurrent: () => current, isOnline: () => online,
    onStatus: (status, message) => statuses.push([status, message]), schedule: overrides.schedule,
  })
  return { instance, statuses, storage, setSnapshot: value => { snapshot = value }, setCurrent: value => { current = value }, setOnline: value => { online = value } }
}

// One in-flight operation; edits made during it become the next revision.
const first = deferred(), second = deferred(), sent = []; let active = 0, maxActive = 0
const serial = coordinator({ send: op => { sent.push(op); active++; maxActive = Math.max(maxActive, active); return (sent.length === 1 ? first.promise : second.promise).finally(() => active--) } })
serial.instance.start(0); serial.setSnapshot(changed('a')); serial.instance.enqueue(changed('a')); await tick()
serial.setSnapshot(changed('b')); serial.instance.enqueue(changed('b')); first.resolve(1); await tick(); await tick()
assert.equal(sent.length, 2); assert.equal(sent[1].baseRevision, 1); assert.equal(maxActive, 1)
second.resolve(2); await tick(); assert.equal(serial.instance.getPending(), null)

// Lost response retries the same operation id and is idempotent.
let serverRevision = 0, appliedOperation = null, loseOnce = true; const scheduled = []
const lost = coordinator({ schedule: callback => { scheduled.push(callback); return 1 }, send: async op => {
  if (appliedOperation === op.operationId) return serverRevision
  assert.equal(op.baseRevision, serverRevision); serverRevision++; appliedOperation = op.operationId
  if (loseOnce) { loseOnce = false; throw Object.assign(new Error('offline'), { code: 'network' }) }
  return serverRevision
} })
lost.instance.start(0); lost.instance.enqueue(changed('lost')); await tick(); assert.equal(serverRevision, 1)
scheduled.shift()(); await tick(); assert.equal(serverRevision, 1); assert.equal(lost.instance.getPending(), null)

// Offline/online, reload with pending, and session invalidation preserve local work.
const offline = coordinator(); offline.setOnline(false); offline.instance.start(0); offline.instance.enqueue(changed('offline')); await tick(); assert(offline.instance.getPending())
offline.setOnline(true); offline.instance.retryNow(); await tick(); assert.equal(offline.instance.getPending(), null)
const shared = new Storage(); const wait = deferred(); const beforeReload = coordinator({ storage: shared, send: () => wait.promise })
beforeReload.instance.start(0); beforeReload.instance.enqueue(changed('reload')); await tick(); beforeReload.instance.dispose()
const persistedId = sync.readFinanceOperation(shared, user, property).operationId
const afterReload = coordinator({ storage: shared, send: async op => { assert.equal(op.operationId, persistedId); return 1 } })
afterReload.instance.start(0); await tick(); assert.equal(afterReload.instance.getPending(), null)
const staleReply = deferred(); const switched = coordinator({ send: () => staleReply.promise })
switched.instance.start(0); switched.instance.enqueue(changed('session')); await tick(); switched.setCurrent(false); staleReply.resolve(1); await tick(); assert(switched.instance.getPending())

// Two sessions and two first initializations from revision zero: only one wins.
const atomicServer = { revision: 0, operation: null }
const atomicSend = async op => {
  if (atomicServer.operation === op.operationId) return atomicServer.revision
  if (op.baseRevision !== atomicServer.revision) throw Object.assign(new Error('conflict'), { code: 'conflict' })
  atomicServer.revision++; atomicServer.operation = op.operationId; return atomicServer.revision
}
const sessionA = coordinator({ send: atomicSend }), sessionB = coordinator({ send: atomicSend })
sessionA.instance.start(0); sessionB.instance.start(0)
sessionA.instance.enqueue(changed('A')); await tick(); sessionB.instance.enqueue(changed('B')); await tick()
assert.equal(atomicServer.revision, 1); assert.equal(sessionA.instance.getPending(), null); assert(sessionB.instance.getPending())
assert.equal(sessionB.statuses.at(-1)[0], 'conflict')

const migration = readFileSync(resolve('../../supabase/sql/005_financial_sync_concurrency.sql'), 'utf8')
assert(migration.includes('for update')); assert(migration.includes('p_expected_revision')); assert(migration.includes('p_operation_id'))
assert(migration.includes("message='finance_revision_conflict'")); assert(migration.includes('revoke execute on function public.replace_property_financial_snapshot'))
console.log('Sincronização financeira concorrente: 22 comportamentos passaram.')
