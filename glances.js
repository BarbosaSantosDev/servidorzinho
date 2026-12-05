// SPDX-License-Identifier: GPL-2.0-or-later
// Parsing and formatting for the Glances REST API (versions 5, 4 and 3).
// This module has no GNOME imports, so it can be tested with plain Node.

export const API_VERSIONS = [5, 4, 3];

export const ENDPOINTS = [
    'cpu', 'core', 'mem', 'load', 'fs', 'sensors', 'network', 'containers', 'uptime',
];

// Rows shown when a machine's submenu is expanded. `icons` lists theme icon
// names in order of preference; the first one the theme has is used.
export const METRIC_ROWS = [
    {key: 'temperature', label: 'Temperatura', icons: ['temperature-symbolic', 'sensors-temperature-symbolic', 'weather-clear-symbolic']},
    {key: 'fan', label: 'Ventoinha', icons: ['fan-symbolic', 'sensors-fan-symbolic', 'weather-windy-symbolic']},
    {key: 'cpu', label: 'Processador', icons: ['cpu-symbolic', 'processor-symbolic', 'org.gnome.SystemMonitor-symbolic', 'system-run-symbolic']},
    {key: 'memory', label: 'Memória', icons: ['memory-symbolic', 'media-flash-symbolic']},
    {key: 'load', label: 'Carga do sistema', icons: ['power-profile-performance-symbolic', 'utilities-system-monitor-symbolic']},
    {key: 'network', label: 'Rede', icons: ['network-transmit-receive-symbolic']},
    {key: 'storage', label: 'Armazenamento', icons: ['drive-harddisk-symbolic']},
    {key: 'containers', label: 'Containers', icons: ['package-x-generic-symbolic', 'application-x-addon-symbolic']},
    {key: 'uptime', label: 'Ligado há', icons: ['preferences-system-time-symbolic', 'alarm-symbolic']},
];

const IGNORED_INTERFACES = /^(lo$|docker|veth|br-)/;
const CPU_SENSOR_LABEL = /^(cpu|tctl|tdie|package|core|k10temp|coretemp|zenpower)/i;
const VIRTUAL_FS_TYPES = new Set(['squashfs', 'tmpfs', 'devtmpfs', 'overlay', 'iso9660']);
const RUNNING_STATUS = /^(running|up|healthy)/i;

// Two network readings closer than this would mostly measure Glances' own
// refresh cadence (about 2 s), so the previous rate is kept instead.
const MIN_RATE_INTERVAL = 3;

function toNumber(value) {
    if (value === null || value === undefined || value === '')
        return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function sum(values) {
    const numbers = values.map(toNumber);
    return numbers.some(n => n === null) ? null : numbers.reduce((a, b) => a + b, 0);
}

// API 4 returns plain arrays; API 5 wraps them as {"data": [...]}.
export function unwrapList(value) {
    if (Array.isArray(value))
        return value;
    if (Array.isArray(value?.data))
        return value.data;
    return null;
}

function realFilesystems(fsList) {
    return (fsList ?? []).filter(fs =>
        !String(fs.mnt_point ?? '').startsWith('/snap') &&
        !VIRTUAL_FS_TYPES.has(String(fs.fs_type ?? '')));
}

export function maxDiskUsage(fsList) {
    const usages = realFilesystems(fsList)
        .map(fs => toNumber(fs.percent))
        .filter(n => n !== null);
    return usages.length ? Math.max(...usages) : null;
}

function parseRootFilesystem(fsList) {
    const root = (fsList ?? []).find(fs => fs.mnt_point === '/');
    if (!root)
        return null;
    const percent = toNumber(root.percent);
    if (percent === null)
        return null;
    return {percent, used: toNumber(root.used), total: toNumber(root.size)};
}

function temperatureSensors(sensors) {
    return (sensors ?? []).filter(sensor =>
        (String(sensor.type ?? '').startsWith('temperature') || sensor.unit === 'C') &&
        toNumber(sensor.value) > 0);
}

function parseTemperature(sensors) {
    const all = temperatureSensors(sensors);
    const cpu = all.filter(sensor => CPU_SENSOR_LABEL.test(String(sensor.label ?? '')));
    const chosen = cpu.length ? cpu : all;
    return chosen.length ? Math.max(...chosen.map(sensor => toNumber(sensor.value))) : null;
}

function parseFan(sensors) {
    const fans = (sensors ?? []).filter(sensor =>
        String(sensor.type ?? '').startsWith('fan') && toNumber(sensor.value) !== null);
    return fans.length ? Math.max(...fans.map(sensor => toNumber(sensor.value))) : null;
}

function parseMemory(mem) {
    const percent = toNumber(mem?.percent);
    if (percent === null)
        return null;
    return {percent, used: toNumber(mem.used), total: toNumber(mem.total)};
}

function parseLoad(load) {
    const values = [load?.min1, load?.min5, load?.min15].map(toNumber);
    return values.some(n => n === null) ? null : values;
}

// Byte counters summed over physical interfaces. API 4 also ships per-second
// rates; API 5 does not, so the caller derives them from two readings.
function parseNetworkCounters(network) {
    const interfaces = (unwrapList(network) ?? [])
        .filter(iface => !IGNORED_INTERFACES.test(String(iface.interface_name ?? '')));
    if (!interfaces.length)
        return null;

    const pick = (...keys) => sum(interfaces.map(iface => keys.map(k => iface[k]).find(v => v !== undefined)));
    return {
        recv: pick('bytes_recv_cumul', 'cumulative_rx'),
        sent: pick('bytes_sent_cumul', 'cumulative_tx'),
        rateRecv: pick('bytes_recv_rate_per_sec'),
        rateSent: pick('bytes_sent_rate_per_sec'),
    };
}

function parseContainers(containers) {
    const list = unwrapList(containers);
    if (!list?.length)
        return null;
    const running = list.filter(c => RUNNING_STATUS.test(String(c.status ?? c.Status ?? ''))).length;
    return {running, stopped: list.length - running};
}

function parseUptime(uptime) {
    if (typeof uptime === 'number')
        return uptime;
    if (uptime && typeof uptime === 'object')
        return toNumber(uptime.seconds);
    if (typeof uptime !== 'string')
        return null;

    // API 3/4 style: "14 days, 11:25:30" or "3:05:12".
    const match = uptime.match(/^(?:(\d+)\s+days?,\s*)?(\d+):(\d+):(\d+)/);
    if (!match)
        return null;
    const [, days, hours, minutes, seconds] = match.map(v => Number(v ?? 0));
    return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

// `raw` maps each endpoint name to its JSON, or null when it failed.
export function parseMetrics(raw) {
    const fsList = unwrapList(raw.fs);
    const sensors = unwrapList(raw.sensors);
    return {
        cpu: toNumber(raw.cpu?.total),
        cores: toNumber(raw.core?.phys) ?? toNumber(raw.core?.log) ?? toNumber(raw.cpu?.cpucore),
        memory: parseMemory(raw.mem),
        load: parseLoad(raw.load),
        disk: maxDiskUsage(fsList),
        root: parseRootFilesystem(fsList),
        temperature: parseTemperature(sensors),
        fan: parseFan(sensors),
        networkCounters: parseNetworkCounters(raw.network),
        network: null,
        containers: parseContainers(raw.containers),
        uptime: parseUptime(raw.uptime),
    };
}

// Returns {rate, sample, measuring}. `sample` must be passed back as
// `previous` on the next reading; `now` is in seconds (monotonic).
export function networkRate(counters, previous, now) {
    if (!counters)
        return {rate: null, sample: null, measuring: false};
    if (counters.rateRecv !== null && counters.rateSent !== null)
        return {rate: {recv: counters.rateRecv, sent: counters.rateSent}, sample: null, measuring: false};
    if (counters.recv === null || counters.sent === null)
        return {rate: null, sample: null, measuring: false};

    if (previous && now - previous.time < MIN_RATE_INTERVAL)
        return {rate: previous.rate, sample: previous, measuring: !previous.rate};

    const sample = {time: now, recv: counters.recv, sent: counters.sent, rate: null};
    if (previous) {
        const elapsed = now - previous.time;
        const recv = counters.recv - previous.recv;
        const sent = counters.sent - previous.sent;
        // Negative deltas mean a counter reset or an interface went away.
        if (recv >= 0 && sent >= 0)
            sample.rate = {recv: recv / elapsed, sent: sent / elapsed};
    }
    return {rate: sample.rate, sample, measuring: !sample.rate};
}

export function alertReasons(metrics, thresholds) {
    const reasons = [];
    if (metrics.cpu !== null && metrics.cpu > thresholds.cpu)
        reasons.push(`CPU em ${Math.round(metrics.cpu)}%`);
    if (metrics.memory && metrics.memory.percent > thresholds.ram)
        reasons.push(`RAM em ${Math.round(metrics.memory.percent)}%`);
    if (metrics.disk !== null && metrics.disk > thresholds.disk)
        reasons.push(`disco em ${Math.round(metrics.disk)}%`);
    if (metrics.temperature !== null && metrics.temperature > thresholds.temperature)
        reasons.push(`temperatura em ${Math.round(metrics.temperature)} °C`);
    return reasons;
}

// "120", "293,9": one decimal at most, Brazilian decimal comma.
export function formatDecimal(value, digits = 1) {
    return value.toFixed(digits).replace(/\.0+$/, '').replace('.', ',');
}

function formatGigabytes(used, total) {
    return `${formatDecimal(used / 1e9)} de ${formatDecimal(total / 1e9)} GB`;
}

export function formatRate(bytesPerSecond) {
    if (bytesPerSecond < 1e3)
        return `${Math.round(bytesPerSecond)} B/s`;
    if (bytesPerSecond < 1e6)
        return `${Math.round(bytesPerSecond / 1e3)} KB/s`;
    return `${formatDecimal(bytesPerSecond / 1e6)} MB/s`;
}

export function formatUptime(seconds) {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (days > 0)
        return `${days} ${days === 1 ? 'dia' : 'dias'}, ${hours} h`;
    if (hours > 0)
        return `${hours} h ${minutes} min`;
    return `${minutes} min`;
}

function percent(value) {
    return value === null ? '—' : `${Math.round(value)}%`;
}

export function formatSummary(metrics) {
    return `CPU ${percent(metrics.cpu)} · RAM ${percent(metrics.memory?.percent ?? null)} · disco ${percent(metrics.disk)}`;
}

// Text for one submenu row, or null when there is no data for it.
export function formatMetric(key, metrics) {
    switch (key) {
    case 'temperature':
        return metrics.temperature === null ? null : `${Math.round(metrics.temperature)}°C`;
    case 'fan':
        return metrics.fan === null ? null : `${Math.round(metrics.fan)} RPM`;
    case 'cpu':
        if (metrics.cpu === null)
            return null;
        return metrics.cores === null
            ? `${Math.round(metrics.cpu)}%`
            : `${Math.round(metrics.cpu)}% · ${metrics.cores} núcleos`;
    case 'memory': {
        const memory = metrics.memory;
        if (!memory)
            return null;
        return memory.used === null || memory.total === null
            ? `${Math.round(memory.percent)}%`
            : `${Math.round(memory.percent)}% · ${formatGigabytes(memory.used, memory.total)}`;
    }
    case 'load':
        return metrics.load ? metrics.load.map(v => formatDecimal(v)).join(' · ') : null;
    case 'network':
        if (metrics.network?.rate)
            return `↓ ${formatRate(metrics.network.rate.recv)} ↑ ${formatRate(metrics.network.rate.sent)}`;
        return metrics.network?.measuring ? 'Medindo…' : null;
    case 'storage': {
        const root = metrics.root;
        if (!root)
            return null;
        return root.used === null || root.total === null
            ? `${Math.round(root.percent)}%`
            : `${Math.round(root.percent)}% · ${formatGigabytes(root.used, root.total)}`;
    }
    case 'containers':
        if (!metrics.containers)
            return null;
        return metrics.containers.stopped
            ? `${metrics.containers.running} rodando · ${metrics.containers.stopped} ${metrics.containers.stopped === 1 ? 'parado' : 'parados'}`
            : `${metrics.containers.running} rodando`;
    case 'uptime':
        return metrics.uptime === null ? null : formatUptime(metrics.uptime);
    default:
        return null;
    }
}
