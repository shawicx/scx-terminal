/**
 * @description SSH 连接注册表服务：SshConnectionRegistry 的 IO 接线——headless 建连走
 *              SshProxy（hostkey 确认经全局 pendingHostKey 供 App 层对话框呈现）、断连走
 *              ssh_kill；并维护档案级连接状态的 reactive 镜像（供 SFTP 标签/隧道管理器展示
 *              「复用终端连接 / 后台连接」徽标与断线重连）。registryVersion 在任何连接
 *              集合变化时自增，供组件 watch 后重算存活态。
 *              隧道连接（acquireTunnelConnection）：端口转发专用的后台连接，不复用窗格会话；
 *              headless 连接断开经 onHeadlessDead 通知隧道保活服务自动重连。
 */
import { reactive, ref } from 'vue'
import { nanoid } from 'nanoid'
import { useConfigStore } from '@/stores/config'
import { SshProxy, type HostKeyChallenge, type KbdChallenge, type KbdAnswer } from '@/services/ssh'
import { setProfilePassword } from '@/services/secrets'
import { SshConnectionRegistry } from '@/lib/sshConnectionRegistry'
import { jumpChainErrorText, resolveJumpChain, type JumpHop } from '@/lib/jumpChain'
import type { SshProfile } from '@/stores/config'

export type ProfileConnectionStatus = 'idle' | 'connecting' | 'connected' | 'failed'

/** 档案级连接状态镜像（key = profileId） */
export const connectionStates = reactive<Record<string, ProfileConnectionStatus>>({})
/** 连接来源（pane = 复用终端窗格连接；background = 后台 headless 连接） */
export const connectionSources = reactive<Record<string, 'pane' | 'background' | null>>({})
/** 档案级实际跳板链镜像（key = profileId）：建连瞬间真实使用的跳板端点（连接顺序）；
 *  空数组 = 直连、null = 无在连记录。记录后不随档案设置变更，反映的是连接时的事实 */
export const connectionJumpChains = reactive<Record<string, string[] | null>>({})
/** 最近一次连接错误文本（失败 banner 展示） */
export const connectionErrors = reactive<Record<string, string>>({})
/** 连接集合变化计数器（组件 watch 它后重算 isAlive 等派生态） */
export const registryVersion = ref(0)

/** 全局待确认的主机指纹（App 层 HostKeyDialog 呈现）与对应连接代理 */
export const pendingHostKey = ref<HostKeyChallenge | null>(null)
let pendingHostKeyProxy: SshProxy | null = null

/** 全局待应答的凭据挑战（App 层 CredentialDialog 呈现）、应答 resolver 与归属代理：
 *  多条 headless 连接共享弹窗槽位，清理必须按代理作用域，否则会误取消别人的挑战 */
export const pendingKbdChallenge = ref<KbdChallenge | null>(null)
let pendingKbdResolver: ((answer: KbdAnswer | null) => void) | null = null
let pendingKbdProxy: SshProxy | null = null

/** headless 连接的代理登记（disconnect 时 kill） */
const headlessProxies = new Map<string, SshProxy>()

/** 最近被用户拒绝主机指纹的后台连接代理（建连失败时据此判定为用户主动拒绝） */
let declinedHostKeyProxy: SshProxy | null = null

/** headless 连接断开通知钩子（隧道保活服务注册；负载为档案 id 与该连接上的消费者 id） */
let headlessDeadHandler: ((profileId: string, consumers: string[]) => void) | null = null

/** 用户拒绝 / 取消了后台连接的认证（拒绝主机指纹或取消凭据挑战）：自动重试不应继续 */
export class HeadlessAuthDeclinedError extends Error {
    constructor (message: string) {
        super(message)
        this.name = 'HeadlessAuthDeclinedError'
    }
}

let registry: SshConnectionRegistry

/**
 * @description 为档案建立 headless 连接（无 PTY；认证/指纹复用常规流程）。
 *              hostkey 事件挂起等待全局对话框应答；exit 事件同步注册表死亡登记。
 * @param profileId 档案 id
 * @returns Promise<string> sshId；档案不存在或连接失败 reject
 *
 */
async function connectHeadless (profileId: string): Promise<string> {
    const config = useConfigStore()
    const profile = config.store.profiles.find(p => p.id === profileId)
    if (!profile || profile.type !== 'ssh') {
        throw new Error(`ssh profile ${profileId} not found`)
    }
    connectionStates[profileId] = 'connecting'
    connectionErrors[profileId] = ''
    // 跳板链解析（环/引用缺失等）：以档案级失败呈现，不进入连接
    const profilesById = new Map(
        config.store.profiles
            .filter((p): p is SshProfile => p.type === 'ssh')
            .map(p => [p.id, p] as const)
    )
    const jump = resolveJumpChain(profile, profilesById)
    if ('error' in jump) {
        const message = `jump chain error: ${jumpChainErrorText(jump.error, profilesById)}`
        connectionStates[profileId] = 'failed'
        connectionErrors[profileId] = message
        registryVersion.value += 1
        throw new Error(message)
    }
    const jumpHops = jump.hops
    // kbd-interactive / 密码挑战：挂全局弹窗等应答；「记住」仅对单一密码型挑战生效，
    // 以最后一轮为准，连接成功后回存（见 start 成功分支）
    // 注：初值用 as 显式联合类型——闭包内赋值不参与 CFA，否则此处被收窄为 null
    let saveable = null as { remember: boolean, password: string } | null
    /** 用户在凭据弹窗点了取消（区别于连接断开导致的应答通道关闭） */
    let userCancelled = false
    const proxy = new SshProxy()
    proxy.subscribe('hostkey', payload => {
        pendingHostKey.value = payload as HostKeyChallenge
        pendingHostKeyProxy = proxy
    })
    proxy.subscribe('exit', () => {
        headlessProxies.delete(proxy.getID())
        const consumers = registry.noteHeadlessDead(proxy.getID())
        refreshMirror()
        // 会话已死：事件监听器随代理退役（分发循环持有旧数组引用，此处退订安全）
        proxy.unsubscribeAll()
        // 隧道保活：挂在该连接上的隧道消费者转入自动重连（其余消费者由各调用方自行处理）
        headlessDeadHandler?.(profileId, consumers)
    })
    proxy.subscribe('kbdchallenge', payload => {
        const challenge = payload as KbdChallenge
        pendingKbdChallenge.value = challenge
        pendingKbdProxy = proxy
        void (async () => {
            const answer = await new Promise<KbdAnswer | null>(resolve => {
                pendingKbdResolver = resolve
            })
            pendingKbdResolver = null
            if (answer === null) {
                userCancelled = true
            }
            if (answer && challenge.prompts.length === 1 && !challenge.prompts[0].echo) {
                saveable = { remember: answer.remember, password: answer.responses[0] ?? '' }
            } else {
                saveable = null
            }
            await proxy.respondKbd(answer ? answer.responses : null).catch(() => {})
        })()
    })
    try {
        await proxy.start({
            id: `ssh-${nanoid(10)}`,
            profileId: profile.id,
            host: profile.host,
            port: profile.port,
            user: profile.user,
            auth: profile.auth,
            keyId: profile.keyId,
            jumpHops,
            cols: 0,
            rows: 0,
            headless: true,
        })
    } catch (error) {
        // 连接失败：仅回收本代理占用的全局弹窗槽位（误清会取消其他连接的待答挑战），
        // 并退订监听器防泄漏
        if (pendingHostKeyProxy === proxy) {
            pendingHostKey.value = null
            pendingHostKeyProxy = null
        }
        if (pendingKbdProxy === proxy) {
            pendingKbdChallenge.value = null
            pendingKbdResolver?.(null)
            pendingKbdResolver = null
            pendingKbdProxy = null
        }
        proxy.unsubscribeAll()
        connectionStates[profileId] = 'failed'
        connectionErrors[profileId] = String(error instanceof Error ? error.message : error)
        connectionJumpChains[profileId] = null
        registryVersion.value += 1
        // 用户拒绝主机指纹 / 取消凭据挑战：改抛带标记的错误（隧道重连循环据此停止自动重试；
        // 其余调用方只消费错误文本，行为不变）
        const declinedHostKey = declinedHostKeyProxy === proxy
        if (declinedHostKey) {
            declinedHostKeyProxy = null
        }
        if (declinedHostKey || userCancelled) {
            throw new HeadlessAuthDeclinedError(connectionErrors[profileId])
        }
        throw error
    }
    // 认证成功后按最后一轮「记住密码」回存；仅回收本代理占用的弹窗槽位
    if (saveable?.remember) {
        void setProfilePassword(profileId, saveable.password).catch(() => {})
    }
    if (pendingKbdProxy === proxy) {
        pendingKbdChallenge.value = null
        pendingKbdResolver?.(null)
        pendingKbdResolver = null
        pendingKbdProxy = null
    }
    headlessProxies.set(proxy.getID(), proxy)
    connectionStates[profileId] = 'connected'
    noteJumpChain(profileId, jumpHops)
    registryVersion.value += 1
    return proxy.getID()
}

function disconnectHeadless (sshId: string): void {
    const proxy = headlessProxies.get(sshId)
    headlessProxies.delete(sshId)
    if (proxy) {
        void proxy.kill()
        proxy.unsubscribeAll()
    }
}

/**
 * @description 记录档案当前连接实际使用的跳板链（建连成功后调用；直连传空）
 * @param profileId 档案 id
 * @param hops 建连时经 resolveJumpChain 解析出的跳板链
 * @returns void
 *
 * @example noteJumpChain(profile.id, jumpHops)
 *
 */
export function noteJumpChain (profileId: string, hops: JumpHop[] | undefined | null): void {
    connectionJumpChains[profileId] = (hops ?? []).map(hop =>
        hop.port === 22 ? `${hop.user}@${hop.host}` : `${hop.user}@${hop.host}:${hop.port}`)
}

registry = new SshConnectionRegistry({
    connect: connectHeadless,
    disconnect: disconnectHeadless,
})

/** 由注册表重算档案级状态镜像（任何连接集合变化后调用） */
function refreshMirror (): void {
    const config = useConfigStore()
    for (const profile of config.store.profiles) {
        if (profile.type !== 'ssh') {
            continue
        }
        if (registry.hasPaneSessions(profile.id)) {
            connectionStates[profile.id] = 'connected'
            connectionSources[profile.id] = 'pane'
        } else if (registry.headlessSshIdFor(profile.id)) {
            connectionStates[profile.id] = 'connected'
            connectionSources[profile.id] = 'background'
        } else if (registry.isConnecting(profile.id)) {
            connectionStates[profile.id] = 'connecting'
            connectionSources[profile.id] = 'background'
        } else if (connectionStates[profile.id] !== 'failed') {
            connectionStates[profile.id] = 'idle'
            connectionSources[profile.id] = null
            connectionJumpChains[profile.id] = null
        }
    }
    registryVersion.value += 1
}

/**
 * @description 登记一条终端窗格会话（TerminalPane 连接成功后调用）
 * @param profileId 档案 id
 * @param sshId 会话 id
 * @returns void
 *
 * @example registerPaneSession(profile.id, session.sshSessionId)
 *
 */
export function registerPaneSession (profileId: string, sshId: string): void {
    registry.registerPaneSession(profileId, sshId)
    refreshMirror()
}

/**
 * @description 注销一条终端窗格会话（窗格关闭/会话退出后调用）
 * @param profileId 档案 id
 * @param sshId 会话 id
 * @returns void
 *
 */
export function unregisterPaneSession (profileId: string, sshId: string): void {
    registry.unregisterPaneSession(profileId, sshId)
    refreshMirror()
}

/**
 * @description 获取档案连接（窗格会话复用优先，否则 headless 建连）；
 *              与 release 成对使用（仅 headless 连接需要）
 * @param profileId 档案 id
 * @param consumerId 消费者 id（SFTP 标签用 tabId）
 * @returns Promise<string> sshId
 *
 * @example const sshId = await acquireConnection(profileId, tabId)
 *
 */
export async function acquireConnection (profileId: string, consumerId: string): Promise<string> {
    const sshId = await registry.acquire(profileId, consumerId)
    refreshMirror()
    return sshId
}

/**
 * @description 释放消费者（SFTP 标签关闭时调用；headless 归零后宽限断开）
 * @param profileId 档案 id
 * @param consumerId 消费者 id
 * @returns void
 *
 */
export function releaseConnection (profileId: string, consumerId: string): void {
    registry.release(profileId, consumerId)
    refreshMirror()
}

/**
 * @description 获取档案的隧道连接：端口转发专用——一律使用后台 headless 连接，不复用
 *              终端窗格会话（转发生命周期与终端会话解耦：终端退出 / 失活断开不影响转发）。
 *              同一档案的隧道共用一条连接；与 releaseConnection 成对使用
 * @param profileId 档案 id
 * @param consumerId 消费者 id（隧道：tunnel:{ruleId} / tunnel:tmp:{id}）
 * @returns Promise<string> sshId
 *
 * @example const sshId = await acquireTunnelConnection(profileId, `tunnel:${rule.id}`)
 */
export async function acquireTunnelConnection (profileId: string, consumerId: string): Promise<string> {
    const sshId = await registry.acquire(profileId, consumerId, { reusePane: false })
    refreshMirror()
    return sshId
}

/**
 * @description 注册 headless 连接断开通知（隧道保活服务初始化时调用一次）
 * @param handler 回调（档案 id + 该连接上被移除登记的消费者 id）
 * @returns void
 *
 * @example onHeadlessDead((profileId, consumers) => keeper.noteConnectionDead(profileId, consumers))
 */
export function onHeadlessDead (handler: (profileId: string, consumers: string[]) => void): void {
    headlessDeadHandler = handler
}

/**
 * @description 指定连接是否仍存活（配合 registryVersion watch 使用）
 * @param profileId 档案 id
 * @param sshId 连接 id
 * @returns boolean
 *
 */
export function isConnectionAlive (profileId: string, sshId: string): boolean {
    return registry.isAlive(profileId, sshId)
}

/**
 * @description 当前全部活跃连接 id（转发 store 按连接订阅 changed 事件用）
 * @returns string[]
 *
 * @example for (const id of knownSshIds()) { ... }
 *
 */
export function knownSshIds (): string[] {
    return registry.allSshIds()
}

/**
 * @description 连接 id → 归属档案 id（隧道管理器把运行态映射回档案/规则）
 * @param sshId 连接 id
 * @returns string | null 档案 id；未知连接为 null
 *
 */
export function profileIdForSshId (sshId: string): string | null {
    return registry.profileIdForSshId(sshId)
}

/**
 * @description 应答全局主机指纹确认（HostKeyGlobalDialog 按钮 → 待确认连接的 confirm）
 * @param accepted 是否信任该主机密钥
 * @returns void
 *
 */
export function resolvePendingHostKey (accepted: boolean): void {
    pendingHostKey.value = null
    // 拒绝主机指纹：记下该代理，建连失败时据此判定为用户主动拒绝（自动重连不再重试）
    if (!accepted) {
        declinedHostKeyProxy = pendingHostKeyProxy
    }
    void pendingHostKeyProxy?.confirmHostKey(accepted).catch(() => {})
    pendingHostKeyProxy = null
}

/**
 * @description 应答全局凭据挑战（App 层 CredentialDialog 按钮 → 待应答连接的 respond）
 * @param answer 弹窗应答；null = 取消
 * @returns void
 *
 * @example resolvePendingKbd({ responses: ['hunter2'], remember: true })
 *
 */
export function resolvePendingKbd (answer: KbdAnswer | null): void {
    pendingKbdChallenge.value = null
    pendingKbdResolver?.(answer)
    pendingKbdResolver = null
    pendingKbdProxy = null
}
