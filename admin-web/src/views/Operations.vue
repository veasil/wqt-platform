<template>
  <section class="ops-page" aria-labelledby="operations-title">
    <header class="ops-header">
      <div>
        <p class="eyebrow">平台运行状态</p>
        <h1 id="operations-title">运维面板</h1>
        <p class="subtitle">只读巡检摘要 · 香港生产与杭州探测</p>
      </div>
      <div class="toolbar" aria-label="面板控制">
        <el-radio-group v-model="windowKey" size="small" @change="loadData">
          <el-radio-button label="1h">近 1 小时</el-radio-button>
          <el-radio-button label="24h">近 24 小时</el-radio-button>
          <el-radio-button label="7d">近 7 天</el-radio-button>
        </el-radio-group>
        <el-switch v-model="autoRefresh" inline-prompt active-text="自动" inactive-text="手动" aria-label="自动刷新" @change="setTimer" />
        <el-button :loading="loading" plain @click="loadData">{{ loading ? '读取中' : '刷新' }}</el-button>
      </div>
    </header>

    <el-alert v-if="error" class="state-alert" type="error" :title="error" :closable="false" show-icon>
      <template #default>请确认巡检摘要可用后重试；本页不会用缺失数据推断健康状态。</template>
    </el-alert>
    <el-alert v-else-if="snapshot && snapshot.stale" class="state-alert" type="warning" title="摘要已过期" :closable="false" show-icon>
      生成时间超过允许范围，以下状态均按未知处理。
    </el-alert>

    <div v-if="loading && !snapshot" class="empty-state"><el-icon class="is-loading"><Loading /></el-icon><span>正在读取最新巡检摘要…</span></div>
    <div v-else-if="!snapshot && !error" class="empty-state"><el-icon><WarningFilled /></el-icon><span>暂无巡检摘要，无法判断平台状态。</span></div>
    <template v-else-if="snapshot">
      <div class="meta-row">
        <span>窗口：{{ windowLabel }}</span>
        <span>摘要时间：{{ formatTime(snapshot.generatedAt) }}</span>
        <span :class="['freshness', snapshot.stale ? 'bad' : 'good']"><i />{{ snapshot.stale ? '摘要过期' : '摘要在时效内' }}</span>
        <span class="muted">数据时间 UTC+8</span>
      </div>

      <section class="section-block" aria-labelledby="availability-title">
        <div class="section-heading"><div><p class="eyebrow">服务巡检</p><h2 id="availability-title">网站可用率与响应</h2></div><span class="section-note">每 5 分钟采样 · 成功周期 P95</span></div>
        <div class="site-grid">
          <button v-for="site in sites" :key="site.id" :class="['site-card', {selected: selectedSite === site.id}]" type="button" @click="selectedSite = site.id">
            <span class="site-top"><span class="site-name">{{ siteName(site.id) }}</span><span :class="['status-dot', statusClass(site)]" /> </span>
            <strong>{{ displayPercent(site.availability) }}</strong>
            <span class="metric-caption">可用率 · {{ site.observed || 0 }}/{{ site.expected || 0 }} 次采样 · 覆盖 {{ displayPercent(site.coverage) }}</span>
            <span class="site-detail"><span>{{ displayMs(site.p95Ms) }}</span><span>{{ site.stale ? '数据过期' : statusText(site) }}</span></span>
          </button>
        </div>
        <div class="chart-panel">
          <div class="chart-heading"><div><h3>{{ siteName(activeSite?.id) }} · 分段趋势</h3><p>空白段表示未采样，不代表成功或故障</p></div><div class="legend"><span><i class="legend-line" />可用率</span><span><i class="legend-point" />P95 · 最高 {{ peak }} ms</span></div></div>
          <div v-if="!activeSite || !activeSite.buckets?.some(b => b.availability != null)" class="chart-empty">该窗口没有可绘制的有效采样。</div>
          <svg v-else class="trend-chart" viewBox="0 0 760 250" role="img" :aria-label="`${siteName(activeSite.id)}可用率趋势图`">
            <g class="grid-lines"><line v-for="tick in [0,25,50,75,100]" :key="tick" x1="42" :y1="chartY(tick)" x2="744" :y2="chartY(tick)" /><text v-for="tick in [0,25,50,75,100]" :key="`label-${tick}`" :x="40" :y="chartY(tick)+4" text-anchor="end">{{ tick }}%</text></g>
            <rect v-for="point in chartPoints.filter(p => p.ms != null)" :key="'latency-'+point.key" :x="point.x-6" :y="215-160*point.ms/peak" width="12" :height="160*point.ms/peak" rx="3" fill="#b4dcd4"><title>{{ point.time }} · P95 {{ point.ms }} ms</title></rect>
            <polyline v-for="(segment, index) in chartSegments" :key="`segment-${index}`" class="trend-line" :points="segment" />
            <g v-for="point in chartPoints" :key="point.key"><circle class="trend-point" :cx="point.x" :cy="point.y" r="4"><title>{{ point.time }} · {{ displayPercent(point.value) }}</title></circle></g>
            <text class="axis-label" x="44" y="242">{{ chartStart }}</text><text class="axis-label" x="744" y="242" text-anchor="end">{{ chartEnd }}</text>
          </svg>
        </div>
      </section>

      <section class="section-block" aria-labelledby="resources-title">
        <div class="section-heading"><div><p class="eyebrow">基础设施</p><h2 id="resources-title">服务器资源</h2></div><span class="section-note">最近一次探测 · 超过 6 分钟视为过期</span></div>
        <div class="server-grid">
          <article v-for="server in servers" :key="server.id" class="server-card">
            <div class="server-header"><h3>{{ serverName(server.id) }}</h3><span :class="['status-pill', statusClass(server)]">{{ server.stale ? '数据过期' : server.healthy === true ? '探测正常' : server.healthy === false ? '探测异常' : '未知' }}</span></div>
            <div class="resource-list"><ResourceBar label="CPU" :value="server.cpuPct" /><ResourceBar label="内存" :value="server.memoryPct" /><ResourceBar label="磁盘" :value="server.diskPct" /></div>
            <div class="server-foot"><span>剩余磁盘 {{ displayMb(server.diskFreeMb) }}</span><span>剩余内存 {{ displayMb(server.memoryFreeMb) }}</span></div>
            <div class="server-time">探测：{{ formatTime(server.time) }}</div>
          </article>
        </div>
      </section>

      <section class="section-block compact-section" aria-labelledby="lifecycle-title">
        <div class="section-heading"><div><p class="eyebrow">恢复与期限</p><h2 id="lifecycle-title">备份与证书</h2></div></div>
        <div class="lifecycle-grid"><article class="lifecycle-item"><span>最近备份</span><em v-if="snapshot.backup?.at && snapshot.now - snapshot.backup.at > 86400">已超过 24 小时</em><strong>{{ formatTime(snapshot.backup?.at) }}</strong><small>{{ snapshot.backup?.bytes ? formatBytes(snapshot.backup.bytes) : '大小未知' }}</small><em v-if="!snapshot.backup?.at">未知，不能视为已备份</em></article><article class="lifecycle-item"><span>证书到期</span><strong>{{ formatTime(snapshot.certificateExpiresAt) }}</strong><small :class="expiryClass(snapshot.certificateExpiresAt)">{{ expiryText(snapshot.certificateExpiresAt) }}</small><em v-if="!snapshot.certificateExpiresAt">未知，不能视为有效</em></article><article v-for="server in servers" :key="`expiry-${server.id}`" class="lifecycle-item"><span>{{ serverName(server.id) }} · 主机到期</span><strong>{{ formatTime(server.expiresAt) }}</strong><small :class="expiryClass(server.expiresAt)">{{ expiryText(server.expiresAt) }}</small><em v-if="!server.expiresAt">未知，不能视为有效</em></article></div>
      </section>
    </template>
  </section>
</template>

<script setup>
import { computed, h, onBeforeUnmount, onMounted, ref } from 'vue'
import { Loading, WarningFilled } from '@element-plus/icons-vue'
import api from '../api'

const ResourceBar = (props) => h('div', { class: 'resource-row' }, [h('span', props.label), h('div', { class: 'resource-track' }, [h('i', { style: { width: `${Math.max(0, Math.min(100, Number(props.value) || 0))}%` } })]), h('b', props.value == null ? '未知' : `${Number(props.value).toFixed(1)}%`)])
const windowKey = ref('24h'), autoRefresh = ref(true), loading = ref(false), error = ref(''), snapshot = ref(null), selectedSite = ref('brand')
let timer
const siteLabels = { brand: '官网', scoring: '计分服务', admin: '管理后台' }
const windowLabels = { '1h': '近 1 小时', '24h': '近 24 小时', '7d': '近 7 天' }
function rows(key) {
  const data = snapshot.value
  return data?.[key]?.map(row => data.stale ? { ...row, stale: true } : row) || []
}
const sites = computed(() => rows('sites'))
const servers = computed(() => rows('servers'))
const activeSite = computed(() => sites.value.find(s => s.id === selectedSite.value) || sites.value[0])
const windowLabel = computed(() => windowLabels[windowKey.value])
const chartPoints = computed(() => { const buckets = activeSite.value?.buckets || []; const valid = buckets.filter(b => b.availability != null); if (!valid.length) return []; const max = Math.max(1, buckets.length - 1); return valid.map(b => ({ key: b.at, ms: b.p95Ms, x: 44 + (buckets.indexOf(b) / max) * 700, y: chartY(b.availability), value: b.availability, time: formatTime(b.at) })) })
const peak = computed(() => Math.max(1, ...chartPoints.value.map(p => p.ms || 0)))
const chartSegments = computed(() => { const buckets = activeSite.value?.buckets || []; const max = Math.max(1, buckets.length - 1); const segments = []; let current = []; buckets.forEach((bucket, index) => { if (bucket.availability == null) { if (current.length) segments.push(current.join(' ')); current = []; return } current.push(`${44 + (index / max) * 700},${chartY(bucket.availability)}`) }); if (current.length) segments.push(current.join(' ')); return segments })
const chartStart = computed(() => formatTime(activeSite.value?.buckets?.[0]?.at, true)), chartEnd = computed(() => formatTime(activeSite.value?.buckets?.at(-1)?.at, true))
function chartY(value) { return 215 - (Number(value) / 100) * 190 }
function siteName(id) { return siteLabels[id] || '未知服务' }
function serverName(id) { return id === 'origin' ? '香港生产' : id === 'probe' ? '杭州探测' : '未知节点' }
function statusClass(row) { return row?.stale ? 'unknown' : row?.healthy === false || row?.ok === false ? 'bad' : row?.healthy === true || row?.ok === true ? 'good' : 'unknown' }
function statusText(row) { return row?.availability == null ? '状态未知' : row.ok ? '最近正常' : '最近异常' }
function displayPercent(value) { return value == null ? '未知' : `${Number(value).toFixed(2)}%` }
function displayMs(value) { return value == null ? '响应未知' : `P95 ${Math.round(value)} ms` }
function displayMb(value) { return value == null ? '未知' : `${Math.round(value).toLocaleString('zh-CN')} MB` }
function formatBytes(value) { if (!value) return '大小未知'; const units = ['B', 'KB', 'MB', 'GB']; let n = Number(value), i = 0; while (n >= 1024 && i < units.length - 1) { n /= 1024; i++ } return `${n.toFixed(i ? 1 : 0)} ${units[i]}` }
function formatTime(value, short = false) { if (value == null) return '未知'; const date = new Date(Number(value) * 1000); if (Number.isNaN(date.valueOf())) return '未知'; return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(short ? { year: undefined } : { year: 'numeric' }) }).format(date) }
function expiryText(value) { if (value == null || !snapshot.value?.now) return '期限未知'; const days = Math.ceil((Number(value) - Number(snapshot.value.now)) / 86400); return days < 0 ? `已过期 ${Math.abs(days)} 天` : days === 0 ? '今日到期' : `${days} 天后到期` }
function expiryClass(value) { if (value == null || !snapshot.value?.now) return 'unknown-text'; return Number(value) <= Number(snapshot.value.now) ? 'bad-text' : Number(value) - Number(snapshot.value.now) < 30 * 86400 ? 'warn-text' : 'good-text' }
let sequence = 0
async function loadData() {
  const request = ++sequence
  if (snapshot.value?.window !== windowKey.value) snapshot.value = null
  loading.value = true
  error.value = ''
  try {
    const { data } = await api.get('/api/admin/operations', { params: { window: windowKey.value } })
    if (request === sequence) snapshot.value = data
  } catch (e) {
    if (request !== sequence) return
    snapshot.value = null
    error.value = e.response?.status === 503 ? '巡检摘要暂不可用' : '读取运维摘要失败，请稍后重试'
  } finally {
    if (request === sequence) loading.value = false
  }
}
function setTimer() { clearInterval(timer); timer = autoRefresh.value ? setInterval(loadData, 60000) : undefined }
onMounted(() => { loadData(); setTimer() }); onBeforeUnmount(() => clearInterval(timer))
</script>

<style scoped>
.ops-page{max-width:1440px;margin:0 auto;color:#20332f}.ops-header{display:flex;justify-content:space-between;gap:24px;align-items:flex-end;margin-bottom:20px}.eyebrow{margin:0 0 6px;color:#397b6c;font-size:11px;font-weight:700;letter-spacing:.14em}.ops-header h1{margin:0;font-size:28px;letter-spacing:-.03em}.subtitle{margin:7px 0 0;color:#75837f;font-size:13px}.toolbar{margin:0;justify-content:flex-end}.state-alert{margin-bottom:16px}.meta-row{display:flex;gap:18px;align-items:center;flex-wrap:wrap;color:#64746f;font-size:12px;margin:18px 0}.muted{color:#9aa8a4}.freshness{display:inline-flex;align-items:center;gap:6px}.freshness i,.status-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#9aa8a4}.good i,.status-dot.good{background:#2f8b70}.bad i,.status-dot.bad{background:#c65d4c}.unknown i,.status-dot.unknown{background:#d49a3a}.section-block{margin:28px 0}.section-heading{display:flex;justify-content:space-between;align-items:end;margin-bottom:12px}.section-heading h2{margin:0;font-size:18px}.section-note{color:#8b9995;font-size:12px}.site-grid,.server-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.site-card{appearance:none;text-align:left;background:#fff;border:1px solid #e3ebe7;border-radius:10px;padding:17px;cursor:pointer;color:inherit;box-shadow:0 2px 8px #18382b08}.site-card:hover,.site-card.selected{border-color:#62a493;box-shadow:0 0 0 2px #62a49322}.site-top,.site-detail{display:flex;justify-content:space-between;align-items:center}.site-name{font-weight:600}.site-card strong{display:block;font-size:30px;margin:14px 0 3px;letter-spacing:-.04em}.metric-caption,.site-detail{font-size:12px;color:#7c8c87}.site-detail{margin-top:14px;padding-top:11px;border-top:1px solid #edf1ef}.site-detail span:first-child{color:#344c45;font-weight:600}.chart-panel{background:#fff;border:1px solid #e3ebe7;border-radius:10px;margin-top:12px;padding:18px}.chart-heading{display:flex;justify-content:space-between;align-items:start}.chart-heading h3{margin:0;font-size:15px}.chart-heading p{font-size:12px;color:#8b9995;margin:5px 0 0}.legend{display:flex;gap:14px;color:#71827d;font-size:11px}.legend span{display:flex;gap:5px;align-items:center}.legend-line{width:18px;height:2px;background:#368c78;display:inline-block}.legend-point{width:8px;height:11px;border-radius:2px;background:#b4dcd4;display:inline-block}.trend-chart{width:100%;height:250px;display:block;margin-top:8px}.grid-lines line{stroke:#e9efed;stroke-width:1}.grid-lines text{fill:#99a7a3;font-size:10px}.trend-line{fill:none;stroke:#368c78;stroke-width:2.5;stroke-linecap:round;stroke-linejoin:round}.trend-point{fill:#fff;stroke:#368c78;stroke-width:2}.axis-label{fill:#99a7a3;font-size:10px}.chart-empty,.empty-state{display:flex;align-items:center;justify-content:center;gap:10px;color:#8a9894;min-height:190px;font-size:13px}.server-card,.lifecycle-item{background:#fff;border:1px solid #e3ebe7;border-radius:10px;padding:17px}.server-header{display:flex;justify-content:space-between;align-items:center}.server-header h3{margin:0;font-size:15px}.status-pill{font-size:11px;padding:3px 8px;border-radius:12px;background:#f0f3f2;color:#6d7c77}.status-pill.good{background:#e7f4ef;color:#28735f}.status-pill.bad{background:#fbece8;color:#ad4d3e}.status-pill.unknown{background:#fff4df;color:#95651c}.resource-list{margin:20px 0 13px}.resource-row{display:grid;grid-template-columns:38px 1fr 54px;gap:10px;align-items:center;margin:11px 0;color:#71827d;font-size:12px}.resource-row b{text-align:right;font-weight:500;color:#364d46}.resource-track{height:6px;background:#edf2f0;border-radius:10px;overflow:hidden}.resource-track i{display:block;height:100%;background:#4c9d87;border-radius:inherit}.server-foot,.server-time,.lifecycle-item small{font-size:11px;color:#86948f}.server-foot{display:flex;justify-content:space-between;border-top:1px solid #edf1ef;padding-top:10px}.server-time{margin-top:10px}.lifecycle-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.lifecycle-item{display:flex;flex-direction:column;gap:8px}.lifecycle-item span{font-size:12px;color:#788984}.lifecycle-item strong{font-size:17px;font-weight:600;color:#29423a}.lifecycle-item em{font-size:11px;color:#b35b43;font-style:normal}.good-text{color:#2d826a!important}.warn-text{color:#ae7828!important}.bad-text{color:#bd5545!important}.unknown-text{color:#9b6c27!important}
.server-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.toolbar{display:flex;gap:12px;align-items:center}.server-card :deep(.resource-row){display:grid;grid-template-columns:38px 1fr 54px;gap:10px;align-items:center;margin:11px 0;font-size:12px}.server-card :deep(.resource-track){height:6px;background:#edf2f0;border-radius:10px;overflow:hidden}.server-card :deep(.resource-track i){display:block;height:100%;background:#4c9d87}
@media(max-width:850px){.ops-header{align-items:flex-start;flex-direction:column}.toolbar{width:100%;justify-content:flex-start}.site-grid,.server-grid,.lifecycle-grid{grid-template-columns:1fr 1fr}.section-heading{align-items:flex-start;gap:8px;flex-direction:column}.chart-heading{flex-direction:column;gap:10px}}
@media(max-width:560px){.site-grid,.server-grid,.lifecycle-grid{grid-template-columns:1fr}.ops-header h1{font-size:24px}.toolbar{align-items:flex-start;flex-wrap:wrap}.toolbar :deep(.el-radio-group){width:100%;display:flex}.toolbar :deep(.el-radio-button){flex:1}.toolbar :deep(.el-radio-button__inner){width:100%;padding-left:5px;padding-right:5px}.chart-panel{padding:12px}.trend-chart{height:auto}.grid-lines text,.axis-label{font-size:17px}.legend{flex-wrap:wrap}.section-block{margin:22px 0}}
</style>
