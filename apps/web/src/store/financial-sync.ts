import type { AppAction } from './app-actions'
import type { AppState } from './app-state'
import type { FinancialSnapshotInput } from '@/services/supabase/financial.service'

export type FinanceSyncStatus = 'syncing' | 'synced' | 'pending' | 'conflict' | 'error'

export interface FinanceSyncOperation {
  version: 2
  baseRevision: number
  operationId: string
  snapshot: FinancialSnapshotInput
  fingerprint: string
  desiredFingerprint: string
  attempt: number
}

export const financialSnapshotFromState = (state: AppState): FinancialSnapshotInput => ({
  loans: state.financialLoans,
  installments: state.loanInstallments,
  commitments: state.financialCommitments,
  transactions: state.financialTransactions,
})
export const financialSnapshotFingerprint = (snapshot: FinancialSnapshotInput) => JSON.stringify(snapshot)
export const financialFingerprint = (state: AppState) => financialSnapshotFingerprint(financialSnapshotFromState(state))
export const isFinancialAction = (action: AppAction) =>
  action.type === 'RESET_STATE' || action.type.includes('FINANCIAL_') || action.type.includes('LOAN_INSTALLMENT')

const key = (userId: string, propertyId: string) =>
  `siga:finance-sync:v2:user:${encodeURIComponent(userId)}:property:${encodeURIComponent(propertyId)}`
export const legacyFinancePendingKey = (userId: string, propertyId: string) =>
  `siga:finance-sync:v1:user:${encodeURIComponent(userId)}:property:${encodeURIComponent(propertyId)}`

export function readFinanceOperation(storage: Storage, userId: string, propertyId: string): FinanceSyncOperation | null {
  const raw = storage.getItem(key(userId, propertyId))
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as FinanceSyncOperation
    if (value.version !== 2 || !Number.isSafeInteger(value.baseRevision) || value.baseRevision < 0
      || typeof value.operationId !== 'string' || typeof value.fingerprint !== 'string'
      || typeof value.desiredFingerprint !== 'string' || typeof value.snapshot !== 'object') return null
    return value
  } catch { return null }
}
export const writeFinanceOperation = (storage: Storage, userId: string, propertyId: string, value: FinanceSyncOperation) =>
  storage.setItem(key(userId, propertyId), JSON.stringify(value))
export const clearFinanceOperation = (storage: Storage, userId: string, propertyId: string) =>
  storage.removeItem(key(userId, propertyId))
export const hasLegacyFinancePending = (storage: Storage, userId: string, propertyId: string) =>
  storage.getItem(legacyFinancePendingKey(userId, propertyId)) === '1'
export const clearLegacyFinancePending = (storage: Storage, userId: string, propertyId: string) =>
  storage.removeItem(legacyFinancePendingKey(userId, propertyId))

type Send = (operation: FinanceSyncOperation) => Promise<number>
type Timer = ReturnType<typeof globalThis.setTimeout>
export interface FinanceSyncCoordinatorOptions {
  storage: Storage
  userId: string
  propertyId: string
  getSnapshot: () => FinancialSnapshotInput
  send: Send
  isCurrent: () => boolean
  isOnline?: () => boolean
  onStatus: (status: FinanceSyncStatus, message?: string) => void
  schedule?: (callback: () => void, delay: number) => Timer
  cancel?: (timer: Timer) => void
}

export class FinanceSyncCoordinator {
  private revision = 0
  private running = false
  private disposed = false
  private conflict = false
  private timer: Timer | null = null
  private readonly options: FinanceSyncCoordinatorOptions

  constructor(options: FinanceSyncCoordinatorOptions) { this.options = options }

  start(revision: number) {
    this.revision = revision
    if (readFinanceOperation(this.options.storage, this.options.userId, this.options.propertyId)) {
      this.options.onStatus('pending')
      this.kick()
    } else this.options.onStatus('synced')
  }

  enqueue(snapshot = this.options.getSnapshot()) {
    if (this.disposed || !this.options.isCurrent()) return
    const fingerprint = financialSnapshotFingerprint(snapshot)
    const current = readFinanceOperation(this.options.storage, this.options.userId, this.options.propertyId)
    if (current) writeFinanceOperation(this.options.storage, this.options.userId, this.options.propertyId, {
      ...current, desiredFingerprint: fingerprint,
    })
    else writeFinanceOperation(this.options.storage, this.options.userId, this.options.propertyId, {
      version: 2, baseRevision: this.revision, operationId: crypto.randomUUID(), snapshot,
      fingerprint, desiredFingerprint: fingerprint, attempt: 0,
    })
    this.options.onStatus(this.conflict ? 'conflict' : 'pending')
    if (!this.conflict) this.kick()
  }

  holdConflict(snapshot = this.options.getSnapshot()) {
    const fingerprint = financialSnapshotFingerprint(snapshot)
    writeFinanceOperation(this.options.storage, this.options.userId, this.options.propertyId, {
      version: 2, baseRevision: this.revision, operationId: crypto.randomUUID(), snapshot,
      fingerprint, desiredFingerprint: fingerprint, attempt: 0,
    })
    this.conflict = true
    this.options.onStatus('conflict', 'Há alterações locais e remotas que precisam da sua escolha.')
  }

  getPending() { return readFinanceOperation(this.options.storage, this.options.userId, this.options.propertyId) }
  discardPending(nextRevision: number) {
    clearFinanceOperation(this.options.storage, this.options.userId, this.options.propertyId)
    this.revision = nextRevision
    this.conflict = false
    this.options.onStatus('synced')
  }
  retryNow() { if (!this.conflict) { this.clearTimer(); this.kick() } }
  dispose() { this.disposed = true; this.clearTimer() }

  private kick() { void this.flush() }
  private async flush() {
    if (this.running || this.disposed || this.conflict || !this.options.isCurrent()) return
    const operation = this.getPending()
    if (!operation) { this.options.onStatus('synced'); return }
    if (this.options.isOnline?.() === false) { this.options.onStatus('pending', 'Sem conexão. A sincronização será retomada automaticamente.'); return }
    this.running = true
    let continueQueue = false
    this.options.onStatus('syncing')
    try {
      const revision = await this.options.send(operation)
      if (this.disposed || !this.options.isCurrent()) return
      this.revision = revision
      const current = this.getPending()
      if (!current) return
      if (current.operationId !== operation.operationId) return
      if (current.desiredFingerprint !== operation.fingerprint) {
        const snapshot = this.options.getSnapshot()
        const fingerprint = financialSnapshotFingerprint(snapshot)
        writeFinanceOperation(this.options.storage, this.options.userId, this.options.propertyId, {
          version: 2, baseRevision: revision, operationId: crypto.randomUUID(), snapshot,
          fingerprint, desiredFingerprint: fingerprint, attempt: 0,
        })
        this.options.onStatus('pending')
        continueQueue = true
      } else {
        clearFinanceOperation(this.options.storage, this.options.userId, this.options.propertyId)
        this.options.onStatus('synced')
      }
    } catch (cause) {
      if (this.disposed || !this.options.isCurrent()) return
      const code = typeof cause === 'object' && cause !== null && 'code' in cause ? String(cause.code) : 'unknown'
      const message = cause instanceof Error ? cause.message : 'Não foi possível sincronizar o Financeiro.'
      if (code === 'conflict') { this.conflict = true; this.options.onStatus('conflict', message) }
      else if (code === 'network') {
        const current = this.getPending()
        if (current) {
          const attempt = Math.min(current.attempt + 1, 6)
          writeFinanceOperation(this.options.storage, this.options.userId, this.options.propertyId, { ...current, attempt })
          this.options.onStatus('pending', message)
          this.timer = (this.options.schedule ?? globalThis.setTimeout)(() => this.retryNow(), Math.min(1000 * 2 ** (attempt - 1), 30000))
        }
      } else this.options.onStatus('error', message)
    } finally {
      this.running = false
      if (continueQueue && !this.disposed && !this.conflict && !this.timer) queueMicrotask(() => this.kick())
    }
  }
  private clearTimer() {
    if (this.timer) (this.options.cancel ?? globalThis.clearTimeout)(this.timer)
    this.timer = null
  }
}
