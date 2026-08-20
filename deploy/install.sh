#!/usr/bin/env bash
#
# Instalador todo-en-uno para el VPS (Ubuntu 22.04/24.04, como root).
# Deja la app de Subastas corriendo detrás de Caddy con HTTPS automático.
#
# USO (en el VPS, como root):
#   1) Sube el código primero (desde tu Windows, en la carpeta del proyecto):
#        scp -r pb_hooks pb_migrations pb_public deploy root@TU_IP:/opt/subastas/
#   2) Edita el dominio de abajo si hace falta y corre:
#        bash /opt/subastas/deploy/install.sh
#
set -euo pipefail

# ------------------------------------------------------------------ ajustes
DOMAIN="${DOMAIN:-subastas.entropy.com.mx}"   # el subdominio que apuntaste al VPS
PB_VERSION="${PB_VERSION:-0.39.8}"            # misma versión que en desarrollo
APP_DIR="/opt/subastas"
SVC_USER="subastas"
# -------------------------------------------------------------------------

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Corre esto como root (sudo -i)."

log "Verificando que el código esté presente en $APP_DIR"
mkdir -p "$APP_DIR"
if [ ! -d "$APP_DIR/pb_hooks" ] || [ ! -d "$APP_DIR/pb_public" ] || [ ! -d "$APP_DIR/pb_migrations" ]; then
  cat <<EOF

Falta el código de la app en $APP_DIR.
Súbelo primero desde tu Windows (en la carpeta del proyecto):

    scp -r pb_hooks pb_migrations pb_public deploy root@$(hostname -I | awk '{print $1}'):/opt/subastas/

y vuelve a correr este script.
EOF
  exit 1
fi

log "Instalando dependencias del sistema"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y unzip curl ufw debian-keyring debian-archive-keyring apt-transport-https

log "Descargando PocketBase $PB_VERSION (si no existe)"
if [ ! -x "$APP_DIR/pocketbase" ]; then
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/pb.zip" \
    "https://github.com/pocketbase/pocketbase/releases/download/v${PB_VERSION}/pocketbase_${PB_VERSION}_linux_amd64.zip"
  unzip -o "$tmp/pb.zip" pocketbase -d "$APP_DIR"
  rm -rf "$tmp"
  chmod +x "$APP_DIR/pocketbase"
fi

log "Creando usuario de servicio y permisos"
id -u "$SVC_USER" >/dev/null 2>&1 || adduser --system --group --home "$APP_DIR" "$SVC_USER"
chown -R "$SVC_USER:$SVC_USER" "$APP_DIR"

log "Instalando el servicio systemd (reinicio automático)"
cat > /etc/systemd/system/subastas.service <<EOF
[Unit]
Description=Subastas Locales de Carton (PocketBase)
After=network.target

[Service]
Type=simple
User=$SVC_USER
Group=$SVC_USER
WorkingDirectory=$APP_DIR
ExecStart=$APP_DIR/pocketbase serve --http=127.0.0.1:8090
Restart=always
RestartSec=5
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now subastas
sleep 2
systemctl is-active --quiet subastas || die "El servicio subastas no arrancó. Revisa: journalctl -u subastas -n 40"

log "Instalando Caddy (HTTPS automático)"
if ! command -v caddy >/dev/null 2>&1; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y
  apt-get install -y caddy
fi

log "Configurando Caddy para $DOMAIN"
cat > /etc/caddy/Caddyfile <<EOF
# HTTP/3 (QUIC sobre UDP 443) apagado a proposito: ver deploy/Caddyfile, que
# es la copia de referencia y explica por que. En resumen: las redes de casa
# mexicanas estrangulan UDP de noche y el 44% de las conexiones QUIC morian,
# contra CERO por TCP. Si este bloque se pierde, vuelven las quejas de "no
# puedo entrar" a las 8pm.
{
	servers {
		protocols h1 h2
	}
}

$DOMAIN {
    reverse_proxy 127.0.0.1:8090
    encode gzip

    # Los archivos de la app (html/js/css) se revalidan SIEMPRE contra el
    # servidor: así, al desplegar una versión nueva, nadie se queda con la
    # copia vieja en el navegador. Si no cambió nada, el servidor responde
    # "304 sin cambios" y se reusa la copia local (cuesta casi nada).
    @app {
        path *.html *.js *.css /
    }
    header @app Cache-Control "no-cache"
}
EOF
systemctl reload caddy || systemctl restart caddy

log "Firewall (SSH + HTTP + HTTPS)"
ufw allow OpenSSH >/dev/null 2>&1 || true
ufw allow 80 >/dev/null 2>&1 || true
ufw allow 443 >/dev/null 2>&1 || true
yes | ufw enable >/dev/null 2>&1 || true

log "Actualizaciones de seguridad automáticas"
apt-get install -y unattended-upgrades >/dev/null 2>&1 || true

cat <<EOF

\033[1;32m========================================================\033[0m
 LISTO. La app está corriendo detrás de Caddy.

 Abre:  https://$DOMAIN
 (el certificado HTTPS tarda ~30 s la primera vez)

 Siguientes pasos (en la web, no aquí):
   1. Entra a https://$DOMAIN/login.html y REGÍSTRATE TÚ PRIMERO
      -> el primer usuario queda como moderador (el dueño).
   2. Panel -> Config:
        - dev_mode = OFF   (¡importante!)
        - CLABE, banco, titular, horario del Red Rabbit, soporte, canal
        - base_url = https://$DOMAIN
   3. Crea tu superusuario de respaldo (para emergencias):
        sudo -u $SVC_USER $APP_DIR/pocketbase superuser upsert tu@correo.com 'ClaveLarga!'

 Ver estado:   systemctl status subastas caddy
 Ver logs:     journalctl -u subastas -f
\033[1;32m========================================================\033[0m
EOF
