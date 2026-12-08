import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import type { Property } from '@/domain/types'
import { useAuth } from '@/auth/useAuth'
import { updateProperty } from '@/services/supabase/properties.service'
import { loadFinancialSnapshot, saveFinancialSnapshot } from '@/services/supabase/financial.service'
import type { UpdatePropertyInput } from '@/lib/supabase/property.mapper'
import { appReducer } from './app-reducer'
import { clearAppState, loadAppState, saveAppState } from './persistence'
import { createInitialAppState } from './initial-data'
import { AppStoreContext } from './useAppStore'
import { browserStorage, fileDatabase, loadScopedState, saveScopedState, scopeKey } from './scoped-persistence'
import { Button } from '@/components/ui/button'
import { SupabaseServiceError } from '@/services/supabase/service-error'
import {
  clearLegacyFinancePending, FinanceSyncCoordinator, financialFingerprint, financialSnapshotFingerprint,
  financialSnapshotFromState, hasLegacyFinancePending, isFinancialAction, readFinanceOperation,
  type FinanceSyncStatus,
} from './financial-sync'

export function StateProvider({ children, userId, property, onPropertySaved }: {
  children: ReactNode; userId?: string; property?: Property; onPropertySaved?: (property: Property) => void
}) {
  const auth = useAuth()
  const [loaded] = useState(() => {
    if (!userId || !property) return { state: loadAppState(), warning: null, writable: true }
    try { return loadScopedState(browserStorage(), userId, property) }
    catch (cause) { return { state: { ...createInitialAppState(), property }, warning: cause instanceof Error ? cause.message : 'Não foi possível abrir o armazenamento local.', writable: false } }
  })
  const [state, reducerDispatch] = useReducer(appReducer, loaded.state)
  const [storageError, setStorageError] = useState(loaded.warning)
  const [writable, setWritable] = useState(loaded.writable)
  const [financeReady, setFinanceReady] = useState(!userId || !property)
  const [financeStatus, setFinanceStatus] = useState<FinanceSyncStatus>(userId ? 'syncing' : 'synced')
  const [financeMessage, setFinanceMessage] = useState('')
  const [financeInitRetry, setFinanceInitRetry] = useState(0)
  const financeInitAttempts = useRef(0)
  const latestState = useRef(state)
  useEffect(() => { latestState.current = state }, [state])
  const financeHash = useMemo(() => financialFingerprint(state), [state])
  const observedFinanceHash = useRef(financeHash)
  const financeCoordinator = useRef<FinanceSyncCoordinator | null>(null)
  const financeEditedBeforeReady = useRef(false)
  const alive = useRef(false)
  const revision = auth.getSessionRevision()
  const savingProperty = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false; financeCoordinator.current?.dispose() } }, [])
  const assertCurrent = useCallback(() => {
    if (!alive.current || userId && auth.getSessionRevision() !== revision) throw new Error('A sessão ou o imóvel ativo mudou. A operação foi interrompida.')
  }, [userId, auth, revision])
  useEffect(() => {
    if (!writable) return
    try {
      assertCurrent()
      if (userId && property) saveScopedState(browserStorage(), userId, property.id, state)
      else if (!saveAppState(state)) throw new Error('Não foi possível salvar os dados neste navegador.')
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Não foi possível salvar os dados locais.'
      queueMicrotask(() => { if (alive.current) setStorageError(message) })
    }
  }, [state, userId, property, writable, assertCurrent])
  const dispatch = useCallback((action: Parameters<typeof appReducer>[1]) => {
    assertCurrent()
    if (userId && (action.type === 'UPDATE_PROPERTY' || action.type === 'RESET_STATE')) throw new Error('Use a operação de imóvel autenticada.')
    if (userId && property && isFinancialAction(action) && financeStatus === 'conflict') {
      setFinanceMessage('Conflito preservado. Exporte ou recupere os dados do servidor antes de continuar.')
    }
    if (userId && property && isFinancialAction(action) && !financeReady) financeEditedBeforeReady.current = true
    reducerDispatch(action)
  }, [assertCurrent, userId, property, financeStatus, financeReady])
  useEffect(() => {
    if (!userId || !property) return
    const currentUserId = userId
    const currentProperty = property
    let cancelled = false
    let retryTimer: ReturnType<typeof globalThis.setTimeout> | null = null
    async function initializeFinance() {
      try {
        const storage = browserStorage()
        const remote = await loadFinancialSnapshot(currentProperty.id, currentUserId)
        assertCurrent()
        if (cancelled) return
        const coordinator = new FinanceSyncCoordinator({
          storage, userId: currentUserId, propertyId: currentProperty.id,
          getSnapshot: () => financialSnapshotFromState(latestState.current),
          send: operation => saveFinancialSnapshot(currentProperty.id, operation.snapshot, operation.baseRevision, operation.operationId, currentUserId),
          isCurrent: () => alive.current && auth.getSessionRevision() === revision,
          isOnline: () => typeof navigator === 'undefined' || navigator.onLine,
          onStatus: (status, message = '') => { if (!cancelled && alive.current) { setFinanceStatus(status); setFinanceMessage(message) } },
        })
        financeCoordinator.current?.dispose()
        financeCoordinator.current = coordinator
        const pending = readFinanceOperation(storage, currentUserId, currentProperty.id)
        const legacyPending = hasLegacyFinancePending(storage, currentUserId, currentProperty.id)
        if (pending) {
          observedFinanceHash.current = financialFingerprint(latestState.current)
          coordinator.start(remote.revision)
          coordinator.enqueue(financialSnapshotFromState(latestState.current))
        } else if (legacyPending && remote.initialized) {
          observedFinanceHash.current = financialFingerprint(latestState.current)
          coordinator.start(remote.revision)
          coordinator.holdConflict(financialSnapshotFromState(latestState.current))
        } else if (remote.initialized && financeEditedBeforeReady.current) {
          observedFinanceHash.current = financialFingerprint(latestState.current)
          coordinator.start(remote.revision)
          coordinator.holdConflict(financialSnapshotFromState(latestState.current))
        } else if (remote.initialized) {
          const snapshot = { loans: remote.loans, installments: remote.installments, commitments: remote.commitments, transactions: remote.transactions }
          observedFinanceHash.current = financialSnapshotFingerprint(snapshot)
          reducerDispatch({ type: 'REPLACE_FINANCIAL_DATA', payload: {
            financialLoans: remote.loans, loanInstallments: remote.installments,
            financialCommitments: remote.commitments, financialTransactions: remote.transactions,
          } })
          clearLegacyFinancePending(storage, currentUserId, currentProperty.id)
          coordinator.start(remote.revision)
        } else {
          clearLegacyFinancePending(storage, currentUserId, currentProperty.id)
          observedFinanceHash.current = financialFingerprint(latestState.current)
          coordinator.start(0)
          coordinator.enqueue(financialSnapshotFromState(latestState.current))
        }
        if (!cancelled) { financeInitAttempts.current = 0; financeEditedBeforeReady.current = false; setFinanceReady(true) }
      } catch (cause) {
        if (!cancelled) {
          const temporary = cause instanceof SupabaseServiceError && cause.code === 'network'
          setFinanceStatus(temporary ? 'pending' : 'error')
          setFinanceMessage(cause instanceof Error ? cause.message : 'Não foi possível sincronizar o Financeiro.')
          if (temporary) {
            financeInitAttempts.current = Math.min(financeInitAttempts.current + 1, 6)
            retryTimer = globalThis.setTimeout(() => { if (!cancelled) setFinanceInitRetry(value => value + 1) }, Math.min(1000 * 2 ** (financeInitAttempts.current - 1), 30000))
          }
        }
      }
    }
    void initializeFinance()
    return () => { cancelled = true; if (retryTimer) globalThis.clearTimeout(retryTimer) }
  }, [userId, property, assertCurrent, auth, revision, financeInitRetry])
  useEffect(() => {
    if (!financeReady || !userId || !property || financeHash === observedFinanceHash.current) return
    observedFinanceHash.current = financeHash
    financeCoordinator.current?.enqueue(financialSnapshotFromState(latestState.current))
  }, [financeHash, financeReady, userId, property])
  useEffect(() => {
    const retry = () => financeCoordinator.current ? financeCoordinator.current.retryNow() : setFinanceInitRetry(value => value + 1)
    globalThis.addEventListener?.('online', retry)
    return () => globalThis.removeEventListener?.('online', retry)
  }, [])
  const saveProperty = useCallback(async (input: UpdatePropertyInput) => {
    assertCurrent()
    if (savingProperty.current) throw new Error('Uma gravação do imóvel já está em andamento.')
    savingProperty.current = true
    try {
      if (userId && property) {
        const saved = await updateProperty(property.id, input, userId)
        assertCurrent()
        // Preserve server timestamps and all locally managed module records.
        reducerDispatch({ type: 'APPLY_REMOTE_PROPERTY', payload: saved })
        onPropertySaved?.(saved)
      } else reducerDispatch({ type: 'UPDATE_PROPERTY', payload: input })
    } finally { savingProperty.current = false }
  }, [assertCurrent, userId, property, onPropertySaved])
  const resetAppData = useCallback(() => {
    assertCurrent()
    const empty = createInitialAppState()
    if (userId && property) {
      empty.property = state.property
      // Explicit restore authorizes replacing a corrupt namespace, never v1.
      const storage = browserStorage()
      storage.removeItem(scopeKey(userId, property.id))
      saveScopedState(storage, userId, property.id, empty)
    } else if (!clearAppState()) throw new Error('Não foi possível restaurar os dados locais.')
    setWritable(true)
    setStorageError(null)
    reducerDispatch({ type: 'RESET_STATE', payload: empty })
  }, [assertCurrent, userId, property, state.property])
  const preserveConflictBackup = useCallback((download: boolean) => {
    if (!userId || !property) return
    const backup = {
      version: 1, exportedAt: new Date().toISOString(), userId, propertyId: property.id,
      financial: financialSnapshotFromState(latestState.current),
    }
    const serialized = JSON.stringify(backup, null, 2)
    browserStorage().setItem(`siga:finance-conflict-backup:v1:user:${encodeURIComponent(userId)}:property:${encodeURIComponent(property.id)}`, serialized)
    if (download) {
      const url = URL.createObjectURL(new Blob([serialized], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = `siga-financeiro-conflito-${property.id}.json`
      link.click()
      URL.revokeObjectURL(url)
    }
  }, [userId, property])
  const recoverServerFinance = useCallback(async () => {
    if (!userId || !property || !globalThis.confirm('Usar os dados do servidor? Uma cópia das alterações locais será baixada antes da recuperação.')) return
    try {
      preserveConflictBackup(true)
      const remote = await loadFinancialSnapshot(property.id, userId)
      assertCurrent()
      const snapshot = { loans: remote.loans, installments: remote.installments, commitments: remote.commitments, transactions: remote.transactions }
      observedFinanceHash.current = financialSnapshotFingerprint(snapshot)
      reducerDispatch({ type: 'REPLACE_FINANCIAL_DATA', payload: {
        financialLoans: remote.loans, loanInstallments: remote.installments,
        financialCommitments: remote.commitments, financialTransactions: remote.transactions,
      } })
      financeCoordinator.current?.discardPending(remote.revision)
      clearLegacyFinancePending(browserStorage(), userId, property.id)
      setFinanceMessage('')
    } catch (cause) {
      setFinanceStatus(cause instanceof SupabaseServiceError && cause.code === 'network' ? 'pending' : 'error')
      setFinanceMessage(cause instanceof Error ? cause.message : 'Não foi possível recuperar os dados do servidor.')
    }
  }, [userId, property, preserveConflictBackup, assertCurrent])
  const value = useMemo(() => ({ state, dispatch, resetAppData, saveProperty, assertScopeCurrent: assertCurrent,
    fileDatabaseName: userId && property ? fileDatabase(userId, property.id) : 'siga-files',
  }), [state, dispatch, resetAppData, saveProperty, assertCurrent, userId, property])
  return <AppStoreContext.Provider value={value}>
    {storageError ? <p role="alert" className="border-b bg-background px-8 py-3 text-sm text-destructive">{storageError}</p> : null}
    {userId && property ? <div role={financeStatus === 'conflict' || financeStatus === 'error' ? 'alert' : 'status'} className="flex flex-wrap items-center justify-end gap-2 border-b bg-background px-6 py-2 text-xs text-muted-foreground">
      <span>{financeStatus === 'syncing' ? 'Sincronizando Financeiro...' : financeStatus === 'synced' ? 'Financeiro sincronizado' : financeStatus === 'pending' ? 'Sincronização pendente' : financeStatus === 'conflict' ? 'Conflito de sincronização' : 'Falha na sincronização'}</span>
      {financeMessage ? <span>— {financeMessage}</span> : null}
      {financeStatus === 'pending' || financeStatus === 'error' ? <Button type="button" size="sm" variant="ghost" onClick={() => financeCoordinator.current ? financeCoordinator.current.retryNow() : setFinanceInitRetry(value => value + 1)}>Tentar novamente</Button> : null}
      {financeStatus === 'conflict' ? <><Button type="button" size="sm" variant="ghost" onClick={() => preserveConflictBackup(true)}>Exportar alterações locais</Button><Button type="button" size="sm" variant="outline" onClick={() => void recoverServerFinance()}>Usar dados do servidor</Button></> : null}
    </div> : null}
    {children}
  </AppStoreContext.Provider>
}
