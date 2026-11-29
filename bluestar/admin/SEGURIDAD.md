# Panel de BlueStar: modelo de amenazas

## Qué se protege

`bluestar/catalog.json`, que BlueStar descarga de `https://coronitaa.github.io/bluestar/catalog.json` y usa para:
añadir y ocultar juegos en Explorar, y ofrecer en el instalador versiones recomendadas (build fijado, emulador, mods y nota).
Quien pueda escribir ese archivo decide qué descarga BlueStar en el PC de los usuarios, así que es el activo a proteger.

## Quién decide quién puede escribir: GitHub, no el panel

GitHub Pages es estático: no hay servidor propio que pueda comprobar una contraseña. Por eso el panel **no tiene login propio**
ni guarda ningún secreto en el JavaScript (cualquier comprobación en el navegador se puede saltar editando la página).

- El panel solo lee y escribe a través de la API de GitHub, con el token de quien lo usa.
- Un commit a `Coronitaa/Coronitaa.github.io` solo lo acepta GitHub si la cuenta tiene permiso de escritura en el repo.
  Saltarse la pantalla de login del panel no sirve de nada: sin ese permiso, GitHub rechaza el `PUT`.
- Suplantar al dueño exige robar su sesión de GitHub o un token suyo. Recomendado: 2FA en la cuenta, tokens
  fine-grained limitados a este repo con solo `Contents: Read and write` y caducidad corta.
- Cada cambio queda como commit firmado por la cuenta que lo hizo; se puede revisar y revertir con git.
- Escrituras concurrentes: el commit lleva el `sha` de la versión editada; si alguien publicó entretanto, GitHub lo rechaza (409)
  en vez de pisarlo.

## El token

- El acceso es "Entrar con GitHub": el Worker de BLU hace el OAuth (scope `public_repo`) y devuelve el token en el fragmento `#token=`
  de la URL; el panel lo guarda en `sessionStorage`, borra el fragmento al instante y comprueba con `api.github.com/user` que la
  cuenta es `Coronitaa`. Cualquier otra cuenta ve "Acceso denegado" y el token se descarta.
- Se borra con "Salir" o al cerrar la pestaña. No va en la URL (salvo ese salto inicial) ni a otro sitio que no sea `api.github.com`
  y el Worker de BLU (que vuelve a comprobar la cuenta en cada llamada `/admin/*`).
- La CSP solo permite conexiones a `api.github.com`, `api.steamcmd.net` (datos públicos de Steam, sin el token), el Worker y el propio
  sitio, así que un script inyectado no podría mandar el token a otro dominio.
