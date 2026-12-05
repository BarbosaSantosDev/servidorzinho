// SPDX-License-Identifier: GPL-2.0-or-later
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function readHosts(settings) {
    try {
        const hosts = JSON.parse(settings.get_string('hosts'));
        return Array.isArray(hosts) ? hosts : [];
    } catch {
        return [];
    }
}

export default class ServidorzinhoPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(560, 680);

        const page = new Adw.PreferencesPage({
            title: 'Geral',
            icon_name: 'network-server-symbolic',
        });
        window.add(page);

        page.add(this._buildHostsGroup(settings));
        page.add(this._buildThresholdsGroup(settings));
        page.add(this._buildAppearanceGroup(settings));
    }

    _buildHostsGroup(settings) {
        const group = new Adw.PreferencesGroup({
            title: 'Máquinas',
            description: 'Com a URL do Glances aparecem temperatura, CPU, memória, rede, disco e mais. Sem ela, só o ping.',
        });

        const addButton = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            tooltip_text: 'Adicionar máquina',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        group.set_header_suffix(addButton);

        const hosts = readHosts(settings);
        let rows = [];

        const save = () => settings.set_string('hosts', JSON.stringify(hosts));

        const render = () => {
            rows.forEach(row => group.remove(row));
            rows = [];

            hosts.forEach((host, index) => {
                const row = this._buildHostRow(host, () => {
                    hosts.splice(index, 1);
                    save();
                    render();
                }, save);
                group.add(row);
                rows.push(row);
            });
        };

        addButton.connect('clicked', () => {
            hosts.push({name: `Máquina ${hosts.length + 1}`, address: '', glancesUrl: ''});
            save();
            render();
            rows.at(-1).expanded = true;
        });

        render();
        return group;
    }

    _buildHostRow(host, onRemove, onChange) {
        const subtitleOf = () => host.glancesUrl || host.address || 'Sem endereço';

        const expander = new Adw.ExpanderRow({
            title: host.name || 'Sem nome',
            subtitle: subtitleOf(),
            use_markup: false,
        });

        const removeButton = new Gtk.Button({
            icon_name: 'user-trash-symbolic',
            tooltip_text: 'Remover',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        removeButton.connect('clicked', onRemove);
        expander.add_suffix(removeButton);

        const fields = [
            ['name', 'Nome'],
            ['address', 'Endereço para ping (IP ou hostname do Tailscale)'],
            ['glancesUrl', 'URL do Glances (ex.: http://100.64.0.2:61208 ou …:61208/api/5)'],
        ];

        for (const [key, title] of fields) {
            const entry = new Adw.EntryRow({title, text: host[key] ?? ''});
            entry.connect('changed', () => {
                host[key] = entry.text.trim();
                expander.title = host.name || 'Sem nome';
                expander.subtitle = subtitleOf();
                onChange();
            });
            expander.add_row(entry);
        }

        return expander;
    }

    _buildThresholdsGroup(settings) {
        const group = new Adw.PreferencesGroup({
            title: 'Limites de alerta',
            description: 'Acima desses valores o servidorzinho fica desconfiado.',
        });

        const spinRows = [
            ['cpu-threshold', 'CPU (%)', 1, 100],
            ['ram-threshold', 'RAM (%)', 1, 100],
            ['disk-threshold', 'Disco (%)', 1, 100],
            ['temperature-threshold', 'Temperatura (°C)', 30, 120],
            ['interval', 'Verificar a cada (segundos)', 10, 3600],
        ];

        for (const [key, title, min, max] of spinRows) {
            const row = Adw.SpinRow.new_with_range(min, max, 1);
            row.title = title;
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        }

        return group;
    }

    _buildAppearanceGroup(settings) {
        const group = new Adw.PreferencesGroup({title: 'Aparência e avisos'});

        const symbolicRow = new Adw.SwitchRow({
            title: 'Ícone monocromático',
            subtitle: 'Combina com os outros ícones do painel',
        });
        settings.bind('symbolic-icon', symbolicRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(symbolicRow);

        const notificationsRow = new Adw.SwitchRow({
            title: 'Notificações',
            subtitle: 'Avisa quando uma máquina cai, volta ou passa do limite',
        });
        settings.bind('notifications', notificationsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(notificationsRow);

        return group;
    }
}
