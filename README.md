# AccesoCUT — Prototipo de control de acceso vehicular

Prototipo del proyecto de titulación *Automatización y digitalización del control de acceso vehicular para la gestión de la seguridad en CUTonalá*.

El alumno registra su vehículo y documentos, administración aprueba la cuenta, el alumno muestra un **QR dinámico** (cambia cada 30 s) y la caseta lo escanea para registrar la **entrada o salida** con fecha, hora y nombre del guardia.


## Novedades de la versión 1.3 (mejoras tras la prueba piloto)

1. **Registro automático en la caseta.** Si el código es válido y no hay nada extra que revisar, la entrada o salida se registra sola a los 3 segundos. El guardia puede adelantarla con el botón, detenerla con **Detener**, o rechazar con **No coincide**. Abrir "Ver documentos" también la detiene. No se registra sola si el vehículo tiene una alerta de robo o una entrada sospechosa (de otro día o de más de 12 horas).
2. **Lista de verificación en la alarma de posible robo.** La tarjeta indica tres pasos: llamar al alumno, recorrer el estacionamiento y registrar lo encontrado. El botón para registrar se habilita al marcar los dos primeros, y la nota de la bitácora guarda qué pasos se hicieron.
3. **Asistente de 3 pasos para la salida no registrada.** Sustituye la ventana de confirmación: corregir la bitácora, suspender el pase e indicar al alumno el formulario y la visita a administración. Cada paso pide confirmar antes de seguir.

Pendiente: el modo sin conexión (operar la caseta si se cae la red) está diseñado, pero no programado.

## Requisitos

- **Node.js 22.13 o superior** (recomendado: la versión LTS más reciente desde https://nodejs.org).
  Para comprobarlo: `node -v`
- **VS Code** (opcional, pero recomendado).

No necesita instalar paquetes (`npm install` no hace falta): usa solo lo que ya trae Node.js, incluida su base de datos SQLite.

## Cómo ejecutarlo

1. Descomprime la carpeta y ábrela en VS Code (*Archivo → Abrir carpeta…*).
2. Abre una terminal (*Terminal → Nueva terminal*) y escribe:
   ```
   npm start
   ```
3. Abre en el navegador: **http://localhost:3000**

Para detenerlo: `Ctrl + C` en la terminal.

### Cuentas de prueba

| Rol | Usuario | Contraseña |
|---|---|---|
| Alumno (aprobado) | `219000001` | `demo123` |
| Alumno (en revisión) | `219000002` | `demo123` |
| Caseta | `guardia` | `guardia123` |
| Administración | `admin` | `admin123` |

## Cómo hacer la demostración con un celular

1. Conecta la computadora y el celular a la **misma red Wi‑Fi**.
2. Al iniciar, la terminal muestra una dirección como `http://192.168.1.50:3000`. Ábrela en el celular e inicia sesión como alumno: ahí aparece el QR.
3. En la computadora, entra como `guardia` en `http://localhost:3000`, pulsa **Encender cámara** y apunta la webcam al celular.

> La cámara del navegador solo funciona en `localhost` o con HTTPS. Por eso el escáner se usa en la computadora del servidor. Si Windows pregunta por el Firewall al iniciar, permite el acceso en redes privadas.

Sin cámara también se puede: en la caseta, *¿Sin cámara?* permite leer el QR desde una foto o pegar su contenido.

## Qué hace cada sección

**Alumno**
- Registro con nombre, código, carrera, edad, correo, teléfono, vehículo (placas, marca, modelo, color) y 4 documentos: foto del vehículo, licencia, credencial y tarjeta de circulación.
- Mientras no esté aprobado no puede generar QR.
- Pase con QR firmado que se renueva cada 30 segundos, folio, estado *dentro / fuera* e historial de movimientos.

**Caseta (guardia)**
- Al iniciar turno, el guardia escribe su nombre: queda en cada registro (la cuenta es genérica, pero se sabe quién atendió).
- Escanea el QR y ve foto del vehículo, placas, color, nombre y documentos.
- El sistema sugiere *entrada* o *salida* según el estado del vehículo y no permite dos entradas seguidas.
- Botón **No coincide** si la moto o la persona no corresponden: queda como acceso denegado.
- Rechaza automáticamente QR vencidos (capturas de pantalla), falsificados, ajenos o de cuentas no aprobadas.
- Lista de vehículos dentro y movimientos del día.

**Administración**
- Resumen: vehículos dentro, entradas y denegados del día, gráfica por hora.
- Solicitudes: revisar documentos y aprobar o rechazar (con motivo que ve el alumno).
- Alumnos: buscar, suspender o reactivar, corregir una salida no escaneada.
- Bitácora: filtrar por fecha, movimiento, placas, alumno o guardia, y exportar a CSV (Excel).

## Alerta de robo posible: "¿Sigues en el CUT?"

1. Cuando un vehículo lleva **6 horas** dentro, al alumno le aparece en la app la pregunta *"Alerta de robo posible: ¿Sigues en el CUT?"* con tres opciones:
2. **Sí, sigo en el CUT** → no pasa nada y se le vuelve a preguntar dentro de otras 6 horas si sigue dentro.
3. **Salí sin registrar mi salida** → se aplica el protocolo de salida no registrada (ver abajo).
4. **No, y no saqué mi vehículo** → (después de confirmar) se activa una **alarma con sirena** en la caseta y en administración, con foto, placas, color y teléfono del alumno. El guardia busca el vehículo y registra qué encontró: *localizado*, *ya había salido sin registrar* (aplica el protocolo de abajo) o *no localizado / posible robo*. El alumno ve el resultado.
5. Si el vehículo sale normalmente por la caseta, la pregunta pendiente se cierra sola.
6. Si alguien escanea el QR de un vehículo con alerta activa, la caseta ve un aviso rojo.
7. Si el alumno no contesta en 30 minutos, la caseta lo ve como **sin respuesta**.

**Para presentarlo:** en *Administración → Alertas* pulsa **1 min (demostración)**. Registra una entrada, abre la cuenta del alumno y en poco más de un minuto aparece la pregunta. Al terminar, regrésalo a **6 horas**.

> En el prototipo, la pregunta aparece cuando el alumno tiene la app abierta (y como notificación del navegador si la permitió y usa `localhost`). Para que llegue con el celular bloqueado hace falta la versión con HTTPS y notificaciones push (o correo/SMS).

## Protocolo de salida no registrada

Registrar la salida en caseta es obligatorio. Si un vehículo sale sin registrarla:

1. **Se detecta** de tres formas: el alumno lo reporta en la alerta ("Salí sin registrar mi salida"); el guardia lo descubre al atender una alarma; o el alumno llega otro día y su vehículo sigue apareciendo "dentro". En ese último caso la caseta ve el aviso *Posible salida no registrada* y usa el botón **"Viene ENTRANDO: no registró su salida"**.
2. **Se corrige la bitácora**: se registra la salida con una nota que indica cómo se detectó.
3. **Se bloquea el acceso**: el alumno no puede generar su QR y, si lo intenta en caseta, se le niega el paso con el mensaje de acudir a administración.
4. **El alumno llena un formulario de aclaración** (9 preguntas) desde su app.
5. **Administración recibe el caso** en *Alertas → Accesos bloqueados*, con las respuestas del formulario. Después de hablar en persona con el alumno, anota sus comentarios y **reactiva** o **rechaza** el acceso. Si el alumno indica que su vehículo no está en su poder, el caso se marca en rojo por posible robo.

## Estructura del proyecto

```
acceso-cut/
├── server.js            Servidor, base de datos y toda la API
├── package.json
├── vendor/qrcode.js     Generador de códigos QR (MIT)
├── public/              Pantallas (HTML, CSS y JS del navegador)
│   ├── index.html       Inicio de sesión
│   ├── registro.html    Registro de alumno
│   ├── alumno.html      Pase QR del alumno
│   ├── guardia.html     Caseta con escáner
│   ├── admin.html       Administración
│   ├── css/estilos.css
│   ├── js/comun.js
│   ├── js/alertas.js    Alarmas de posible robo (caseta y administración)
│   └── vendor/html5-qrcode.min.js   Lector de QR con cámara (Apache 2.0)
└── datos/               Se crea al iniciar: base de datos, documentos subidos y clave secreta
```

Para empezar de cero (borra alumnos, registros y documentos): `npm run reiniciar`

## Seguridad que ya incluye el prototipo

- Contraseñas guardadas con *scrypt* (nunca en texto plano).
- QR firmado con HMAC y una clave secreta del servidor: no se puede fabricar ni reutilizar después de 30–60 s.
- Los documentos solo los ven el propio alumno, la caseta y administración.
- Los archivos se validan por su contenido real (JPG, PNG, WEBP o PDF), no solo por la extensión.

## Pendiente para la versión que use el CUT

- Servidor en la red de la universidad con **HTTPS**, para que los guardias escaneen desde un celular.
- Cuentas individuales de guardias (o al menos PIN por guardia) y cambio de contraseñas desde administración.
- Recuperación de contraseña por correo institucional.
- Aviso de privacidad formal (los documentos son datos personales).
- Profesores, personal administrativo y visitantes.
- Respaldo automático de la base de datos.
- Notificaciones push, correo o SMS para la alerta "¿Sigues en el CUT?" aunque el alumno no tenga la app abierta.
