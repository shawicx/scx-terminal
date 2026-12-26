import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { invoke } from '@tauri-apps/api/core'
import App from './App.vue'
import i18n from './i18n'
import { useConfigStore } from './stores/config'
import { useThemeStore } from './stores/theme'
import { syncIdlePolicy } from './services/idlePolicy'
import '../node_modules/tw-animate-css/dist/tw-animate.css'
import './assets/styles/main.css'
import './assets/styles/palette.css'

async function bootstrap (): Promise<void> {
    const app = createApp(App)
    const pinia = createPinia()

    app.use(pinia)
    app.use(i18n)

    // forward frontend errors to the Rust console (visible in `tauri dev` output);
    // 注册须早于配置加载：boot 早期异常也要能经 dev_log 进入调试日志。
    // 自定义 errorHandler 会取代 Vue 默认的 console.error：dev_log 仅在调试模式落文件，
    // release 下渲染报错若不同时打到控制台会完全不可见（表现为页面空白且无报错）
    app.config.errorHandler = (err, _instance, info) => {
        console.error(`[vue] ${info}:`, err)
        void invoke('dev_log', { message: `VUE-ERR ${info}: ${String(err)}\n${err instanceof Error ? err.stack : ''}` })
    }
    window.addEventListener('error', e => {
        void invoke('dev_log', { message: `JS-ERR ${e.message} @ ${e.filename}:${e.lineno}` })
    })
    window.addEventListener('unhandledrejection', e => {
        void invoke('dev_log', { message: `REJ ${String(e.reason)}` })
    })

    // config must be loaded before any terminal frontend is created
    const config = useConfigStore(pinia)
    await config.load()
    useThemeStore(pinia).init()

    // 调试模式（advanced.debugEnabled）：开启文件日志并随启动打开 DevTools
    if (config.store.advanced.debugEnabled) {
        void invoke('debug_set_enabled', { enabled: true })
        void invoke('debug_open_devtools')
    }

    // 失活断开策略（idle 分片）：配置加载后同步给 Rust 侧执行（设置页改动由 App.vue watch 实时同步）
    syncIdlePolicy(config.store.idle)

    app.mount('#app')
}

void bootstrap()
