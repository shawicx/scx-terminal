<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { watch } from 'vue'
import { useI18n } from 'vue-i18n'
import TitleBar from '@/components/titlebar/TitleBar.vue'
import TabStrip from '@/components/titlebar/TabStrip.vue'
import TerminalTabContent from '@/components/terminal/TerminalTabContent.vue'
import SettingsView from '@/components/settings/SettingsView.vue'
import SftpTabContent from '@/components/sftp/SftpTabContent.vue'
import ForwardingTabContent from '@/components/forwarding/ForwardingTabContent.vue'
import StartPageContent from '@/components/start/StartPageContent.vue'
import HostKeyDialog from '@/components/terminal/HostKeyDialog.vue'
import CredentialDialog from '@/components/terminal/CredentialDialog.vue'
import TransferPopover from '@/components/sftp/TransferPopover.vue'
import MessageHost from '@/components/ui/MessageHost.vue'
import CommandPalette from '@/components/palette/CommandPalette.vue'
import QuickCommandPalette from '@/components/palette/QuickCommandPalette.vue'
import WorkflowPalette from '@/components/palette/WorkflowPalette.vue'
import TabSwitcher from '@/components/titlebar/TabSwitcher.vue'
import { useTabsStore } from '@/stores/tabs'
import { useConfigStore } from '@/stores/config'
import { useTransfersStore } from '@/stores/transfers'
import { useForwardingStore } from '@/stores/forwarding'
import { useMonitorStore } from '@/stores/monitor'
import { useCommands } from '@/services/commands'
import { visibleWorkflows } from '@/lib/builtinWorkflows'
import { initMonitorEvents } from '@/services/monitor'
import { hotkeys } from '@/services/hotkeysSingleton'
import { pendingHostKey, resolvePendingHostKey, pendingKbdChallenge, resolvePendingKbd } from '@/services/sshConnections'
import { setBackgroundFit, setBackgroundImageFile } from '@/services/backgroundImage'
import { applyCustomCss } from '@/lib/customCss'
import { startupAutoCheck } from '@/services/updater'
import { initTabSessionSync, loadTabSession } from '@/services/tabSession'
import { syncIdlePolicy } from '@/services/idlePolicy'
import { initTunnels } from '@/services/tunnels'

const store = useTabsStore()
const config = useConfigStore()
const transfersStore = useTransfersStore()
const forwardingStore = useForwardingStore()
const monitorStore = useMonitorStore()
const { registerDefaults, registerProfileCommands, registerQuickCommandCommands, registerWorkflowCommands, bindHotkeys } = useCommands()
const { locale } = useI18n()

// 快照同步 watch 必须在 setup 同步流创建（WKWebView 下异步创建不触发，见 config store 注释先例）
initTabSessionSync(store, config)

function isEditableTarget (target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) {
        return false
    }
    return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' ||
        target.isContentEditable
}

let autoCheckTimer = 0

function onKeydown (event: KeyboardEvent): void {
    if (!isEditableTarget(event.target)) {
        hotkeys.pushKeyEvent('keydown', event)
    }
}

function onKeyup (event: KeyboardEvent): void {
    if (!isEditableTarget(event.target)) {
        hotkeys.pushKeyEvent('keyup', event)
    }
}

onMounted(() => {
    // 恢复持久化分组的标签；无恢复内容时回到连接中心起始页
    void (async () => {
        const snapshot = await loadTabSession()
        if (!store.restoreSession(snapshot) && store.tabs.length === 0) {
            store.openStartTab()
        }
    })()

    registerDefaults()
    registerProfileCommands(config.store.profiles)
    registerQuickCommandCommands(config.store.quickCommands)
    registerWorkflowCommands(visibleWorkflows(config.store))
    bindHotkeys()
    void transfersStore.init()
    void forwardingStore.init()
    // 隧道保活：转发运行态对账 + 隧道连接断线自动重连（全局常驻，不依赖隧道管理器标签是否打开）
    void initTunnels()
    void monitorStore.init()
    void initMonitorEvents()

    document.addEventListener('keydown', onKeydown)
    document.addEventListener('keyup', onKeyup)

    // 终端背景图：config 已在 main.ts bootstrap 先行加载，此处直接应用
    void setBackgroundImageFile(config.store.appearance.backgroundImage)
    setBackgroundFit(config.store.appearance.backgroundFit)

    // 自定义 CSS：启动恢复 + 修改即时生效（外观设置实时预览）
    applyCustomCss(config.store.appearance.customCss)

    // 自动更新（advanced.updateAutoCheck）：启动数秒后静默检查，避免抢启动网络
    autoCheckTimer = window.setTimeout(() => void startupAutoCheck(), 5000)
})

onBeforeUnmount(() => {
    window.clearTimeout(autoCheckTimer)
    document.removeEventListener('keydown', onKeydown)
    document.removeEventListener('keyup', onKeyup)
})

// 自定义 CSS 修改即时生效
watch(() => config.store.appearance.customCss, css => applyCustomCss(css))

// 失活断开策略修改实时同步给 Rust 侧（开关关闭后已排队的失活断开随即失效）
watch(() => config.store.idle, idle => syncIdlePolicy(idle), { deep: true })

onBeforeUnmount(() => {
    document.removeEventListener('keydown', onKeydown)
    document.removeEventListener('keyup', onKeyup)
})

// 档案增删改后同步命令面板里的"按档案新建标签"命令
watch(() => config.store.profiles, profiles => {
    registerProfileCommands(profiles)
}, { deep: true })

// 快捷命令增删改后同步命令面板里的对应条目
watch(() => config.store.quickCommands, quickCommands => {
    registerQuickCommandCommands(quickCommands)
}, { deep: true })

// 工作流增删改后同步命令面板里的对应条目
watch(() => [config.store.workflows, config.store.workflowCtl], () => {
    registerWorkflowCommands(visibleWorkflows(config.store))
}, { deep: true })

// 标签栏位置（bottom 时标题栏不再内嵌标签条，由下方独立标签条接管）
const tabBarBottom = computed(() => config.store.appearance.tabBarPosition === 'bottom')

// follow the configured UI language ('auto' follows the OS)
watch(() => config.store.appearance.language, language => {
    if (language === 'zh-CN' || language === 'en') {
        locale.value = language
    } else {
        locale.value = navigator.language.startsWith('zh') ? 'zh-CN' : 'en'
    }
}, { immediate: true })

// 终端背景图：文件变更重载（读 app-data bytes 转 blob URL）；填充方式纯 CSS 变量写入
watch(() => config.store.appearance.backgroundImage, fileName => {
    void setBackgroundImageFile(fileName)
})

watch(() => config.store.appearance.backgroundFit, fit => {
    setBackgroundFit(fit)
})

// 界面随终端字号缩放（UI 正文基准 13px，故除以 13 使正文与终端字号一致）：
// 写入全局 CSS 变量，非终端标签页据此缩放；终端窗格（xterm 自管字号）与标题栏不受影响
watch(() => config.store.terminal.fontSize, size => {
    document.documentElement.style.setProperty('--ui-zoom', String(size / 13))
}, { immediate: true })
</script>

<template>
    <div class="app-shell">
        <TitleBar />
        <div class="tab-content">
            <div
                v-for="tab in store.tabs"
                :key="tab.id"
                v-show="tab.id === store.activeId"
                class="tab-pane"
                :class="tab.type !== 'terminal' ? 'tab-pane--ui-scaled' : null"
            >
                <TerminalTabContent
                    v-if="tab.type === 'terminal'"
                    :tab-id="tab.id"
                    :tab-active="tab.id === store.activeId"
                    :profile-id="tab.profileId"
                />
                <SftpTabContent
                    v-else-if="tab.type === 'sftp'"
                    :tab-id="tab.id"
                    :profile-id="tab.profileId!"
                />
                <ForwardingTabContent
                    v-else-if="tab.type === 'forwarding'"
                    :tab-id="tab.id"
                />
                <SettingsView v-else-if="tab.type === 'settings'" :initial-page="tab.initialPage" />
                <StartPageContent v-else-if="tab.type === 'start'" :tab-id="tab.id" :tab-active="tab.id === store.activeId" />
            </div>
        </div>
        <TabStrip v-if="tabBarBottom" position="bottom" />
        <CommandPalette />
        <QuickCommandPalette />
        <WorkflowPalette />
        <TabSwitcher />
        <TransferPopover />
        <MessageHost />
        <HostKeyDialog
            v-if="pendingHostKey"
            :challenge="pendingHostKey"
            @accept="resolvePendingHostKey(true)"
            @reject="resolvePendingHostKey(false)"
        />
        <CredentialDialog
            v-if="pendingKbdChallenge"
            :challenge="pendingKbdChallenge"
            @submit="(responses: string[], remember: boolean) => resolvePendingKbd({ responses, remember })"
            @cancel="resolvePendingKbd(null)"
        />
    </div>
</template>

<style scoped>
.app-shell {
    height: 100vh;
    display: flex;
    flex-direction: column;
    animation: 0.5s ease-out fadeIn;
}

.tab-content {
    flex: 1;
    min-height: 0;
    position: relative;
}

.tab-pane {
    position: absolute;
    inset: 0;
}

/* 非终端标签页（设置/连接中心/SFTP/隧道）随终端字号整体缩放。
   用 transform:scale 而非 zoom：zoom 的百分比解析语义各引擎不一（Chromium 新规范在
   缩放坐标系内解析、WebKit 旧实现按父坐标解析后放大），transform 的布局计算与引擎无关；
   布局盒缩小为 1/zoom、内容在小盒内排版后整体放大 zoom 倍，可视尺寸仍占满标签区 */
.tab-pane--ui-scaled {
    width: calc(100% / var(--ui-zoom, 1));
    height: calc(100% / var(--ui-zoom, 1));
    transform: scale(var(--ui-zoom, 1));
    transform-origin: top left;
}

@keyframes fadeIn {
    from {
        opacity: 0;
    }
    to {
        opacity: 1;
    }
}
</style>
