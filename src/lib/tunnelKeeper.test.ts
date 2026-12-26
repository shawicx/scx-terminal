/**
 * @description TunnelKeeper 单测：隧道启动登记、快照对账（starting 保护 / 停止释放）、
 *              连接断开后的等待重连与恢复、退避重试、不可重试失败放弃、手动放弃与恢复失败。
 *              IO 全部以桩注入；后台重连循环经宏任务刷新收敛。
 */
import { describe, expect, it, vi } from 'vitest'
import { TunnelKeeper, reconnectDelayMs, type TunnelKeeperOptions } from './tunnelKeeper'
import type { ForwardSpec, ForwardState } from './portForwarding'

const SPEC = {
    kind: 'local' as const,
    listenHost: '127.0.0.1',
    listenPort: 8080,
    targetHost: 'db',
    targetPort: 5432,
    ruleId: 'rule-1',
}

/** 冲刷后台重连循环（桩均为立即 resolve，数个宏任务足以收敛） */
async function settle (): Promise<void> {
    for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setTimeout(resolve, 0))
    }
}

function makeKeeper (overrides: Partial<TunnelKeeperOptions> = {}) {
    const acquire = vi.fn(async () => 'ssh-1')
    const release = vi.fn()
    let seq = 0
    const start = vi.fn(async (spec: ForwardSpec): Promise<ForwardState> => ({
        id: `fwd-${++seq}`,
        sshId: spec.sshId,
        kind: spec.kind,
        ruleId: spec.ruleId,
        listenHost: spec.listenHost,
        listenPort: spec.listenPort,
        targetHost: spec.targetHost,
        targetPort: spec.targetPort,
        status: 'active',
        error: null,
    }))
    const wait = vi.fn(async () => {})
    const isRetryable = vi.fn(() => true)
    const onReconnectState = vi.fn()
    const onRestoreFailed = vi.fn()
    const options = { acquire, release, start, wait, isRetryable, onReconnectState, onRestoreFailed, ...overrides }
    const keeper = new TunnelKeeper(options)
    // 返回生效的桩（overrides 可能替换默认实现，断言必须指向 keeper 实际使用的引用）
    return {
        keeper,
        acquire: options.acquire as typeof acquire,
        release: options.release as typeof release,
        start: options.start as typeof start,
        wait: options.wait as typeof wait,
        isRetryable: options.isRetryable as typeof isRetryable,
        onReconnectState: options.onReconnectState as typeof onReconnectState,
        onRestoreFailed: options.onRestoreFailed as typeof onRestoreFailed,
    }
}

describe('TunnelKeeper', () => {
    it('start 取连接后启动转发并登记运行态；含该运行态的快照不释放消费者', async () => {
        const { keeper, acquire, release, start } = makeKeeper()
        const state = await keeper.start('tunnel:rule-1', 'p1', SPEC)
        expect(acquire).toHaveBeenCalledWith('p1', 'tunnel:rule-1')
        expect(start).toHaveBeenCalledWith({ ...SPEC, sshId: 'ssh-1' })
        expect(state.id).toBe('fwd-1')
        expect(keeper.consumerForForward('fwd-1')).toBe('tunnel:rule-1')

        keeper.reconcile([state])
        expect(release).not.toHaveBeenCalled()
        expect(keeper.has('tunnel:rule-1')).toBe(true)
    })

    it('启动期间的空快照不释放消费者（forward_start 的快照事件可能先于返回值到达）', async () => {
        const holder: { resolve?: (state: ForwardState) => void } = {}
        const hanging = makeKeeper({
            start: vi.fn(() => new Promise<ForwardState>(resolve => {
                holder.resolve = resolve
            })),
        })
        const starting = hanging.keeper.start('tunnel:rule-1', 'p1', SPEC)
        await settle()
        expect(hanging.start).toHaveBeenCalledTimes(1)
        hanging.keeper.reconcile([])
        expect(hanging.release).not.toHaveBeenCalled()
        holder.resolve!({
            id: 'fwd-1', sshId: 'ssh-1', kind: 'local', ruleId: 'rule-1', listenHost: '127.0.0.1', listenPort: 8080,
            targetHost: 'db', targetPort: 5432, status: 'active', error: null,
        })
        await starting
        expect(hanging.keeper.has('tunnel:rule-1')).toBe(true)
    })

    it('运行态移出快照（手动停止 / 失活策略）即释放消费者', async () => {
        const { keeper, release } = makeKeeper()
        const state = await keeper.start('tunnel:rule-1', 'p1', SPEC)
        keeper.reconcile([])
        expect(release).toHaveBeenCalledWith('p1', 'tunnel:rule-1')
        expect(keeper.has('tunnel:rule-1')).toBe(false)
        expect(state.id).toBe('fwd-1')
    })

    it('启动失败不重试：释放消费者、撤销登记并上抛错误', async () => {
        const { keeper, release, wait } = makeKeeper({
            start: vi.fn(async () => {
                throw new Error('address already in use')
            }),
        })
        await expect(keeper.start('tunnel:rule-1', 'p1', SPEC)).rejects.toThrow('address already in use')
        expect(release).toHaveBeenCalledWith('p1', 'tunnel:rule-1')
        expect(keeper.has('tunnel:rule-1')).toBe(false)
        expect(wait).not.toHaveBeenCalled()
    })

    it('连接断开：置为等待重连 → 取新连接恢复转发，状态回调 0 → 1 → null', async () => {
        let seq = 0
        const { keeper, acquire, release, start, onReconnectState } = makeKeeper({
            acquire: vi.fn(async () => `ssh-${++seq}`),
        })
        await keeper.start('tunnel:rule-1', 'p1', SPEC)
        // 后端级联清理的快照（转发消失）紧随 exit 事件到达
        expect(keeper.noteConnectionDead('p1', ['tunnel:rule-1'])).toBe(true)
        keeper.reconcile([])
        expect(release).not.toHaveBeenCalled()
        await settle()

        expect(acquire).toHaveBeenCalledTimes(2)
        expect(start).toHaveBeenLastCalledWith({ ...SPEC, sshId: 'ssh-2' })
        expect(keeper.isPending('tunnel:rule-1')).toBe(false)
        expect(keeper.consumerForForward('fwd-2')).toBe('tunnel:rule-1')
        expect(onReconnectState.mock.calls.map(call => call[1])).toEqual([0, 1, null])
    })

    it('同档案多条隧道共用一次重连：首个消费者建连，其余复用并逐条恢复', async () => {
        let seq = 0
        const { keeper, acquire, start } = makeKeeper({
            acquire: vi.fn(async () => `ssh-${++seq}`),
        })
        await keeper.start('tunnel:rule-1', 'p1', SPEC)
        await keeper.start('tunnel:rule-2', 'p1', { ...SPEC, ruleId: 'rule-2' })
        keeper.noteConnectionDead('p1', ['tunnel:rule-1', 'tunnel:rule-2'])
        await settle()
        // 首次启动 2 次 + 重连一轮（建连 1 次 + 复用 1 次）
        expect(acquire).toHaveBeenCalledTimes(4)
        expect(start).toHaveBeenCalledTimes(4)
        expect(keeper.isPending('tunnel:rule-1')).toBe(false)
        expect(keeper.isPending('tunnel:rule-2')).toBe(false)
    })

    it('重连失败按退避重试，成功后恢复', async () => {
        let fail = false
        let seq = 0
        const { keeper, wait, onReconnectState, start } = makeKeeper({
            acquire: vi.fn(async () => {
                seq += 1
                if (fail && seq <= 3) {
                    throw new Error('connection refused')
                }
                return `ssh-${seq}`
            }),
        })
        await keeper.start('tunnel:rule-1', 'p1', SPEC)
        fail = true
        keeper.noteConnectionDead('p1', ['tunnel:rule-1'])
        await settle()
        // 重连尝试：第 2 次建连失败 → 等 2s；第 3 次失败 → 等 4s；第 4 次成功
        expect((wait.mock.calls as unknown as [number][]).map(call => call[0])).toEqual([2000, 4000])
        expect(start).toHaveBeenLastCalledWith({ ...SPEC, sshId: 'ssh-4' })
        expect(keeper.isPending('tunnel:rule-1')).toBe(false)
        expect(onReconnectState.mock.calls.map(call => call[1])).toEqual([0, 1, 2, 3, null])
    })

    it('不可重试的失败（用户拒绝认证）放弃重连并释放消费者', async () => {
        const { keeper, acquire, release, wait, isRetryable } = makeKeeper({
            acquire: vi.fn(async () => {
                throw new Error('authentication cancelled')
            }),
            isRetryable: vi.fn(() => false),
        })
        // 首次 acquire 放行：先把隧道建立起来
        vi.mocked(acquire).mockImplementationOnce(async () => 'ssh-1')
        await keeper.start('tunnel:rule-1', 'p1', SPEC)
        keeper.noteConnectionDead('p1', ['tunnel:rule-1'])
        await settle()

        expect(isRetryable).toHaveBeenCalledTimes(1)
        expect(wait).not.toHaveBeenCalled()
        expect(release).toHaveBeenCalledWith('p1', 'tunnel:rule-1')
        expect(keeper.has('tunnel:rule-1')).toBe(false)
    })

    it('等待重连期间手动放弃：不再恢复并释放消费者', async () => {
        let attempts = 0
        const { keeper, release, start } = makeKeeper({
            acquire: vi.fn(async () => {
                attempts += 1
                if (attempts > 1) {
                    throw new Error('connection refused')
                }
                return 'ssh-1'
            }),
            // 退避等待让出宏任务：循环在放弃前持续重试时仍能被测试打断
            wait: vi.fn(() => new Promise<void>(resolve => setTimeout(resolve, 0))),
        })
        await keeper.start('tunnel:rule-1', 'p1', SPEC)
        keeper.noteConnectionDead('p1', ['tunnel:rule-1'])
        await settle()
        expect(keeper.isPending('tunnel:rule-1')).toBe(true)
        expect(start).toHaveBeenCalledTimes(1)

        keeper.abandon('tunnel:rule-1')
        await settle()
        expect(keeper.isPending('tunnel:rule-1')).toBe(false)
        expect(release).toHaveBeenCalledWith('p1', 'tunnel:rule-1')
        expect(start).toHaveBeenCalledTimes(1)
    })

    it('恢复转发失败（端口被占用）仅放弃该条并通知，不影响释放', async () => {
        let seq = 0
        const { keeper, release, onRestoreFailed } = makeKeeper({
            acquire: vi.fn(async () => `ssh-${++seq}`),
            start: vi.fn(async (spec: ForwardSpec): Promise<ForwardState> => {
                if (spec.sshId === 'ssh-2') {
                    throw new Error('address already in use')
                }
                return {
                    id: 'fwd-1', sshId: spec.sshId, kind: spec.kind, ruleId: spec.ruleId, listenHost: spec.listenHost,
                    listenPort: spec.listenPort, targetHost: spec.targetHost, targetPort: spec.targetPort, status: 'active', error: null,
                }
            }),
        })
        await keeper.start('tunnel:rule-1', 'p1', SPEC)
        keeper.noteConnectionDead('p1', ['tunnel:rule-1'])
        await settle()

        expect(onRestoreFailed).toHaveBeenCalledTimes(1)
        expect(release).toHaveBeenCalledWith('p1', 'tunnel:rule-1')
        expect(keeper.has('tunnel:rule-1')).toBe(false)
    })

    it('releaseForward 对未登记的运行态不产生副作用', () => {
        const { keeper, release } = makeKeeper()
        keeper.releaseForward('fwd-unknown')
        expect(release).not.toHaveBeenCalled()
    })

    it('reconnectDelayMs 按指数增长且上限 5 分钟', () => {
        expect(reconnectDelayMs(1)).toBe(2000)
        expect(reconnectDelayMs(2)).toBe(4000)
        expect(reconnectDelayMs(8)).toBe(256000)
        expect(reconnectDelayMs(9)).toBe(300000)
        expect(reconnectDelayMs(100)).toBe(300000)
    })
})
