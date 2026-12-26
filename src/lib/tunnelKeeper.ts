/**
 * @description 隧道保活（纯逻辑）：端口转发与 SSH 终端会话生命周期解耦的登记与对账状态机。
 *              每条隧道以消费者 id 登记在档案的后台隧道连接上（不复用窗格会话，连接本身
 *              由连接注册表管理）；隧道连接断开时把相关登记置为「等待重连」，按指数退避
 *              重新取连接并恢复转发；运行态消失（手动停止 / 失活策略 / 启动失败）即释放
 *              消费者，连接随注册表宽限关闭。IO 全部注入，便于单测。
 */
import type { ForwardSpec, ForwardState } from './portForwarding'

/** 隧道启动参数（不含连接 id：重连后连接 id 会变） */
export type TunnelSpec = Omit<ForwardSpec, 'sshId'>

/** 一条隧道的登记 */
interface TunnelEntry {
    profileId: string
    spec: TunnelSpec
    /** 运行态 id 集合（快照对账依据；空集且不在启动/重连中 = 已停止） */
    forwardIds: Set<string>
    /** 启动进行中（已发出启动、运行态 id 尚未回填）：对账不得把它当作已停止——
     *  forward_start 的快照事件可能先于其返回值到达 */
    starting: boolean
}

/** 注册表注入依赖 */
export interface TunnelKeeperOptions {
    /** 为消费者取档案的隧道连接（resolve sshId；失败 reject） */
    acquire: (profileId: string, consumerId: string) => Promise<string>
    /** 释放一个消费者 */
    release: (profileId: string, consumerId: string) => void
    /** 启动一条转发（resolve 初始运行态） */
    start: (spec: ForwardSpec) => Promise<ForwardState>
    /** 重连退避等待 */
    wait: (ms: number) => Promise<void>
    /** 判定重连失败是否可重试（用户拒绝认证 / 认证失败等应返回 false） */
    isRetryable: (error: unknown) => boolean
    /** 重连状态变化（attempt = 第 n 次尝试，0 = 刚进入重连；null = 该档案重连结束） */
    onReconnectState?: (profileId: string, attempt: number | null) => void
    /** 重连后恢复转发失败（如端口被占用） */
    onRestoreFailed?: (consumerId: string, error: unknown) => void
}

/**
 * @description 重连退避时长：第 attempt 次失败后等待 2s · 2^(attempt-1)，上限 5 分钟
 * @param attempt 已失败的尝试次数（从 1 起）
 * @returns number 等待毫秒数
 *
 * @example reconnectDelayMs(1) // 2000；reconnectDelayMs(10) // 300000
 */
export function reconnectDelayMs (attempt: number): number {
    return Math.min(2000 * 2 ** Math.max(0, attempt - 1), 300_000)
}

export class TunnelKeeper {
    private readonly tunnels = new Map<string, TunnelEntry>()
    /** 等待重连的消费者 → 已失败次数 */
    private readonly pending = new Map<string, number>()
    /** 重连循环进行中的档案 */
    private readonly reconnecting = new Set<string>()

    constructor (private readonly options: TunnelKeeperOptions) {}

    /** 消费者是否登记在册（含等待重连） */
    has (consumerId: string): boolean {
        return this.tunnels.has(consumerId)
    }

    /** 消费者是否在等待重连 */
    isPending (consumerId: string): boolean {
        return this.pending.has(consumerId)
    }

    /**
     * @description 运行态 id → 所属隧道消费者 id
     * @param forwardId 运行态 id（ForwardState.id）
     * @returns string | null 消费者 id；非隧道启动的转发为 null
     *
     * @example keeper.consumerForForward('fwd-1') // 'tunnel:rule-1'
     */
    consumerForForward (forwardId: string): string | null {
        for (const [consumerId, entry] of this.tunnels) {
            if (entry.forwardIds.has(forwardId)) {
                return consumerId
            }
        }
        return null
    }

    /**
     * @description 启动一条隧道（手动 / 自动启动）：取连接 → 启动转发 → 登记运行态。
     *              失败不重试（释放消费者、撤销登记），错误上抛由调用方呈现；
     *              同一消费者若在等待重连，本次手动启动优先
     * @param consumerId 消费者 id
     * @param profileId 档案 id
     * @param spec 启动参数（不含连接 id）
     * @returns Promise<ForwardState> 初始运行态
     *
     * @example await keeper.start('tunnel:rule-1', 'p1', ruleParams(rule))
     */
    async start (consumerId: string, profileId: string, spec: TunnelSpec): Promise<ForwardState> {
        this.pending.delete(consumerId)
        const entry: TunnelEntry = { profileId, spec, forwardIds: new Set(), starting: true }
        this.tunnels.set(consumerId, entry)
        try {
            const sshId = await this.options.acquire(profileId, consumerId)
            const state = await this.options.start({ ...spec, sshId })
            entry.forwardIds.add(state.id)
            return state
        } catch (error) {
            this.drop(consumerId)
            throw error
        } finally {
            entry.starting = false
        }
    }

    /**
     * @description 某条转发被停止（手动 / 失活策略 / 启动失败后的清理）：撤销其运行态登记；
     *              该隧道已无运行态且不在启动中 → 释放消费者
     * @param forwardId 运行态 id
     * @returns void
     *
     * @example keeper.releaseForward(state.id)
     */
    releaseForward (forwardId: string): void {
        const consumerId = this.consumerForForward(forwardId)
        if (!consumerId) {
            return
        }
        this.tunnels.get(consumerId)!.forwardIds.delete(forwardId)
        this.settle(consumerId)
    }

    /**
     * @description 放弃一条隧道（用户在等待重连期间点了停止）：撤销登记并释放消费者
     * @param consumerId 消费者 id
     * @returns void
     *
     * @example keeper.abandon('tunnel:rule-1')
     */
    abandon (consumerId: string): void {
        this.drop(consumerId)
    }

    /**
     * @description 运行态快照对账：移出快照的运行态视为已停止。某条隧道的运行态全部消失且
     *              既不在启动中也不在等待重连 → 转发确已被停止（手动 / 失活策略），释放消费者。
     *              连接断开导致的消失不走这里：exit 事件先于后端级联清理的快照到达，
     *              相关消费者已置为等待重连
     * @param states 全部连接的转发运行态快照
     * @returns void
     *
     * @example keeper.reconcile(event.payload)
     */
    reconcile (states: ForwardState[]): void {
        const alive = new Set(states.map(state => state.id))
        // settle 只删当前条目：Map 迭代中删除当前项是安全的（快照语义无需快照数组）
        for (const consumerId of this.tunnels.keys()) {
            const entry = this.tunnels.get(consumerId)
            if (!entry) {
                continue
            }
            for (const id of entry.forwardIds) {
                if (!alive.has(id)) {
                    entry.forwardIds.delete(id)
                }
            }
            this.settle(consumerId)
        }
    }

    /**
     * @description 隧道连接断开：把挂在该连接消费者上的隧道置为等待重连，并为所属档案
     *              启动重连循环（同档案已有循环则并入）
     * @param profileId 档案 id
     * @param consumers 连接断开时挂在其上的消费者 id
     * @returns boolean 是否有隧道受影响
     *
     * @example keeper.noteConnectionDead(profileId, consumers)
     */
    noteConnectionDead (profileId: string, consumers: string[]): boolean {
        let affected = false
        for (const consumerId of consumers) {
            if (this.tunnels.has(consumerId)) {
                this.pending.set(consumerId, 0)
                affected = true
            }
        }
        if (affected && !this.reconnecting.has(profileId)) {
            void this.reconnectLoop(profileId)
        }
        return affected
    }

    /**
     * @description 重连循环：退避重试直到该档案的全部等待项恢复、被放弃，或遇到不可重试的
     *              失败（用户拒绝认证 / 认证失败）。首个消费者建立新连接，其余复用同一条
     * @param profileId 档案 id
     * @returns Promise<void> 循环结束
     *
     * @example 由 noteConnectionDead 触发，无需直接调用
     */
    private async reconnectLoop (profileId: string): Promise<void> {
        this.reconnecting.add(profileId)
        this.options.onReconnectState?.(profileId, 0)
        try {
            let attempt = 0
            while (true) {
                const consumerIds = this.pendingFor(profileId)
                if (consumerIds.length === 0) {
                    break
                }
                attempt += 1
                this.options.onReconnectState?.(profileId, attempt)
                try {
                    const sshId = await this.options.acquire(profileId, consumerIds[0]!)
                    for (const consumerId of consumerIds.slice(1)) {
                        // 等待期间被放弃 / 被手动启动接管的消费者不再取连接
                        if (!this.pending.has(consumerId)) {
                            continue
                        }
                        await this.options.acquire(profileId, consumerId)
                    }
                    for (const consumerId of consumerIds) {
                        if (this.pending.has(consumerId)) {
                            await this.restore(consumerId, sshId)
                        }
                    }
                    // 恢复期间连接若再次断开，相关消费者会重新进入等待：回到循环顶部继续
                } catch (error) {
                    if (!this.options.isRetryable(error)) {
                        // 自动重试只会反复失败：放弃该档案全部等待项
                        for (const consumerId of this.pendingFor(profileId)) {
                            this.drop(consumerId)
                        }
                        break
                    }
                    await this.options.wait(reconnectDelayMs(attempt))
                }
            }
        } finally {
            this.reconnecting.delete(profileId)
            this.options.onReconnectState?.(profileId, null)
        }
    }

    /**
     * @description 在新连接上恢复一条等待重连的隧道
     * @param consumerId 消费者 id
     * @param sshId 新连接 id
     * @returns Promise<void>
     */
    private async restore (consumerId: string, sshId: string): Promise<void> {
        const entry = this.tunnels.get(consumerId)
        this.pending.delete(consumerId)
        if (!entry) {
            return
        }
        entry.starting = true
        try {
            const state = await this.options.start({ ...entry.spec, sshId })
            entry.forwardIds.add(state.id)
        } catch (error) {
            if (this.pending.has(consumerId)) {
                // 恢复期间连接再次断开（已被重新置为等待）：保留登记，交回重连循环
                return
            }
            this.options.onRestoreFailed?.(consumerId, error)
            this.drop(consumerId)
        } finally {
            entry.starting = false
        }
    }

    /** 该档案下等待重连的消费者 id */
    private pendingFor (profileId: string): string[] {
        return [...this.pending.keys()].filter(consumerId => this.tunnels.get(consumerId)?.profileId === profileId)
    }

    /** 登记已无运行态：既不在启动中也不在等待重连 → 转发确已停止，释放消费者 */
    private settle (consumerId: string): void {
        const entry = this.tunnels.get(consumerId)
        if (!entry || entry.starting || entry.forwardIds.size > 0 || this.pending.has(consumerId)) {
            return
        }
        this.drop(consumerId)
    }

    /** 撤销登记并释放消费者（等待重连标记一并清除） */
    private drop (consumerId: string): void {
        const entry = this.tunnels.get(consumerId)
        this.pending.delete(consumerId)
        if (!entry) {
            return
        }
        this.tunnels.delete(consumerId)
        this.options.release(entry.profileId, consumerId)
    }
}
