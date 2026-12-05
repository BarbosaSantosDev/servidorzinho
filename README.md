# Servidorzinho

Um servidorzinho fofo no painel do GNOME que mostra se o seu homelab e as suas VPS estão de pé.

<p align="center">
  <img src="screenshots/metricas.png" alt="Menu do Servidorzinho com a máquina expandida mostrando temperatura, ventoinha, processador, memória, carga, rede, armazenamento, containers e tempo ligado" width="560">
</p>

O ícone muda de humor conforme o estado das máquinas:

| Estado | O que significa |
| --- | --- |
| Feliz, luz verde | Todas as máquinas respondendo e dentro dos limites |
| Desconfiado, luz amarela | Alguma máquina passou do limite de CPU, RAM, disco ou temperatura |
| Desmaiado, luz vermelha | Alguma máquina não responde |

Quando uma máquina cai, volta ou passa do limite, chega uma notificação.

## O que aparece no menu

Cada máquina mostra uma bolinha de status, o nome e um resumo `CPU · RAM · disco`.

<p align="center">
  <img src="screenshots/menu.png" alt="Menu do Servidorzinho fechado, com a máquina Homeserver e o resumo de CPU, RAM e disco" width="480">
</p>

As máquinas monitoradas pelo Glances viram um submenu. Ao expandir, aparece uma linha por métrica:

| Métrica | De onde vem | Exemplo |
| --- | --- | --- |
| Temperatura | `/sensors`, maior temperatura de CPU/pacote (Tctl, Package, Core…) | `59°C` |
| Ventoinha | `/sensors`, maior rotação entre os sensores `fan_speed` | `1200 RPM` |
| Processador | `/cpu` (uso total) e `/core` (núcleos físicos) | `3% · 6 núcleos` |
| Memória | `/mem` | `22% · 3,4 de 15,5 GB` |
| Carga do sistema | `/load` (1, 5 e 15 min) | `0,4 · 0,5 · 0,4` |
| Rede | `/network`, soma das interfaces sem `lo`, `docker*`, `veth*` e `br-*` | `↓ 56 KB/s ↑ 12 KB/s` |
| Armazenamento | `/fs`, partição `/` | `44% · 44,2 de 105,1 GB` |
| Containers | `/containers` | `17 rodando · 1 parado` |
| Ligado há | `/uptime` | `14 dias, 11 h` |

Os endpoints são lidos em paralelo. Se algum faltar ou vier vazio, só aquela linha mostra "Sem dados"; a máquina só aparece como fora do ar quando o Glances não responde.

## Requisitos

- GNOME Shell 45 a 51 (X11 ou Wayland)
- Opcional: [Glances](https://github.com/nicolargo/glances) em cada máquina, para as métricas. Sem ele, a extensão só faz ping.

## Instalação

```bash
git clone https://github.com/BarbosaSantosDev/servidorzinho.git
cd servidorzinho
./install.sh
```

No Wayland, saia da sessão e entre de novo na primeira instalação. Depois:

```bash
gnome-extensions enable servidorzinho@barbosasantosdev
gnome-extensions prefs servidorzinho@barbosasantosdev
```

## Configuração

Nas preferências, clique em **+** e preencha, para cada máquina:

- **Nome:** como vai aparecer no menu (ex.: Homeserver)
- **Endereço para ping:** IP ou hostname (por exemplo, o do Tailscale)
- **URL do Glances:** ex.: `http://100.64.0.2:61208/api/5`. Também pode ser só `http://100.64.0.2:61208`: a extensão descobre a versão da API sozinha (tenta 5, depois 4, depois 3).

Em **Limites de alerta** dá para ajustar CPU, RAM, disco, temperatura (padrão 80 °C) e o intervalo entre verificações.

## Subindo o Glances em cada máquina

```bash
sudo apt install pipx
pipx install 'glances[web]'
glances -w --disable-webui --bind 0.0.0.0 --port 61208
```

Para ficar rodando sempre, crie `/etc/systemd/system/glances.service` (troque `SEU_USUARIO`):

```ini
[Unit]
Description=Glances API
After=network.target

[Service]
User=SEU_USUARIO
ExecStart=/home/SEU_USUARIO/.local/bin/glances -w --disable-webui --bind 0.0.0.0 --port 61208
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now glances
```

Teste no navegador: `http://IP_DA_MAQUINA:61208/api/5/pluginslist`

### Containers Docker

Para a linha de containers funcionar, o Glances precisa das bibliotecas do Docker e o usuário do serviço precisa estar no grupo `docker`:

```bash
pipx inject glances docker python-dateutil
sudo systemctl restart glances
```

Sem isso, `/api/5/containers` responde `{"data": []}` e a linha mostra "Sem dados". O motivo aparece em `~/.local/share/glances/glances.log`.

### Segurança

A API do Glances não tem senha por padrão. Deixe a porta 61208 acessível só pela sua rede privada (Tailscale, WireGuard, LAN): use `--bind` com o IP dessa rede ou bloqueie a porta no firewall da VPS. O Glances 5 também aceita senha (`[outputs] password=` no `glances.conf`).

## Compatibilidade com as versões da API do Glances

Testado com o Glances 5.0 (API 5). Na API 5, os endpoints que devolvem listas (`/fs`, `/sensors`, `/network`, `/containers`) vêm dentro de `{"data": [...]}`, o `/uptime` virou `{"seconds": N}` e a rede não traz mais `*_rate_per_sec`; nesse caso a extensão calcula a taxa pela diferença entre duas leituras (na primeira verificação aparece "Medindo…"). As APIs 4 e 3 também funcionam.

## Estrutura

| Arquivo | Papel |
| --- | --- |
| `extension.js` | Indicador do painel, menu e verificações |
| `glances.js` | Leitura e formatação das respostas do Glances (sem dependências do GNOME, testável com Node) |
| `prefs.js` | Janela de preferências (libadwaita) |
| `schemas/` | Configurações (GSettings) |
| `stylesheet.css`, `icons/` | Visual |

## Depurando

```bash
journalctl -f -o cat /usr/bin/gnome-shell | grep -iE "servidorzinho|JS ERROR"
```

## Licença

[GPL-2.0-or-later](LICENSE): você pode usar, estudar, modificar e redistribuir, desde que as versões modificadas continuem sob a GPL.

## Próximas ideias

- Gráfico pequeno de histórico no menu
- Publicar no extensions.gnome.org
