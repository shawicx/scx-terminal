<!--
  @description 隧道管理器标签页（对标 Termius Port Forwarding 屏）：运行中的隧道总览
              （跨连接，一键停止）+ 按档案分组的规则库（启停/编辑/删除/autoStart）。
              转发一律跑在档案的独立后台隧道连接上（services/tunnels.ts：不复用终端窗格
              连接，终端会话断开不影响转发；隧道连接断开后自动重连，重连中的规则显示状态）。
-->
<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, ChevronRight, Pencil, Play, Plus, Square, Trash2 } from 'lucide-vue-next'
import Button from '@/components/ui/Button.vue'
import Dialog from '@/components/ui/Dialog.vue'
import Switch from '@/components/ui/Switch.vue'
import ForwardRuleFormDialog from '@/components/forwarding/ForwardRuleFormDialog.vue'
import { describeForward, type ForwardState, type PortForwarding } from '@/lib/portForwarding'
import { profileIdForSshId } from '@/services/sshConnections'
import { abandonRuleTunnel, isRuleReconnecting, reconnectingProfiles, startRuleTunnel, stopTunnel } from '@/services/tunnels'
import { useConfigStore, type SshProfile } from '@/stores/config'
import { useForwardingStore } from '@/stores/forwarding'
import { useTabsStore } from '@/stores/tabs'

const props = defineProps<{
    tabId: string
}>()

const { t } = useI18n()
const tabsStore = useTabsStore()
const config = useConfigStore()
const forwardingStore = useForwardingStore()

// 标题在 setup 同步设置（避免闪空标题；标签 store 的 title 即展示名）
tabsStore.setTitle(props.tabId, t('forward.tabTitle'))

const error = ref('')

// ---- 运行态 → 档案/规则 映射 ----
const profileOf = (state: ForwardState): SshProfile | undefined => {
    const bySsh = profileIdForSshId(state.sshId)
    if (bySsh) {
        const profile = config.store.profiles.find((p): p is SshProfile => p.id === bySsh && p.type === 'ssh')
        if (profile) {
            return profile
        }
    }
    // 连接已注销（窗格关闭/headless 释放）时按规则归属回查档案，运行态才不至于显示「未知主机」
    if (state.ruleId) {
        return config.store.profiles.find((p): p is SshProfile =>
            p.type === 'ssh' && (p.forwardings?.some(rule => rule.id === state.ruleId) ?? false))
    }
    return undefined
}

/** 运行中（active）与失败（failed，含 autoStart 失败）的隧道总览 */
const runningStates = computed(() =>
    forwardingStore.states.filter(state => state.status === 'active' || state.status === 'failed'))

/**
 * @description 规则的运行态匹配（同档案连接上、同规则 id 的最新条目）
 * @param profile 归属档案
 * @param rule 规则
 * @returns ForwardState | undefined
 *
 */
function stateForRule (profile: SshProfile, rule: PortForwarding): ForwardState | undefined {
    return forwardingStore.states.find(state =>
        state.ruleId === rule.id && profileOf(state)?.id === profile.id)
}

// ---- 规则库：按档案分组（可折叠） ----
const profiles = computed<SshProfile[]>(() =>
    config.store.profiles.filter((p): p is SshProfile => p.type === 'ssh' && (p.forwardings?.length ?? 0) > 0))
const collapsed = ref(new Set<string>())

function toggleGroup (profileId: string): void {
    if (collapsed.value.has(profileId)) {
        collapsed.value.delete(profileId)
    } else {
        collapsed.value.add(profileId)
    }
}

// ---- 启停（隧道跑在档案的独立后台连接上；连接断开后由隧道保活服务自动重连） ----

/**
 * @description 启动一条档案规则：清同规则残条目 → 在档案的隧道连接上启动
 * @param profile 归属档案
 * @param rule 规则
 * @returns Promise<void>
 *
 */
async function startRule (profile: SshProfile, rule: PortForwarding): Promise<void> {
    error.value = ''
    try {
        await startRuleTunnel(profile, rule)
    } catch (e) {
        error.value = String(e instanceof Error ? e.message : e)
    }
}

/**
 * @description 规则行展示状态：运行中 / 重连中（隧道连接断开后等待恢复）/ 未运行
 * @param profile 归属档案
 * @param rule 规则
 * @returns 'active' | 'reconnecting' | 'stopped'
 *
 * @example ruleStatus(profile, rule) // 'reconnecting'
 */
function ruleStatus (profile: SshProfile, rule: PortForwarding): 'active' | 'reconnecting' | 'stopped' {
    if (stateForRule(profile, rule)?.status === 'active') {
        return 'active'
    }
    return isRuleReconnecting(rule.id) ? 'reconnecting' : 'stopped'
}

/**
 * @description 停止一条规则：运行中直接停；等待重连（无运行态）则放弃重连
 * @param profile 归属档案
 * @param rule 规则
 * @returns Promise<void>
 *
 */
async function stopRule (profile: SshProfile, rule: PortForwarding): Promise<void> {
    const state = stateForRule(profile, rule)
    if (state) {
        try {
            await stopTunnel(state)
        } catch {
            // 已随后端清理：忽略，快照事件会同步
        }
    }
    abandonRuleTunnel(rule.id)
}

/**
 * @description 停止运行总览中的一条隧道（规则启动的与临时转发同路径；连接消费者由快照对账释放）
 * @param state 运行态
 * @returns Promise<void>
 *
 */
async function stopState (state: ForwardState): Promise<void> {
    try {
        await stopTunnel(state)
    } catch {
        // 忽略：快照事件会同步
    }
}

// ---- 规则编辑（共享表单；直改档案对象，config store watch 持久化） ----
const sshProfiles = computed(() => config.store.profiles.filter((p): p is SshProfile => p.type === 'ssh'))
/** 弹窗内的归属主机选项（添加规则时在表单顶部选择） */
const hostOptions = computed(() => sshProfiles.value.map(p => ({ value: p.id, label: p.name })))

const formOpen = ref(false)
const editingRule = ref<PortForwarding | null>(null)
const editingProfile = ref<SshProfile | null>(null)
const formTitle = computed(() => editingRule.value ? t('forward.editRule') : t('forward.addRule'))

function openAdd (): void {
    if (sshProfiles.value.length === 0) {
        return
    }
    editingRule.value = null
    editingProfile.value = null
    formOpen.value = true
}

function openEdit (profile: SshProfile, rule: PortForwarding): void {
    editingRule.value = rule
    editingProfile.value = profile
    formOpen.value = true
}

/**
 * @description 提交规则表单：按弹窗选择的归属主机（或编辑中的档案）写回 forwardings
 *              （新增或原位替换）
 * @param rule 归一化后的规则
 * @param hostId 弹窗选择的归属主机 id（添加模式）
 * @returns void
 *
 */
function onFormSubmit (rule: PortForwarding, hostId?: string): void {
    const profile = editingProfile.value
        ?? sshProfiles.value.find(p => p.id === hostId)
    if (!profile) {
        return
    }
    const next = [...(profile.forwardings ?? [])]
    const index = next.findIndex(entry => entry.id === rule.id)
    if (index === -1) {
        next.push(rule)
    } else {
        next.splice(index, 1, rule)
    }
    profile.forwardings = next
}

/**
 * @description 切换规则 autoStart（行内开关直改）
 * @param profile 归属档案
 * @param rule 规则
 * @param value 新值
 * @returns void
 *
 */
function toggleAutoStart (profile: SshProfile, rule: PortForwarding, value: boolean): void {
    const next = [...(profile.forwardings ?? [])]
    const index = next.findIndex(entry => entry.id === rule.id)
    if (index !== -1) {
        next.splice(index, 1, { ...rule, autoStart: value })
        profile.forwardings = next
    }
}

// ---- 删除确认 ----
const confirming = ref<{ profile: SshProfile, rule: PortForwarding } | null>(null)

function removeRule (): void {
    const target = confirming.value
    if (!target) {
        return
    }
    target.profile.forwardings = (target.profile.forwardings ?? []).filter(entry => entry.id !== target.rule.id)
    confirming.value = null
}
</script>

<template>
    <div class="forwarding-tab">
        <!-- 页头不重复标签标题（窄窗口下与标签同名标题垂直相邻会被看成文字换行）；
             添加规则的主机选择在弹窗内 -->
        <header v-if="sshProfiles.length > 0" class="forwarding-header">
            <Button variant="outline" size="sm" @click="openAdd">
                <Plus :size="13" />
                {{ t('forward.addRule') }}
            </Button>
        </header>

        <p v-if="error" class="forwarding-error">{{ error }}</p>

        <div class="forwarding-body">
            <section v-if="runningStates.length > 0" class="forwarding-section">
                <h3 class="section-title">{{ t('forward.runningSection') }} ({{ runningStates.length }})</h3>
                <div class="section-card">
                    <div v-for="state in runningStates" :key="state.id" class="row">
                        <span class="row-badge" :class="state.kind">{{ state.kind === 'local' ? 'L' : state.kind === 'remote' ? 'R' : 'D' }}</span>
                        <div class="row-main">
                            <span class="row-profile">{{ profileOf(state)?.name ?? t('forward.unknownProfile') }}</span>
                            <span class="row-desc">{{ describeForward(state) }}</span>
                            <span v-if="state.status === 'failed'" class="row-failed" :title="state.error ?? ''">
                                {{ t('forward.failed') }}: {{ state.error ?? '' }}
                            </span>
                        </div>
                        <span class="row-status" :class="state.status">
                            {{ state.status === 'active' ? t('forward.statusActive') : t('forward.failed') }}
                        </span>
                        <Button variant="ghost" size="icon" class="h-6 w-6" :title="t('forward.stop')" @click="void stopState(state)">
                            <Square :size="12" />
                        </Button>
                    </div>
                </div>
            </section>

            <section class="forwarding-section">
                <h3 class="section-title">{{ t('forward.rulesSection') }}</h3>
                <p v-if="profiles.length === 0" class="empty-hint">
                    {{ sshProfiles.length === 0 ? t('forward.noSshProfiles') : t('forward.noRules') }}
                </p>
                <div v-for="profile in profiles" :key="profile.id" class="section-card">
                    <button class="group-header" @click="toggleGroup(profile.id)">
                        <ChevronRight v-if="collapsed.has(profile.id)" :size="13" />
                        <ChevronDown v-else :size="13" />
                        <span class="group-name">{{ profile.name }}</span>
                        <span class="group-count">{{ profile.forwardings?.length ?? 0 }}</span>
                    </button>
                    <template v-if="!collapsed.has(profile.id)">
                        <div v-for="rule in profile.forwardings" :key="rule.id" class="row">
                            <span class="row-badge" :class="rule.type">{{ rule.type === 'local' ? 'L' : rule.type === 'remote' ? 'R' : 'D' }}</span>
                            <div class="row-main">
                                <span class="row-desc">{{ describeForward(rule) }}</span>
                                <span v-if="stateForRule(profile, rule)?.status === 'failed'" class="row-failed" :title="stateForRule(profile, rule)?.error ?? ''">
                                    {{ t('forward.failed') }}
                                </span>
                            </div>
                            <span
                                class="row-status"
                                :class="{
                                    active: ruleStatus(profile, rule) === 'active',
                                    reconnecting: ruleStatus(profile, rule) === 'reconnecting',
                                }"
                                :title="ruleStatus(profile, rule) === 'active'
                                    ? describeForward(stateForRule(profile, rule)!)
                                    : ruleStatus(profile, rule) === 'reconnecting'
                                        ? t('forward.reconnectingAttempt', { attempt: reconnectingProfiles[profile.id] ?? 0 })
                                        : ''"
                            >
                                {{ ruleStatus(profile, rule) === 'active'
                                    ? t('forward.statusActive')
                                    : ruleStatus(profile, rule) === 'reconnecting' ? t('forward.statusReconnecting') : t('forward.statusStopped') }}
                            </span>
                            <Switch
                                :model-value="rule.autoStart"
                                :title="t('forward.autoStart')"
                                @update:model-value="value => toggleAutoStart(profile, rule, value)"
                            />
                            <Button
                                v-if="ruleStatus(profile, rule) !== 'stopped'"
                                variant="ghost" size="icon" class="h-6 w-6" :title="t('forward.stop')"
                                @click="void stopRule(profile, rule)"
                            >
                                <Square :size="12" />
                            </Button>
                            <Button
                                v-else
                                variant="ghost" size="icon" class="h-6 w-6" :title="t('forward.start')"
                                @click="void startRule(profile, rule)"
                            >
                                <Play :size="12" />
                            </Button>
                            <Button variant="ghost" size="icon" class="h-6 w-6" :title="t('forward.editRule')" @click="openEdit(profile, rule)">
                                <Pencil :size="12" />
                            </Button>
                            <Button variant="ghost" size="icon" class="h-6 w-6" :title="t('settings.profileDelete')" @click="confirming = { profile, rule }">
                                <Trash2 :size="12" />
                            </Button>
                        </div>
                    </template>
                </div>
            </section>
        </div>

        <ForwardRuleFormDialog
            v-model:open="formOpen"
            :editing="editingRule"
            :host-options="editingRule ? undefined : hostOptions"
            :host-label="editingRule ? editingProfile?.name : undefined"
            :title="formTitle"
            @submit="(rule, hostId) => onFormSubmit(rule, hostId)"
        />

        <Dialog v-if="confirming" :title="t('forward.deleteRuleConfirm')" :width="360" @cancel="confirming = null">
            <p class="confirm-text">{{ describeForward(confirming.rule) }}</p>
            <template #footer>
                <Button variant="outline" size="sm" @click="confirming = null">{{ t('forward.cancel') }}</Button>
                <Button variant="destructive" size="sm" @click="removeRule">{{ t('settings.profileDelete') }}</Button>
            </template>
        </Dialog>
    </div>
</template>

<script lang="ts">
export default { name: 'ForwardingTabContent' }
</script>

<style scoped src="./ForwardingTabContent.css"></style>
