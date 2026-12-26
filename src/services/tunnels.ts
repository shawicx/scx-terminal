/**
 * @description 隧道保活服务：TunnelKeeper 的 IO 接线——端口转发一律跑在档案级后台隧道连接上
 *              （acquireTunnelConnection：不复用终端窗格会话），转发启停走 forward IPC；
 *              隧道连接断开（headless exit 事件）时把该连接上的隧道转入自动重连，恢复后
 *              转发继续可用。运行态快照（forwards-changed）驱动对账：转发停止即释放连接消费者。
 *              消费者 id：档案规则 `tunnel:{ruleId}`；临时转发 `tunnel:tmp:{id}`。
 */
import { reactive } from 'vue'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { nanoid } from 'nanoid'
import type { SshProfile } from '@/stores/config'
import { useForwardingStore } from '@/stores/forwarding'
import { autoStartRules, ruleParams, type ForwardState, type PortForwarding } from '@/lib/portForwarding'
import { TunnelKeeper } from '@/lib/tunnelKeeper'
import { startForward, stopForward } from '@/services/forward'
import {
    acquireTunnelConnection, HeadlessAuthDeclinedError, onHeadlessDead, releaseConnection,
} from '@/services/sshConnections'

/** 重连中的档案（profileId → 已尝试次数；隧道管理器据此展示「重连中」） */
export const reconnectingProfiles = reactive<Record<string, number>>({})

/**
 * @description 判定重连失败是否可重试：用户拒绝主机指纹 / 取消凭据挑战
 *              （HeadlessAuthDeclinedError）与认证失败不重试——自动重试只会反复失败，
 *              甚至触发服务器的失败登录封禁
 * @param error 重连抛出的错误
 * @returns boolean 是否可重试
 *
 * @example isRetryableReconnectFailure(new Error('connection refused')) // true
 */
function isRetryableReconnectFailure (error: unknown): boolean {
    if (error instanceof HeadlessAuthDeclinedError) {
        return false
    }
    const message = error instanceof Error ? error.message : String(error)
    return !/authentication (failed|cancelled)/.test(message)
}

const keeper = new TunnelKeeper({
    acquire: acquireTunnelConnection,
    release: releaseConnection,
    start: startForward,
    wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
    isRetryable: isRetryableReconnectFailure,
    onReconnectState: (profileId, attempt) => {
        if (attempt === null) {
            delete reconnectingProfiles[profileId]
        } else {
            reconnectingProfiles[profileId] = attempt
        }
    },
    onRestoreFailed: (consumerId, error) => {
        console.warn('[tunnels] could not restore forward after reconnect', consumerId, error)
    },
})

let unlisten: UnlistenFn | null = null

/**
 * @description 初始化（幂等，App 挂载时调用）：订阅全局运行态快照做对账，并接管
 *              headless 连接的断开通知
 * @returns Promise<void>
 *
 * @example await initTunnels()
 */
export async function initTunnels (): Promise<void> {
    if (unlisten) {
        return
    }
    onHeadlessDead((profileId, consumers) => {
        keeper.noteConnectionDead(profileId, consumers)
    })
    unlisten = await listen<ForwardState[]>('forwards-changed', event => {
        keeper.reconcile(event.payload)
    })
}

/**
 * @description 规则 → 隧道消费者 id（同一规则在任一入口启动都是同一消费者）
 * @param ruleId 规则 id
 * @returns string 消费者 id
 *
 * @example ruleConsumerId('rule-1') // 'tunnel:rule-1'
 */
export function ruleConsumerId (ruleId: string): string {
    return `tunnel:${ruleId}`
}

/**
 * @description 启动一条档案规则隧道：先清同规则残条目（上次失败 / 残留的运行态），再在档案
 *              的隧道连接上启动。失败（连接 / 认证 / 监听）以错误文本 reject
 * @param profile 归属档案
 * @param rule 规则
 * @returns Promise<void>
 *
 * @example await startRuleTunnel(profile, rule)
 */
export async function startRuleTunnel (profile: SshProfile, rule: PortForwarding): Promise<void> {
    for (const state of useForwardingStore().states.filter(state => state.ruleId === rule.id)) {
        await stopTunnel(state).catch(() => {})
    }
    await keeper.start(ruleConsumerId(rule.id), profile.id, ruleParams(rule))
}

/**
 * @description 启动一条临时转发（不落档案；同样跑在隧道连接上，终端会话结束后继续生效，
 *              可在隧道管理器中停止）
 * @param profile 归属档案
 * @param rule 归一化后的转发参数
 * @returns Promise<void>
 *
 * @example await startTempTunnel(profile, rule)
 */
export async function startTempTunnel (profile: SshProfile, rule: PortForwarding): Promise<void> {
    await keeper.start(`tunnel:tmp:${nanoid(8)}`, profile.id, { ...ruleParams(rule), ruleId: null })
}

/**
 * @description 停止一条运行中的隧道（连接消费者由快照对账释放，连接随后台注册表宽限关闭）
 * @param state 运行态
 * @returns Promise<void>
 *
 * @example await stopTunnel(state)
 */
export async function stopTunnel (state: ForwardState): Promise<void> {
    keeper.releaseForward(state.id)
    await stopForward(state.id)
}

/**
 * @description 放弃一条等待重连的规则隧道（重连期间没有运行态可停）
 * @param ruleId 规则 id
 * @returns void
 *
 * @example abandonRuleTunnel(rule.id)
 */
export function abandonRuleTunnel (ruleId: string): void {
    keeper.abandon(ruleConsumerId(ruleId))
}

/**
 * @description 规则是否处于等待重连
 * @param ruleId 规则 id
 * @returns boolean
 *
 * @example isRuleReconnecting(rule.id)
 */
export function isRuleReconnecting (ruleId: string): boolean {
    return keeper.isPending(ruleConsumerId(ruleId))
}

/**
 * @description 启动档案上 autoStart 的转发规则（终端连接建立后调用；已在运行或等待重连的
 *              规则跳过）。规则跑在独立隧道连接上，终端会话随后的退出不影响它们
 * @param profile SSH 档案（读取 forwardings）
 * @returns Promise<void>
 *
 * @example await startAutoTunnels(profile)
 */
export async function startAutoTunnels (profile: SshProfile): Promise<void> {
    const running = new Set(
        useForwardingStore().states
            .filter(state => state.status === 'active' && state.ruleId !== null)
            .map(state => state.ruleId))
    for (const rule of autoStartRules(profile)) {
        if (running.has(rule.id) || keeper.isPending(ruleConsumerId(rule.id))) {
            continue
        }
        try {
            await startRuleTunnel(profile, rule)
        } catch (error) {
            console.warn('auto-start tunnel failed', rule.id, error)
        }
    }
}
