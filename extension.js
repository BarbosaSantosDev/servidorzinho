// SPDX-License-Identifier: GPL-2.0-or-later
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    API_VERSIONS, ENDPOINTS, METRIC_ROWS,
    alertReasons, formatMetric, formatSummary, networkRate, parseMetrics,
} from './glances.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Gio.Subprocess.prototype, 'wait_check_async');

const STATE_PRIORITY = {unknown: 0, ok: 1, warn: 2, down: 3};

const STATE_LABELS = {
    unknown: 'Verificando…',
    ok: 'Tudo de pé',
    warn: 'Atenção',
    down: 'Fora do ar',
};

const UNKNOWN_RESULT = {state: 'unknown', metrics: null, reasons: []};

function parseHosts(settings) {
    try {
        const hosts = JSON.parse(settings.get_string('hosts'));
        if (!Array.isArray(hosts))
            return [];
        return hosts.filter(host =>
            host && typeof host.name === 'string' && host.name.trim() &&
            (host.address?.trim() || host.glancesUrl?.trim()));
    } catch (error) {
        console.error(`[servidorzinho] Lista de máquinas inválida: ${error.message}`);
        return [];
    }
}

function isCancelled(error) {
    return error instanceof GLib.Error &&
        error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

// Thrown when Glances gives no HTTP response at all: only this marks a machine down.
function unreachableError(message) {
    const error = new Error(message);
    error.unreachable = true;
    return error;
}

function describeResult(result) {
    if (result.state === 'unknown')
        return STATE_LABELS.unknown;
    if (result.state === 'down')
        return result.reasons[0] ?? STATE_LABELS.down;
    if (!result.metrics)
        return result.reasons[0] ?? 'Respondendo ao ping';
    return formatSummary(result.metrics);
}

function metricText(key, result) {
    if (result.state === 'unknown')
        return '…';
    if (!result.metrics)
        return 'Sem dados';
    return formatMetric(key, result.metrics) ?? 'Sem dados';
}

function setVertical(box) {
    // GNOME 48+ replaced the `vertical` property with `orientation`.
    if ('orientation' in box)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
}

const ServidorzinhoIndicator = GObject.registerClass(
class ServidorzinhoIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, 'Servidorzinho', false);

        this._extension = extension;
        this._settings = extension.getSettings();
        this._session = new Soup.Session({timeout: 5, max_conns_per_host: ENDPOINTS.length});
        this._cancellable = null;
        this._timeoutId = 0;
        this._restartId = 0;
        this._generation = 0;
        this._refreshingGeneration = -1;
        this._hosts = [];
        this._hostResults = new Map();
        this._hostWidgets = new Map();
        this._apiBases = new Map();
        this._networkSamples = new Map();
        this._lastUpdate = null;

        this._icon = new St.Icon({style_class: 'system-status-icon'});
        this.add_child(this._icon);

        this._hostsSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._hostsSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._footerItem = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this._footerItem.label.add_style_class_name('homelab-footer');
        this.menu.addMenuItem(this._footerItem);

        const refreshItem = new PopupMenu.PopupMenuItem('Atualizar agora');
        refreshItem.connect('activate', () => this._refresh());
        this.menu.addMenuItem(refreshItem);

        const settingsItem = new PopupMenu.PopupMenuItem('Configurações');
        settingsItem.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(settingsItem);

        this._settingsChangedId = this._settings.connect('changed', () => this._scheduleRestart());

        this._restart();
    }

    _scheduleRestart() {
        // Debounce: the preferences window saves on every keystroke.
        if (this._restartId)
            GLib.source_remove(this._restartId);
        this._restartId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
            this._restartId = 0;
            this._restart();
            return GLib.SOURCE_REMOVE;
        });
    }

    _restart() {
        this._stopTimer();
        this._cancellable?.cancel();
        this._cancellable = new Gio.Cancellable();
        this._generation++;

        this._hosts = parseHosts(this._settings);
        const hostNames = new Set(this._hosts.map(host => host.name));
        for (const name of [...this._hostResults.keys()]) {
            if (!hostNames.has(name))
                this._hostResults.delete(name);
        }
        // URLs may have changed: detect the API version and measure rates again.
        this._apiBases.clear();
        this._networkSamples.clear();

        this._buildHostItems();
        this._render();
        this._refresh();

        const interval = Math.max(10, this._settings.get_int('interval'));
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTimer() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
    }

    async _refresh() {
        const generation = this._generation;
        if (this._refreshingGeneration === generation)
            return;
        this._refreshingGeneration = generation;

        const cancellable = this._cancellable;
        const hosts = this._hosts;
        try {
            const results = await Promise.all(hosts.map(host => this._checkHost(host, cancellable)));
            if (generation !== this._generation)
                return;
            results.forEach((result, index) => this._applyResult(hosts[index], result));
            this._lastUpdate = GLib.DateTime.new_now_local();
            this._render();
        } catch (error) {
            if (!isCancelled(error))
                console.error(`[servidorzinho] Falha na verificação: ${error.message}`);
        } finally {
            if (this._refreshingGeneration === generation)
                this._refreshingGeneration = -1;
        }
    }

    async _checkHost(host, cancellable) {
        try {
            if (host.glancesUrl?.trim())
                return await this._checkGlances(host, cancellable);

            await this._ping(host.address.trim(), cancellable);
            return {state: 'ok', metrics: null, reasons: []};
        } catch (error) {
            if (isCancelled(error))
                throw error;
            return {state: 'down', metrics: null, reasons: [error.message]};
        }
    }

    async _checkGlances(host, cancellable) {
        const glancesUrl = host.glancesUrl.trim().replace(/\/+$/, '');
        const apiBase = await this._resolveApiBase(glancesUrl, cancellable);

        // Each endpoint fails on its own: a missing metric only hides its row.
        const responses = await Promise.all(ENDPOINTS.map(endpoint =>
            this._fetchJson(`${apiBase}/${endpoint}`, cancellable).then(
                data => ({data, error: null}),
                error => {
                    if (isCancelled(error))
                        throw error;
                    return {data: null, error};
                })));

        const errors = responses.map(response => response.error).filter(Boolean);
        if (errors.length === responses.length) {
            if (errors.every(error => error.unreachable))
                throw errors[0];
            // Glances answers but serves none of the endpoints: maybe it was upgraded.
            this._apiBases.delete(glancesUrl);
            return {state: 'warn', metrics: null, reasons: [`Glances sem métricas (${errors[0].message})`]};
        }

        const raw = {};
        ENDPOINTS.forEach((endpoint, index) => {
            raw[endpoint] = responses[index].data;
        });
        const metrics = parseMetrics(raw);

        const sampleKey = `${host.name}\n${apiBase}`;
        const network = networkRate(
            metrics.networkCounters,
            this._networkSamples.get(sampleKey),
            GLib.get_monotonic_time() / 1e6);
        if (network.sample)
            this._networkSamples.set(sampleKey, network.sample);
        else
            this._networkSamples.delete(sampleKey);
        metrics.network = network;

        const reasons = alertReasons(metrics, {
            cpu: this._settings.get_int('cpu-threshold'),
            ram: this._settings.get_int('ram-threshold'),
            disk: this._settings.get_int('disk-threshold'),
            temperature: this._settings.get_int('temperature-threshold'),
        });
        return {state: reasons.length ? 'warn' : 'ok', metrics, reasons};
    }

    // Accepts ".../api/5" as is; without a version, tries 5, then 4, then 3.
    async _resolveApiBase(glancesUrl, cancellable) {
        if (/\/api\/\d+$/.test(glancesUrl))
            return glancesUrl;

        const cached = this._apiBases.get(glancesUrl);
        if (cached)
            return cached;

        for (const version of API_VERSIONS) {
            const candidate = `${glancesUrl}/api/${version}`;
            try {
                await this._fetchJson(`${candidate}/pluginslist`, cancellable);
                this._apiBases.set(glancesUrl, candidate);
                return candidate;
            } catch (error) {
                if (isCancelled(error) || error.unreachable)
                    throw error;
            }
        }
        throw new Error('API do Glances não encontrada (testei 5, 4 e 3)');
    }

    async _fetchJson(url, cancellable) {
        let message;
        try {
            message = Soup.Message.new('GET', url);
        } catch {
            message = null;
        }
        if (!message)
            throw new Error('URL do Glances inválida');

        let bytes;
        try {
            bytes = await this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable);
        } catch (error) {
            if (isCancelled(error))
                throw error;
            throw unreachableError('Glances não responde');
        }

        const status = message.get_status();
        if (status !== Soup.Status.OK)
            throw new Error(`Glances respondeu HTTP ${status}`);

        try {
            return JSON.parse(new TextDecoder().decode(bytes.toArray()));
        } catch {
            throw new Error('Resposta do Glances inválida');
        }
    }

    async _ping(address, cancellable) {
        if (!address || address.startsWith('-'))
            throw new Error('Endereço inválido');

        const process = Gio.Subprocess.new(
            ['ping', '-c', '1', '-W', '2', address],
            Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);

        try {
            await process.wait_check_async(cancellable);
        } catch (error) {
            if (isCancelled(error)) {
                process.force_exit();
                throw error;
            }
            throw new Error('Não responde ao ping');
        }
    }

    _applyResult(host, result) {
        const previous = this._hostResults.get(host.name);
        this._hostResults.set(host.name, result);

        if (!previous || previous.state === result.state)
            return;
        if (!this._settings.get_boolean('notifications'))
            return;

        if (result.state === 'ok')
            Main.notify(`Homelab: ${host.name}`, 'Voltou ao normal');
        else
            Main.notify(`Homelab: ${host.name}`, `${STATE_LABELS[result.state]}: ${result.reasons.join(', ')}`);
    }

    // Builds the menu items once per host list, so an open submenu survives refreshes.
    _buildHostItems() {
        this._hostsSection.removeAll();
        this._hostWidgets.clear();

        if (this._hosts.length === 0) {
            const emptyItem = new PopupMenu.PopupMenuItem('Nenhuma máquina configurada');
            emptyItem.connect('activate', () => this._extension.openPreferences());
            this._hostsSection.addMenuItem(emptyItem);
            return;
        }

        for (const host of this._hosts) {
            const widgets = host.glancesUrl?.trim()
                ? this._createGlancesItem(host)
                : this._createPingItem(host);
            this._hostsSection.addMenuItem(widgets.item);
            this._hostWidgets.set(host.name, widgets);
        }
    }

    _render() {
        for (const host of this._hosts) {
            const widgets = this._hostWidgets.get(host.name);
            if (!widgets)
                continue;
            const result = this._hostResults.get(host.name) ?? UNKNOWN_RESULT;
            widgets.dot.style_class = `homelab-dot homelab-dot-${result.state}`;
            widgets.detail.text = describeResult(result);
            for (const [key, label] of widgets.rows)
                label.text = metricText(key, result);
        }

        this._updateIcon();
        this._updateFooter();
    }

    _createHeader(host, nameLabel) {
        const dot = new St.Widget({
            style_class: 'homelab-dot homelab-dot-unknown',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const textBox = new St.BoxLayout({x_expand: true});
        setVertical(textBox);
        const header = new St.BoxLayout({x_expand: true});
        nameLabel.add_style_class_name('homelab-host-name');
        nameLabel.x_expand = true;
        header.add_child(nameLabel);
        header.add_child(new St.Label({
            text: host.glancesUrl?.trim() ? 'Glances' : 'Ping',
            style_class: 'homelab-host-kind',
        }));
        textBox.add_child(header);

        const detail = new St.Label({
            text: STATE_LABELS.unknown,
            style_class: 'homelab-host-detail',
        });
        textBox.add_child(detail);
        return {dot, textBox, detail};
    }

    _createPingItem(host) {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'homelab-host-item',
        });
        const {dot, textBox, detail} = this._createHeader(host, new St.Label({text: host.name}));
        item.add_child(dot);
        item.add_child(textBox);
        return {item, dot, detail, rows: new Map()};
    }

    _createGlancesItem(host) {
        const item = new PopupMenu.PopupSubMenuMenuItem(host.name, false);
        item.add_style_class_name('homelab-host-item');

        // Move the built-in title label (still the accessible name) into our two-line header.
        const nameLabel = item.label;
        item.remove_child(nameLabel);
        const {dot, textBox, detail} = this._createHeader(host, nameLabel);
        item.insert_child_at_index(dot, 0);
        item.insert_child_at_index(textBox, 1);
        for (const child of item.get_children()) {
            if (child.has_style_class_name?.('popup-menu-item-expander'))
                child.x_expand = false;
        }

        const rows = new Map();
        for (const row of METRIC_ROWS) {
            const rowItem = new PopupMenu.PopupBaseMenuItem({
                reactive: false,
                can_focus: false,
                style_class: 'homelab-metric-item',
            });
            rowItem.add_child(new St.Icon({
                gicon: Gio.ThemedIcon.new_from_names(row.icons),
                style_class: 'popup-menu-icon',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            rowItem.add_child(new St.Label({
                text: row.label,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const value = new St.Label({
                text: '…',
                style_class: 'homelab-metric-value',
                y_align: Clutter.ActorAlign.CENTER,
            });
            rowItem.add_child(value);
            item.menu.addMenuItem(rowItem);
            rows.set(row.key, value);
        }

        return {item, dot, detail, rows};
    }

    _overallState() {
        let overall = 'unknown';
        for (const host of this._hosts) {
            const state = this._hostResults.get(host.name)?.state ?? 'unknown';
            if (STATE_PRIORITY[state] > STATE_PRIORITY[overall])
                overall = state;
        }
        return overall;
    }

    _updateIcon() {
        const overall = this._overallState();
        const iconState = overall === 'unknown' ? 'ok' : overall;
        const suffix = this._settings.get_boolean('symbolic-icon') ? '-symbolic' : '';
        const file = this._extension.dir
            .get_child('icons')
            .get_child(`homelab-${iconState}${suffix}.svg`);

        this._icon.gicon = new Gio.FileIcon({file});
        this._icon.opacity = overall === 'unknown' ? 128 : 255;
    }

    _updateFooter() {
        const overall = STATE_LABELS[this._overallState()];
        if (!this._lastUpdate) {
            this._footerItem.label.text = this._hosts.length ? 'Verificando…' : 'Abra as configurações para adicionar';
            return;
        }
        this._footerItem.label.text = `${overall} · última verificação às ${this._lastUpdate.format('%H:%M:%S')}`;
    }

    destroy() {
        this._generation++;
        this._stopTimer();
        if (this._restartId) {
            GLib.source_remove(this._restartId);
            this._restartId = 0;
        }
        this._cancellable?.cancel();
        this._settings.disconnect(this._settingsChangedId);
        this._session.abort();
        super.destroy();
    }
});

export default class ServidorzinhoExtension extends Extension {
    enable() {
        this._indicator = new ServidorzinhoIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
