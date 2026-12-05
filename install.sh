#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Installs the extension for the current user.
set -euo pipefail

UUID="servidorzinho@barbosasantosdev"
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.local/share/gnome-shell/extensions/${UUID}"
FILES=(metadata.json extension.js glances.js prefs.js stylesheet.css icons schemas)

echo "Instalando em ${TARGET_DIR}"
mkdir -p "${TARGET_DIR}"
for file in "${FILES[@]}"; do
    cp -r "${SOURCE_DIR}/${file}" "${TARGET_DIR}/"
done
glib-compile-schemas "${TARGET_DIR}/schemas"

if gnome-extensions info "${UUID}" >/dev/null 2>&1; then
    gnome-extensions enable "${UUID}"
    echo "Pronto! Extensão ativada."
else
    echo "Pronto! Saia da sessão e entre de novo (Wayland) para o GNOME enxergar a extensão nova."
    echo "Depois rode: gnome-extensions enable ${UUID}"
fi
