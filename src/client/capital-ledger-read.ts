/** Request identity / failure recovery only. No financial calculations or write APIs. */
import type { CapitalTransactionsPayload } from './capital-product.js'
import type { ReadApi } from './workbench-model.js'

export interface LedgerReadRequest { path: string; title: string }
export interface LedgerReadState extends LedgerReadRequest {
  data?: CapitalTransactionsPayload
  pending: boolean
  error?: string
}

/** Shared by the actual React hook and deferred-response tests. */
export class CapitalLedgerReader {
  private sequence = 0
  private state: LedgerReadState = { path: '', title: '', pending: false }
  constructor(private publish: (state: LedgerReadState) => void) {}
  cancel() { this.sequence++ }
  async read(get: ReadApi, request: LedgerReadRequest) {
    if (!request.path) return
    const token = ++this.sequence
    this.state = { ...request, pending: true, ...(this.state.path === request.path ? { data: this.state.data } : {}) }
    this.publish(this.state)
    try {
      const response = await get<CapitalTransactionsPayload>(request.path)
      if (!response.ok) throw new Error(response.error || '流水读取失败')
      if (!Array.isArray(response.events)) throw new Error('流水响应缺少记录列表')
      if (token !== this.sequence) return
      this.state = { ...request, pending: false, data: response }
    } catch (cause) {
      if (token !== this.sequence) return
      this.state = { ...this.state, pending: false, error: cause instanceof Error ? cause.message : String(cause) }
    }
    this.publish(this.state)
  }
}

/** Prevent the render before an effect runs from exposing a different account/page. */
export function ledgerReadForRequest(state: LedgerReadState, request: LedgerReadRequest): LedgerReadState {
  return state.path === request.path ? state : { ...request, pending: !!request.path }
}
