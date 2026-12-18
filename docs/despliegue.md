# Despliegue en el VPS

Guía para poner PdfClasificar en un VPS que ya aloja otros proyectos, con el
nginx del host publicando en **https://gestion.pdf.iages.es**.

La premisa de todo lo que sigue es no molestar a los vecinos: el proyecto vive
en su propia carpeta bajo `/opt`, no publica ningún puerto al exterior, tiene
techo de memoria y de logs, y nada de lo que se ejecuta aquí toca imágenes o
redes que no sean suyas.

## Qué hace falta en el VPS

| | |
|---|---|
| Docker Engine con el plugin `compose` v2 | `docker compose version` |
| nginx en el host, 1.25 o superior | `nginx -v` |
| certbot | `dnf install epel-release certbot` / `apt install certbot` |
| git | `git --version` |
| Disco | ~1 GB mientras se construye la imagen; la final ocupa mucho menos |
| RAM | Muy poca: es un nginx sirviendo ficheros, con techo de 256 MB |

El `docker-compose` antiguo (el binario con guion, v1) no vale: el fichero usa
`name:`.

## Dónde vive

```
/opt/pdf-clasificar/          <- el repositorio, tal cual
├── .env                      <- NO está en git: se crea a mano en el VPS
├── docker-compose.yml
├── scripts/deploy.sh
└── deploy/nginx/pdf-clasificar.conf
```

El contenedor se llama `pdf-clasificar-frontend-1` y la red interna
`pdf-clasificar_default`. No hay volúmenes: la aplicación no guarda nada en el
VPS.

## Primera instalación

### 1. Clonar

```bash
sudo mkdir -p /opt
sudo git clone https://github.com/gestionjurisconsulta-max/pdf-clasificar.git /opt/pdf-clasificar
cd /opt/pdf-clasificar
```

Si no quieres trabajar como root, haz tuya la carpeta y métete en el grupo
`docker` (cerrando y abriendo sesión después):

```bash
sudo chown -R "$USER:$USER" /opt/pdf-clasificar
sudo usermod -aG docker "$USER"
```

### 2. Configurar

```bash
cp .env.example .env
nano .env
```

Comprueba que el puerto de `HTTP_PORT` está libre. En un VPS con varios
proyectos, lo normal es que el 8080 ya esté cogido:

```bash
ss -ltnp | grep :8080
```

Si contesta algo, busca el primero libre y ponlo en `.env`:

```bash
for p in $(seq 8080 8130); do ss -ltn | grep -q ":$p " || { echo "primer puerto libre: $p"; break; }; done
```

`deploy.sh` lo comprueba también antes de construir, así que no te dejará
llegar a medio despliegue para descubrirlo. El vhost se ajusta solo al puerto
del `.env` en el paso 7.

### 3. Arrancar

```bash
./scripts/deploy.sh
```

El script comprueba los requisitos, construye la imagen, espera a que el
healthcheck pase y pide la página. Si termina sin error, la aplicación ya
responde en el puerto que pusiste — todavía sólo desde dentro del VPS. El
propio script lo dice en su última línea.

### 4. El DNS

Un registro `A` de `gestion.pdf.iages.es` a la IP del VPS. Compruébalo antes de
pedir el certificado, porque Let's Encrypt limita los intentos fallidos:

```bash
dig +short gestion.pdf.iages.es
```

### 5. Dónde van los vhosts en tu distro

Las dos familias colocan la configuración de nginx en sitios distintos, y los
pasos siguientes usan esta variable para no depender de ello. Elige la línea
que corresponda:

```bash
# Debian / Ubuntu
VHOST=/etc/nginx/sites-available/pdf-clasificar.conf
```

```bash
# Rocky / AlmaLinux / RHEL
VHOST=/etc/nginx/conf.d/pdf-clasificar.conf
```

En Debian y Ubuntu hace falta además un enlace en `sites-enabled` para
activarlo; en Rocky y derivados no, porque `nginx.conf` ya incluye
`/etc/nginx/conf.d/*.conf` entero.

### 6. El certificado

Es el paso con trampa: el vhost definitivo tiene un bloque `listen 443` que
referencia un certificado que aún no existe, y nginx se niega a arrancar si le
falta un fichero — lo que tumbaría también a los demás proyectos del VPS. Por
eso primero va un vhost temporal que sólo sirve el desafío de ACME.

```bash
sudo mkdir -p /var/www/certbot
```

```bash
printf 'server {
    listen 80;
    server_name gestion.pdf.iages.es;
    location /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / { return 404; }
}
' | sudo tee "$VHOST"
```

Sólo en Debian y Ubuntu, activarlo:

```bash
sudo ln -sf "$VHOST" /etc/nginx/sites-enabled/
```

```bash
sudo nginx -t && sudo systemctl reload nginx
```

Si no tienes certbot: en Debian y Ubuntu es `apt install certbot`; en Rocky,
`dnf install epel-release && dnf install certbot`, porque vive en EPEL.

```bash
sudo certbot certonly --webroot -w /var/www/certbot -d gestion.pdf.iages.es
```

### 7. El vhost definitivo

Ya con el certificado en su sitio, se sustituye por el del repositorio. El
`sed` ajusta el `proxy_pass` al puerto que tengas en `.env`: el fichero viene
con 8080, y si tuviste que cambiarlo porque otro proyecto lo ocupaba, sin esto
el resultado es un 502 desconcertante.

```bash
PUERTO=$(grep -E '^HTTP_PORT=' /opt/pdf-clasificar/.env | tail -1 | cut -d= -f2 | tr -d '[:space:]')
```

```bash
sed "s|proxy_pass http://127.0.0.1:8080;|proxy_pass http://127.0.0.1:${PUERTO:-8080};|" /opt/pdf-clasificar/deploy/nginx/pdf-clasificar.conf | sudo tee "$VHOST" >/dev/null
```

Comprueba que quedó el puerto correcto antes de recargar:

```bash
grep proxy_pass "$VHOST"
```

```bash
sudo nginx -t && sudo systemctl reload nginx
```

`nginx -t` antes del reload no es adorno: si la configuración tiene un error y
recargas igual, se cae el nginx que sirve a todos los proyectos.

Certbot deja instalado su propio temporizador de renovación. El bloque
`/.well-known/acme-challenge/` del vhost definitivo está puesto antes de la
redirección a HTTPS precisamente para que las renovaciones sigan funcionando.
Puedes ensayarla sin gastar cuota:

```bash
sudo certbot renew --dry-run
```

**Que renueve no basta: nginx tiene que enterarse.** Certbot escribe el
certificado nuevo en disco, pero nginx sigue sirviendo el que cargó en memoria
al arrancar. Sin un hook que lo recargue, el sitio empieza a dar error de
certificado caducado *con el nuevo ya puesto*, y dentro de 90 días, cuando
nadie se acuerde de esto. `certbot certonly` no configura ninguno.

Comprueba si los certificados de la máquina lo tienen:

```bash
for f in /etc/letsencrypt/renewal/*.conf; do grep -q "renew_hook" "$f" && echo "CON hook: $(basename "$f")" || echo "SIN hook: $(basename "$f")"; done
```

Lo que falte se arregla de una vez y para todos los dominios del VPS, presentes
y futuros, con un hook global: lo que haya en `renewal-hooks/deploy/` se
ejecuta tras renovar cualquier certificado.

```bash
printf '#!/bin/sh
systemctl reload nginx
' | sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
```

```bash
sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
```

Y para comprobar que el hook se ejecuta, porque el `--dry-run` de arriba **no**
los corre:

```bash
sudo certbot renew --dry-run --run-deploy-hooks
```

### 8. SELinux (sólo Rocky, AlmaLinux y RHEL)

Estas distribuciones traen SELinux en `enforcing`, y por defecto **prohíben a
nginx abrir conexiones de red**. El síntoma es un 502 en el que la aplicación
está perfectamente viva: `curl` desde la propia máquina funciona, pero a través
de nginx no, y en `/var/log/nginx/error.log` aparece un `Permission denied` al
conectar con `127.0.0.1`.

Compruébalo y, si está activo, permite la conexión:

```bash
getenforce
```

```bash
sudo setsebool -P httpd_can_network_connect 1
```

El `-P` hace el cambio permanente; sin él se pierde al reiniciar. Es un
booleano de SELinux, no una regla para este puerto: afecta a todo lo que sirva
nginx en la máquina.

### 9. El cortafuegos

Al exterior sólo se abren 80 y 443. El puerto de la aplicación no: ya está
atado a `127.0.0.1`, pero si algún día alguien pone `HTTP_BIND=0.0.0.0` en
`.env`, el cortafuegos es la segunda línea de defensa.

En Rocky, AlmaLinux y RHEL:

```bash
sudo firewall-cmd --permanent --add-service=http --add-service=https && sudo firewall-cmd --reload
```

En Debian y Ubuntu:

```bash
sudo ufw allow 'Nginx Full' && sudo ufw status
```

Listo: **https://gestion.pdf.iages.es**

## Quién puede entrar

Conviene tenerlo claro antes de dar la dirección a nadie: **la aplicación no
tiene inicio de sesión**. Los documentos no pasan por el VPS, así que nadie puede
ver los de otro ni gastar sus recursos, pero cualquiera que conozca la URL puede
abrirla y usarla.

Si el subdominio no debe quedar abierto, la forma más sencilla es una
contraseña en el propio nginx. Instala `apache2-utils` y crea el fichero:

```bash
sudo htpasswd -c /etc/nginx/.htpasswd-pdf-clasificar despacho
```

Y descomenta las dos líneas `auth_basic` del bloque `location /` del vhost
(están ahí puestas para esto) antes de recargar:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

Protege la aplicación entera sin tocar nada del código. No sustituye a un
inicio de sesión de verdad —la contraseña es una sola para todos—, pero deja el
servicio fuera del alcance de quien pase por ahí.

## Si usas Nginx Proxy Manager

Si el VPS publica los proyectos con NPM en vez de con un nginx a pelo, olvida
los pasos 5 a 9 y crea un *Proxy Host*:

| Campo | Valor |
|---|---|
| Domain Names | `gestion.pdf.iages.es` |
| Scheme | `http` |
| Forward Hostname / IP | la IP del host en `docker0`, normalmente `172.17.0.1` |
| Forward Port | el de `HTTP_PORT` en tu `.env` (aquí, `8083`) |
| Websockets Support | no hace falta |
| SSL | *Request a new certificate* + *Force SSL* + *HTTP/2* |

Ojo: NPM corre dentro de un contenedor, así que `127.0.0.1` allí es él mismo, no
el host. Si prefieres no depender de la IP de `docker0`, conecta el contenedor
`pdf-clasificar-frontend-1` a la red de NPM y apunta al nombre del contenedor.

Con NPM, además, `HTTP_BIND=127.0.0.1` no basta: el contenedor de NPM no llega
a la interfaz local del host. Usa `HTTP_BIND=172.17.0.1` para publicar sólo en
la interfaz de `docker0`, que sigue sin estar expuesta a internet.

## Actualizar

```bash
cd /opt/pdf-clasificar && ./scripts/deploy.sh
```

Hace `git pull --ff-only`, reconstruye lo que haya cambiado y espera al
healthcheck.

Corta el servicio unos segundos, mientras el contenedor se reemplaza. Si
prefieres revisar antes qué va a entrar:

```bash
git fetch && git log --oneline HEAD..@{u}
```

Y si sólo quieres reconstruir sin traer nada nuevo:

```bash
./scripts/deploy.sh --no-pull
```

## Operación diaria

Todos los comandos se ejecutan desde `/opt/pdf-clasificar`, y `docker compose`
sólo actúa sobre este proyecto.

| | |
|---|---|
| Estado | `docker compose ps` |
| Logs en vivo | `docker compose logs -f` |
| Últimas 100 líneas | `docker compose logs --tail 100` |
| Reiniciar | `docker compose restart` |
| Parar | `docker compose stop` |
| Arrancar | `docker compose start` |
| Consumo | `docker stats --no-stream $(docker compose ps -q)` |

El contenedor lleva `restart: unless-stopped`, así que vuelve solo tras un
reinicio del VPS. No hace falta ninguna unidad de systemd.

Si lo paras con `docker compose stop`, sigue parado tras un reinicio hasta que
lo arranques a mano: es justo lo que quiere decir `unless-stopped`.

### Comprobar que responde

La aplicación escucha en el puerto de `HTTP_PORT` y sólo en `127.0.0.1`. En
**este VPS es el 8083**, porque el 8080 ya estaba cogido por otro proyecto:

```bash
curl -sSI localhost:8083
```

Contesta `HTTP/1.1 200 OK`. Si no recuerdas el puerto, lo dicen el `.env` y el
propio contenedor:

```bash
grep HTTP_PORT .env
docker compose ps          # columna PORTS: 127.0.0.1:8083->80/tcp
```

## Si vienes de la versión con backend

Hasta diciembre de 2026 la pila tenía además un backend y una base de datos.
`deploy.sh` retira sus contenedores, pero **la primera vez hay que ejecutarlo dos
veces**: en la primera todavía está corriendo el script antiguo, que no los
retira. Para comprobar que sólo queda `frontend`:

```bash
docker compose ps
```

Los volúmenes antiguos no se borran solos. No contienen nada que conservar —el
backend borraba cada trabajo al descargar el ZIP, o al cabo de un día—, así que
se pueden eliminar para recuperar el disco. No tiene vuelta atrás:

```bash
docker volume rm pdf-clasificar_db-data pdf-clasificar_storage
```

Las variables `POSTGRES_*`, `OCR_LANGUAGE`, `MAX_UPLOAD_BYTES`,
`PURGE_AFTER_HOURS`, `BACKEND_*` y `DB_MEMORY` del `.env` ya no se usan. Y el
vhost de nginx que ya esté instalado sigue valiendo tal cual: lo que se ha
quitado del fichero del repositorio eran límites de subida que ahora sobran.

## Problemas frecuentes

**502 Bad Gateway.** Tres causas, por orden de probabilidad. La primera: el
puerto del vhost no coincide con `HTTP_PORT` del `.env` (`grep proxy_pass` en
el vhost lo enseña). La segunda, sólo en Rocky, AlmaLinux y RHEL con SELinux en
`enforcing`: nginx tiene prohibido conectar por red y hace falta
`sudo setsebool -P httpd_can_network_connect 1`; se reconoce porque `curl` a
`127.0.0.1:PUERTO` funciona desde la máquina y a través de nginx no, con un
`Permission denied` en `/var/log/nginx/error.log`. La tercera: el contenedor no
está en pie (`docker compose ps`). Y si el vhost dice `localhost` en vez de
`127.0.0.1`, nginx puede resolver a `::1`, donde el contenedor no escucha.

**`unknown directive "http2"` al recargar nginx.** El vhost usa `http2 on;`,
que existe desde nginx 1.25. En una version anterior hay que sustituir esa
linea por `listen 443 ssl http2;` y quitar el `listen 443 ssl;` de encima. Ojo:
si nginx no arranca, se lleva por delante a todos los proyectos del VPS, asi
que esto se descubre siempre con `nginx -t`, nunca recargando a ciegas.

**`port is already allocated` al desplegar.** Otro proyecto del VPS ocupa ese
puerto. Cambia `HTTP_PORT` en `.env` y el `proxy_pass` del vhost.

**`detected dubious ownership in repository`.** Clonaste con `sudo` y ahora
ejecutas `git` con otro usuario. Lo correcto es darle la carpeta a ese usuario
(`sudo chown -R "$USER:$USER" /opt/pdf-clasificar`), no añadir la excepción a
`safe.directory`: si el repositorio sigue siendo de root, el `git pull` del
despliegue tampoco podrá escribir.

**Se llena el disco.** Los logs están limitados a 30 MB por contenedor, así que
casi siempre son imágenes viejas de *otros* proyectos. `docker system df` lo
enseña. No lances `docker system prune -a` en un VPS compartido: se lleva las
imágenes de todo lo que esté parado en ese momento.

## Desinstalar

```bash
cd /opt/pdf-clasificar && docker compose down
```

```bash
sudo rm -rf /opt/pdf-clasificar
```

```bash
sudo rm -f /etc/nginx/conf.d/pdf-clasificar.conf /etc/nginx/sites-enabled/pdf-clasificar.conf /etc/nginx/sites-available/pdf-clasificar.conf
```

```bash
sudo nginx -t && sudo systemctl reload nginx
```

```bash
sudo certbot delete --cert-name gestion.pdf.iages.es
```
