import { describe, it, expect, beforeEach } from 'vitest'
import { isNoHandlerError, notifyRestartRequired, handleIpcSkew, __resetIpcSkewForTests, RESTART_REQUIRED_MESSAGE } from '../ipcSkew'
import { useToast } from '../../state/toast'

const restartToasts = () => useToast.getState().toasts.filter((t) => t.message === RESTART_REQUIRED_MESSAGE).length

beforeEach(() => { __resetIpcSkewForTests(); useToast.setState({ toasts: [] } as never) })

describe('ipcSkew', () => {
  it('detects no-handler errors', () => {
    expect(isNoHandlerError(new Error("Error invoking remote method 'ambient:status': Error: No handler registered for 'ambient:status'"))).toBe(true)
    expect(isNoHandlerError(new Error('boom'))).toBe(false)
    expect(isNoHandlerError(undefined)).toBe(false)
  })
  it('toasts once per window', () => {
    notifyRestartRequired(); notifyRestartRequired()
    expect(restartToasts()).toBe(1)
  })
  it('handleIpcSkew ignores other errors', () => {
    expect(handleIpcSkew(new Error('boom'))).toBe(false)
    expect(restartToasts()).toBe(0)
  })
})
