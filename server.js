'use strict';
/*
 * AccesoCUT — prototipo de control de acceso vehicular con QR dinámico.
 * Sin dependencias externas: usa solo módulos incluidos en Node.js (22.13 o superior).
 *   - http        → servidor web
 *   - node:sqlite → base de datos (archivo datos/acceso-cut.db)
 *   - crypto      → contraseñas (scrypt) y firma de los códigos QR (HMAC)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { DatabaseSync } = require('node:sqlite');
const qrcode = require('./vendor/qrcode.js');

const PUERTO = Number(process.env.PORT) || 3000;
const VENTANA_QR = 30;                 // segundos que dura cada QR
const DURACION_SESION = 10 * 3600e3;   // 10 horas
const MAX_CUERPO = 30 * 1024 * 1024;   // 30 MB por petición (4 documentos)
const MAX_ARCHIVO = 6 * 1024 * 1024;   // 6 MB por documento

const DIR_PUBLICO = path.join(__dirname, 'public');
const DIR_DATOS = path.join(__dirname, 'datos');
const DIR_ARCHIVOS = path.join(DIR_DATOS, 'archivos');
fs.mkdirSync(DIR_ARCHIVOS, { recursive: true });

/* ───────────────────────── Utilidades ───────────────────────── */

function ahora(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
const hoy = () => ahora().slice(0, 10);
const nulo = (v) => (v === undefined || v === '' ? null : v);
const texto = (v, max = 120) => String(v ?? '').trim().slice(0, max);

function hashear(clave) {
  const sal = crypto.randomBytes(16).toString('hex');
  return `${sal}:${crypto.scryptSync(String(clave), sal, 32).toString('hex')}`;
}
function verificarClave(clave, guardado) {
  const [sal, hash] = String(guardado || '').split(':');
  if (!sal || !hash) return false;
  const calculado = crypto.scryptSync(String(clave ?? ''), sal, 32);
  return crypto.timingSafeEqual(calculado, Buffer.from(hash, 'hex'));
}

/* ───────────────────────── Base de datos ───────────────────────── */

const db = new DatabaseSync(path.join(DIR_DATOS, 'acceso-cut.db'));
// Migración: la versión anterior de la tabla alertas no admitía la respuesta "salí sin registrar"
{
  const def = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'alertas'`).get();
  if (def && !def.sql.includes('salida_reportada')) db.exec('ALTER TABLE alertas RENAME TO alertas_v1');
}

db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS usuarios (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    rol            TEXT NOT NULL CHECK (rol IN ('alumno','guardia','admin')),
    usuario        TEXT NOT NULL UNIQUE,          -- código de estudiante en el caso de alumnos
    clave_hash     TEXT NOT NULL,
    nombre         TEXT NOT NULL,
    codigo         TEXT,
    carrera        TEXT,
    edad           INTEGER,
    correo         TEXT,
    telefono       TEXT,
    estado         TEXT NOT NULL DEFAULT 'aprobado' CHECK (estado IN ('pendiente','aprobado','rechazado','suspendido')),
    motivo         TEXT,
    dentro         INTEGER NOT NULL DEFAULT 0,    -- 1 = su vehículo está dentro del campus
    creado         TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS vehiculos (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario_id     INTEGER NOT NULL REFERENCES usuarios(id),
    tipo           TEXT NOT NULL CHECK (tipo IN ('motocicleta','automovil')),
    placas         TEXT NOT NULL UNIQUE,
    marca          TEXT,
    modelo         TEXT,
    color          TEXT,
    foto_vehiculo  TEXT,
    licencia       TEXT,
    credencial     TEXT,
    tarjeta        TEXT
  );
  CREATE TABLE IF NOT EXISTS registros (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario_id     INTEGER REFERENCES usuarios(id),
    vehiculo_id    INTEGER REFERENCES vehiculos(id),
    tipo           TEXT NOT NULL CHECK (tipo IN ('entrada','salida','denegado')),
    fecha_hora     TEXT NOT NULL,
    guardia        TEXT,
    nota           TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_registros_fecha ON registros(fecha_hora);

  -- Verificaciones de permanencia y alertas de posible robo
  CREATE TABLE IF NOT EXISTS alertas (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario_id     INTEGER NOT NULL REFERENCES usuarios(id),
    vehiculo_id    INTEGER REFERENCES vehiculos(id),
    entrada_id     INTEGER NOT NULL REFERENCES registros(id), -- la entrada que se está verificando
    entrada        TEXT NOT NULL,                 -- fecha y hora de esa entrada
    creada         TEXT NOT NULL,                 -- cuándo se le preguntó al alumno
    estado         TEXT NOT NULL DEFAULT 'pendiente'
                   CHECK (estado IN ('pendiente','confirmada','activa','atendida','cerrada','salida_reportada')),
    respuesta      TEXT CHECK (respuesta IN ('si','no','salio')),
    respondida     TEXT,
    atendida_por   TEXT,
    atendida_en    TEXT,
    resolucion     TEXT,
    nota           TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_alertas_estado ON alertas(estado);
  -- Salidas no registradas: el acceso se bloquea hasta que administración revise el caso
  CREATE TABLE IF NOT EXISTS aclaraciones (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario_id     INTEGER NOT NULL REFERENCES usuarios(id),
    vehiculo_id    INTEGER REFERENCES vehiculos(id),
    alerta_id      INTEGER REFERENCES alertas(id),
    origen         TEXT NOT NULL CHECK (origen IN ('alumno','caseta')),
    detalle        TEXT,                          -- cómo se detectó
    creada         TEXT NOT NULL,
    estado         TEXT NOT NULL DEFAULT 'sin_formulario'
                   CHECK (estado IN ('sin_formulario','pendiente','aprobada','rechazada')),
    respuestas     TEXT,                          -- formulario del alumno (JSON)
    enviada        TEXT,
    revisada_por   TEXT,
    revisada_en    TEXT,
    comentario     TEXT
  );
  CREATE TABLE IF NOT EXISTS config (
    clave          TEXT PRIMARY KEY,
    valor          TEXT NOT NULL
  );
`);

const sql = {
  get: (s, ...p) => db.prepare(s).get(...p.map(nulo)),
  all: (s, ...p) => db.prepare(s).all(...p.map(nulo)),
  run: (s, ...p) => db.prepare(s).run(...p.map(nulo)),
};
if (sql.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'alertas_v1'`)) {
  db.exec(`INSERT INTO alertas SELECT * FROM alertas_v1; DROP TABLE alertas_v1;
    CREATE INDEX IF NOT EXISTS idx_alertas_estado ON alertas(estado);`);
}

// Secreto para firmar los QR y las sesiones (se genera una sola vez)
const ARCHIVO_SECRETO = path.join(DIR_DATOS, 'secreto.txt');
if (!fs.existsSync(ARCHIVO_SECRETO)) fs.writeFileSync(ARCHIVO_SECRETO, crypto.randomBytes(32).toString('hex'));
const SECRETO = fs.readFileSync(ARCHIVO_SECRETO, 'utf8').trim();

/* Datos de prueba: se crean solo la primera vez */
function imagenEjemplo(titulo, subtitulo, fondo) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="560" viewBox="0 0 800 560">
  <rect width="800" height="560" fill="${fondo}"/>
  <rect x="24" y="24" width="752" height="512" rx="20" fill="none" stroke="#ffffff" stroke-opacity=".35" stroke-width="3" stroke-dasharray="14 10"/>
  <text x="400" y="270" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="46" font-weight="700" fill="#fff">${titulo}</text>
  <text x="400" y="326" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="26" fill="#fff" fill-opacity=".8">${subtitulo}</text>
</svg>`;
}
function sembrar() {
  if (sql.get('SELECT COUNT(*) AS n FROM usuarios').n > 0) return;
  const t = ahora();
  sql.run(`INSERT INTO usuarios (rol, usuario, clave_hash, nombre, estado, creado) VALUES ('admin','admin',?,'Administración CUTonalá','aprobado',?)`, hashear('admin123'), t);
  sql.run(`INSERT INTO usuarios (rol, usuario, clave_hash, nombre, estado, creado) VALUES ('guardia','guardia',?,'Caseta de vigilancia','aprobado',?)`, hashear('guardia123'), t);

  const demo = [
    { codigo: '219000001', nombre: 'Alumno de Prueba', carrera: 'Ingeniería en Ciencias Computacionales', edad: 21, estado: 'aprobado',
      placas: 'ABC12D', marca: 'Italika', modelo: 'FT150', color: 'Rojo', fondo: '#9f1d20' },
    { codigo: '219000002', nombre: 'Aspirante en Revisión', carrera: 'Ingeniería en Diseño Molecular de Materiales', edad: 19, estado: 'pendiente',
      placas: 'XYZ98K', marca: 'Honda', modelo: 'Cargo 150', color: 'Azul', fondo: '#1e3a8a' },
  ];
  for (const d of demo) {
    const r = sql.run(`INSERT INTO usuarios (rol, usuario, clave_hash, nombre, codigo, carrera, edad, correo, telefono, estado, creado)
      VALUES ('alumno',?,?,?,?,?,?,?,?,?,?)`, d.codigo, hashear('demo123'), d.nombre, d.codigo, d.carrera, d.edad,
      `${d.codigo}@alumnos.udg.mx`, '3300000000', d.estado, t);
    const archivos = {};
    for (const [campo, titulo] of [['foto_vehiculo', 'Foto de la moto'], ['licencia', 'Licencia'], ['credencial', 'Credencial UdeG'], ['tarjeta', 'Tarjeta de circulación']]) {
      const nombre = `${crypto.randomBytes(10).toString('hex')}.svg`;
      fs.writeFileSync(path.join(DIR_ARCHIVOS, nombre), imagenEjemplo(titulo, `Ejemplo · ${d.placas}`, d.fondo));
      archivos[campo] = nombre;
    }
    sql.run(`INSERT INTO vehiculos (usuario_id, tipo, placas, marca, modelo, color, foto_vehiculo, licencia, credencial, tarjeta)
      VALUES (?, 'motocicleta', ?, ?, ?, ?, ?, ?, ?, ?)`, r.lastInsertRowid, d.placas, d.marca, d.modelo, d.color,
      archivos.foto_vehiculo, archivos.licencia, archivos.credencial, archivos.tarjeta);
  }
}
sembrar();

/* ───────────────────────── Sesiones ───────────────────────── */

const sesiones = new Map(); // id → { usuario, guardia, escaneo, expira }

function leerCookies(req) {
  const out = {};
  for (const parte of (req.headers.cookie || '').split(';')) {
    const i = parte.indexOf('=');
    if (i > 0) out[parte.slice(0, i).trim()] = decodeURIComponent(parte.slice(i + 1).trim());
  }
  return out;
}
function obtenerSesion(req) {
  const id = leerCookies(req).sid;
  const s = id && sesiones.get(id);
  if (!s) return null;
  if (s.expira < Date.now()) { sesiones.delete(id); return null; }
  s.expira = Date.now() + DURACION_SESION;
  return s;
}
function crearSesion(res, usuario) {
  const id = crypto.randomBytes(24).toString('hex');
  sesiones.set(id, { id, usuario, expira: Date.now() + DURACION_SESION });
  res.setHeader('Set-Cookie', `sid=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${DURACION_SESION / 1000}`);
}
function cerrarSesion(req, res) {
  const id = leerCookies(req).sid;
  if (id) sesiones.delete(id);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
}
setInterval(() => { const t = Date.now(); for (const [k, s] of sesiones) if (s.expira < t) sesiones.delete(k); }, 600e3).unref();

/* ───────────────────────── QR dinámico ─────────────────────────
 * Contenido del QR:  CUTQR|<id alumno>|<ventana de tiempo>|<firma>
 * La firma es un HMAC con el secreto del servidor, así que no se puede
 * falsificar, y cambia cada 30 s, así que una captura de pantalla caduca. */

const ventanaActual = () => Math.floor(Date.now() / 1000 / VENTANA_QR);
const firmar = (uid, ventana) => crypto.createHmac('sha256', SECRETO).update(`${uid}.${ventana}`).digest('hex').slice(0, 16);

function generarQR(uid) {
  const ventana = ventanaActual();
  const contenido = `CUTQR|${uid}|${ventana}|${firmar(uid, ventana)}`;
  const qr = qrcode(0, 'M');
  qr.addData(contenido);
  qr.make();
  return { svg: qr.createSvgTag({ cellSize: 8, margin: 2, scalable: true }), expira: (ventana + 1) * VENTANA_QR * 1000, codigoCorto: contenido.slice(-6).toUpperCase() };
}
function validarQR(contenido) {
  const partes = String(contenido || '').trim().split('|');
  if (partes.length !== 4 || partes[0] !== 'CUTQR') return { error: 'Este código QR no pertenece al sistema de acceso.' };
  const uid = Number(partes[1]);
  const ventana = Number(partes[2]);
  if (!Number.isInteger(uid) || !Number.isInteger(ventana)) return { error: 'Código QR dañado.' };
  const esperado = Buffer.from(firmar(uid, ventana));
  const recibido = Buffer.from(String(partes[3]).padEnd(16, '0').slice(0, 16));
  if (!crypto.timingSafeEqual(esperado, recibido)) return { error: 'Código QR alterado o falsificado.', uid, sospechoso: true };
  const actual = ventanaActual();
  if (ventana > actual || ventana < actual - 1) return { error: 'Código QR vencido (posible captura de pantalla). Pide al alumno que muestre el código en vivo.', uid };
  return { uid };
}

/* ───────────────────────── Archivos subidos ─────────────────────────
 * El navegador manda cada documento como data URL (base64). Se valida el tipo
 * por su contenido real (firma de bytes), no solo por la extensión. */

const FIRMAS = [
  { ext: 'jpg', mime: 'image/jpeg', ok: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'png', mime: 'image/png', ok: (b) => b.subarray(0, 4).toString('hex') === '89504e47' },
  { ext: 'webp', mime: 'image/webp', ok: (b) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' },
  { ext: 'pdf', mime: 'application/pdf', ok: (b) => b.subarray(0, 5).toString() === '%PDF-' },
];
const TIPOS_MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf', svg: 'image/svg+xml' };

function guardarArchivo(dataUrl, etiqueta) {
  const m = /^data:([\w/+.-]+);base64,(.+)$/s.exec(String(dataUrl || ''));
  if (!m) throw new Error(`Falta el archivo: ${etiqueta}.`);
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length > MAX_ARCHIVO) throw new Error(`${etiqueta}: el archivo pesa más de 6 MB.`);
  const tipo = FIRMAS.find((f) => f.ok(bytes));
  if (!tipo) throw new Error(`${etiqueta}: solo se aceptan imágenes JPG, PNG, WEBP o archivos PDF.`);
  const nombre = `${crypto.randomBytes(12).toString('hex')}.${tipo.ext}`;
  fs.writeFileSync(path.join(DIR_ARCHIVOS, nombre), bytes);
  return nombre;
}

/* ───────────────────────── Consultas comunes ───────────────────────── */

const CAMPOS_ALUMNO = `u.id, u.nombre, u.codigo, u.carrera, u.edad, u.correo, u.telefono, u.estado, u.motivo, u.dentro, u.creado,
  v.id AS vehiculo_id, v.tipo AS vehiculo_tipo, v.placas, v.marca, v.modelo, v.color,
  v.foto_vehiculo, v.licencia, v.credencial, v.tarjeta`;

const alumnoPorId = (id) => sql.get(`SELECT ${CAMPOS_ALUMNO} FROM usuarios u LEFT JOIN vehiculos v ON v.usuario_id = u.id WHERE u.id = ? AND u.rol = 'alumno'`, id);
const folio = (id) => `CUT-${String(id).padStart(5, '0')}`;

function conFolio(a) { return a && { ...a, folio: folio(a.id) }; }

function registrar(tipo, alumno, guardia, nota) {
  const fecha = ahora();
  sql.run('INSERT INTO registros (usuario_id, vehiculo_id, tipo, fecha_hora, guardia, nota) VALUES (?,?,?,?,?,?)',
    alumno?.id, alumno?.vehiculo_id, tipo, fecha, guardia, nota);
  if (tipo === 'entrada') sql.run('UPDATE usuarios SET dentro = 1 WHERE id = ?', alumno.id);
  if (tipo === 'salida') {
    sql.run('UPDATE usuarios SET dentro = 0 WHERE id = ?', alumno.id);
    // Si salió normalmente, ya no tiene caso preguntarle si sigue en el CUT
    sql.run(`UPDATE alertas SET estado = 'cerrada', nota = 'El vehículo salió por la caseta' WHERE usuario_id = ? AND estado = 'pendiente'`, alumno.id);
  }
  return fecha;
}

const CONSULTA_REGISTROS = `SELECT r.id, r.tipo, r.fecha_hora, r.guardia, r.nota, u.id AS usuario_id, u.nombre, u.codigo,
  v.placas, v.tipo AS vehiculo_tipo, v.color, v.marca
  FROM registros r LEFT JOIN usuarios u ON u.id = r.usuario_id LEFT JOIN vehiculos v ON v.id = r.vehiculo_id`;

function vehiculosDentro() {
  return sql.all(`SELECT u.id, u.nombre, u.codigo, v.placas, v.tipo AS vehiculo_tipo, v.marca, v.color,
    (SELECT fecha_hora FROM registros r WHERE r.usuario_id = u.id AND r.tipo = 'entrada' ORDER BY r.id DESC LIMIT 1) AS desde
    FROM usuarios u JOIN vehiculos v ON v.usuario_id = u.id WHERE u.dentro = 1 ORDER BY desde DESC`);
}

/* ───────────────────────── Verificación de permanencia ─────────────────────────
 * Cuando un vehículo lleva cierto tiempo dentro (6 horas por defecto), se le
 * pregunta al alumno "¿Sigues en el CUT?". Si responde que NO, se activa una
 * alerta de posible robo para la caseta y administración. Si responde que SÍ,
 * se le vuelve a preguntar cuando pase otra vez el mismo tiempo. */

const MINUTOS_SIN_RESPUESTA = 30; // a partir de aquí la caseta lo ve como "sin respuesta"
const aMs = (fechaHora) => new Date(String(fechaHora).replace(' ', 'T')).getTime();
const minutosDesde = (fechaHora) => Math.max(0, Math.floor((Date.now() - aMs(fechaHora)) / 60000));

function umbralMinutos() {
  const fila = sql.get(`SELECT valor FROM config WHERE clave = 'umbral_minutos'`);
  return fila ? Number(fila.valor) : 360;
}

function revisarPermanencia() {
  const umbral = umbralMinutos() * 60000;
  const dentro = sql.all(`SELECT u.id, v.id AS vehiculo_id, r.id AS entrada_id, r.fecha_hora AS entrada
      FROM usuarios u JOIN vehiculos v ON v.usuario_id = u.id
      JOIN registros r ON r.id = (SELECT MAX(id) FROM registros WHERE usuario_id = u.id AND tipo = 'entrada')
      WHERE u.dentro = 1`);
  for (const d of dentro) {
    const ultima = sql.get('SELECT * FROM alertas WHERE entrada_id = ? ORDER BY id DESC LIMIT 1', d.entrada_id);
    let desde;
    if (!ultima) desde = aMs(d.entrada);                                            // primera vez: desde la entrada
    else if (ultima.estado === 'confirmada') desde = aMs(ultima.respondida);         // dijo que sí: desde su respuesta
    else if (ultima.estado === 'atendida') desde = aMs(ultima.atendida_en);          // el guardia lo localizó
    else continue;                                                                   // pendiente o activa: ya está en curso
    if (Date.now() - desde >= umbral) {
      sql.run(`INSERT INTO alertas (usuario_id, vehiculo_id, entrada_id, entrada, creada, estado) VALUES (?,?,?,?,?, 'pendiente')`,
        d.id, d.vehiculo_id, d.entrada_id, d.entrada, ahora());
    }
  }
}
setInterval(() => { try { revisarPermanencia(); } catch (e) { console.error(e); } }, 15000).unref();

const CONSULTA_ALERTAS = `SELECT a.*, u.nombre, u.codigo, u.telefono, u.correo, u.carrera,
  v.placas, v.tipo AS vehiculo_tipo, v.marca, v.modelo, v.color, v.foto_vehiculo
  FROM alertas a JOIN usuarios u ON u.id = a.usuario_id LEFT JOIN vehiculos v ON v.id = a.vehiculo_id`;

const RESOLUCIONES = {
  localizado: 'Vehículo localizado en el estacionamiento',
  salio: 'Ya había salido sin registrar su salida (acceso bloqueado)',
  no_localizado: 'Vehículo NO localizado: posible robo',
};

function conTiempos(a) {
  return {
    ...a,
    folio: folio(a.usuario_id),
    minutosDentro: minutosDesde(a.entrada),
    minutosEsperando: minutosDesde(a.creada),
    sinRespuesta: a.estado === 'pendiente' && minutosDesde(a.creada) >= MINUTOS_SIN_RESPUESTA,
    resolucionTexto: RESOLUCIONES[a.resolucion] || null,
  };
}
const MOTIVO_BLOQUEO = 'Salida no registrada en caseta. Llena el formulario de aclaración y acude a administración para reactivar tu acceso.';

// Corrige la bitácora, bloquea el acceso y abre el caso para administración
function bloquearPorSalidaNoRegistrada(alumno, { origen, quien, nota, alertaId = null }) {
  if (alumno.dentro) registrar('salida', alumno, quien, nota);
  sql.run(`UPDATE usuarios SET estado = 'suspendido', motivo = ? WHERE id = ?`, MOTIVO_BLOQUEO, alumno.id);
  const abierta = sql.get(`SELECT id FROM aclaraciones WHERE usuario_id = ? AND estado IN ('sin_formulario','pendiente')`, alumno.id);
  if (!abierta) {
    sql.run(`INSERT INTO aclaraciones (usuario_id, vehiculo_id, alerta_id, origen, detalle, creada) VALUES (?,?,?,?,?,?)`,
      alumno.id, alumno.vehiculo_id, alertaId, origen, nota, ahora());
  }
}

const CONSULTA_ACLARACIONES = `SELECT c.*, u.nombre, u.codigo, u.telefono, u.correo, u.carrera,
  v.placas, v.tipo AS vehiculo_tipo, v.marca, v.modelo, v.color, v.foto_vehiculo
  FROM aclaraciones c JOIN usuarios u ON u.id = c.usuario_id LEFT JOIN vehiculos v ON v.id = c.vehiculo_id`;
const leerAclaracion = (c) => c && { ...c, respuestas: c.respuestas ? JSON.parse(c.respuestas) : null, folio: folio(c.usuario_id) };

const alertaActivaDe = (uid) => sql.get(`${CONSULTA_ALERTAS} WHERE a.usuario_id = ? AND a.estado = 'activa' ORDER BY a.id DESC LIMIT 1`, uid);

/* ───────────────────────── Rutas de la API ───────────────────────── */

class ErrorHttp extends Error { constructor(estado, mensaje) { super(mensaje); this.estado = estado; } }
const fallar = (estado, mensaje) => { throw new ErrorHttp(estado, mensaje); };

function exigir(ctx, ...roles) {
  if (!ctx.sesion) fallar(401, 'Tu sesión terminó. Vuelve a iniciar sesión.');
  if (roles.length && !roles.includes(ctx.sesion.usuario.rol)) fallar(403, 'No tienes permiso para esta sección.');
  return ctx.sesion.usuario;
}

const rutas = [];
const ruta = (metodo, patron, manejador) => {
  const claves = [];
  const re = new RegExp('^' + patron.replace(/:(\w+)/g, (_, k) => { claves.push(k); return '([^/]+)'; }) + '$');
  rutas.push({ metodo, re, claves, manejador });
};

// ── Sesión ──
ruta('POST', '/api/login', (ctx) => {
  const usuario = texto(ctx.cuerpo.usuario, 40);
  const u = sql.get('SELECT * FROM usuarios WHERE usuario = ?', usuario);
  if (!u || !verificarClave(ctx.cuerpo.clave, u.clave_hash)) fallar(401, 'Usuario o contraseña incorrectos.');
  crearSesion(ctx.res, { id: u.id, rol: u.rol, nombre: u.nombre });
  return { rol: u.rol };
});
ruta('POST', '/api/logout', (ctx) => { cerrarSesion(ctx.req, ctx.res); return { ok: true }; });
ruta('GET', '/api/me', (ctx) => {
  const u = exigir(ctx);
  return { ...u, turno: ctx.sesion.guardia || null };
});

// ── Registro de alumnos ──
ruta('POST', '/api/registro', (ctx) => {
  const b = ctx.cuerpo;
  const d = {
    nombre: texto(b.nombre, 100), codigo: texto(b.codigo, 12), carrera: texto(b.carrera, 120),
    edad: Number(b.edad) || null, correo: texto(b.correo, 120).toLowerCase(), telefono: texto(b.telefono, 15),
    tipo: b.tipo === 'automovil' ? 'automovil' : 'motocicleta',
    placas: texto(b.placas, 10).toUpperCase().replace(/[\s-]/g, ''),
    marca: texto(b.marca, 40), modelo: texto(b.modelo, 40), color: texto(b.color, 30),
  };
  if (d.nombre.length < 5) fallar(400, 'Escribe tu nombre completo.');
  if (!/^\d{7,10}$/.test(d.codigo)) fallar(400, 'El código de estudiante debe tener entre 7 y 10 dígitos.');
  if (!d.carrera) fallar(400, 'Selecciona tu carrera.');
  if (d.edad !== null && (d.edad < 15 || d.edad > 99)) fallar(400, 'La edad no es válida.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.correo)) fallar(400, 'El correo no es válido.');
  if (!/^[A-Z0-9]{5,8}$/.test(d.placas)) fallar(400, 'Las placas deben tener de 5 a 8 letras o números.');
  if (!d.marca || !d.color) fallar(400, 'Indica la marca y el color del vehículo.');
  if (String(b.clave || '').length < 6) fallar(400, 'La contraseña debe tener al menos 6 caracteres.');
  if (sql.get('SELECT 1 FROM usuarios WHERE usuario = ?', d.codigo)) fallar(409, 'Ese código de estudiante ya está registrado.');
  if (sql.get('SELECT 1 FROM vehiculos WHERE placas = ?', d.placas)) fallar(409, 'Esas placas ya están registradas por otra cuenta. Acude a la administración si es un error.');

  const docs = b.documentos || {};
  const guardados = [];
  try {
    for (const [campo, etiqueta] of [['foto_vehiculo', 'Foto del vehículo'], ['licencia', 'Licencia de conducir'], ['credencial', 'Credencial de estudiante'], ['tarjeta', 'Tarjeta de circulación']]) {
      guardados.push([campo, guardarArchivo(docs[campo], etiqueta)]);
    }
  } catch (e) {
    guardados.forEach(([, n]) => fs.rm(path.join(DIR_ARCHIVOS, n), () => {}));
    fallar(400, e.message);
  }
  const f = Object.fromEntries(guardados);
  const r = sql.run(`INSERT INTO usuarios (rol, usuario, clave_hash, nombre, codigo, carrera, edad, correo, telefono, estado, creado)
    VALUES ('alumno',?,?,?,?,?,?,?,?,'pendiente',?)`, d.codigo, hashear(b.clave), d.nombre, d.codigo, d.carrera, d.edad, d.correo, d.telefono, ahora());
  sql.run(`INSERT INTO vehiculos (usuario_id, tipo, placas, marca, modelo, color, foto_vehiculo, licencia, credencial, tarjeta)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, r.lastInsertRowid, d.tipo, d.placas, d.marca, d.modelo, d.color, f.foto_vehiculo, f.licencia, f.credencial, f.tarjeta);
  return { ok: true, folio: folio(r.lastInsertRowid) };
});

// ── Alumno ──
ruta('GET', '/api/alumno/perfil', (ctx) => {
  const u = exigir(ctx, 'alumno');
  const historial = sql.all(`${CONSULTA_REGISTROS} WHERE r.usuario_id = ? ORDER BY r.id DESC LIMIT 12`, u.id);
  // La verificación más reciente que le importa al alumno: pendiente, activa o recién atendida
  // (el resultado de una alerta atendida solo se muestra durante esa misma estancia, máximo 12 h)
  const alerta = sql.get(`${CONSULTA_ALERTAS} WHERE a.usuario_id = ? AND (a.estado IN ('pendiente','activa')
      OR (a.estado = 'atendida' AND a.atendida_en >= ?
          AND a.entrada_id = (SELECT MAX(id) FROM registros WHERE usuario_id = a.usuario_id AND tipo = 'entrada')))
      ORDER BY a.id DESC LIMIT 1`,
    u.id, ahora(new Date(Date.now() - 12 * 3600e3)));
  const a = alumnoPorId(u.id);
  const aclaracion = a.estado === 'suspendido'
    ? leerAclaracion(sql.get(`${CONSULTA_ACLARACIONES} WHERE c.usuario_id = ? ORDER BY c.id DESC LIMIT 1`, u.id))
    : null;
  return { alumno: conFolio(a), historial, alerta: alerta && alerta.estado !== 'salida_reportada' ? conTiempos(alerta) : null, aclaracion };
});
ruta('POST', '/api/alumno/verificacion', (ctx) => {
  const u = exigir(ctx, 'alumno');
  const respuesta = ctx.cuerpo.respuesta;
  if (!['si', 'no', 'salio'].includes(respuesta)) fallar(400, 'Respuesta no válida.');
  const a = sql.get(`SELECT * FROM alertas WHERE id = ? AND usuario_id = ?`, Number(ctx.cuerpo.id), u.id);
  if (!a) fallar(404, 'No se encontró la verificación.');
  if (a.estado !== 'pendiente') fallar(409, 'Esta verificación ya fue contestada.');
  const estado = { si: 'confirmada', no: 'activa', salio: 'salida_reportada' }[respuesta];
  sql.run(`UPDATE alertas SET respuesta = ?, respondida = ?, estado = ? WHERE id = ?`, respuesta, ahora(), estado, a.id);
  if (respuesta === 'salio') {
    bloquearPorSalidaNoRegistrada(alumnoPorId(u.id), { origen: 'alumno', quien: 'Sistema', alertaId: a.id,
      nota: 'Salida no registrada en caseta (reportada por el alumno)' });
  }
  return { ok: true, estado };
});
ruta('POST', '/api/alumno/aclaracion', (ctx) => {
  const u = exigir(ctx, 'alumno');
  const c = sql.get(`SELECT * FROM aclaraciones WHERE usuario_id = ? AND estado = 'sin_formulario' ORDER BY id DESC LIMIT 1`, u.id);
  if (!c) fallar(409, 'No tienes un formulario pendiente.');
  const b = ctx.cuerpo;
  const opcion = (v, validas, msg) => { if (!validas.includes(v)) fallar(400, msg); return v; };
  const r = {
    fecha_salida: texto(b.fecha_salida, 16),
    acceso: opcion(b.acceso, ['principal', 'otro', 'no_recuerdo'], 'Indica por qué acceso saliste.'),
    conductor: opcion(b.conductor, ['yo', 'otra'], 'Indica quién manejaba.'),
    conductor_nombre: texto(b.conductor_nombre, 100),
    guardia_presente: opcion(b.guardia_presente, ['si', 'no', 'no_recuerdo'], 'Indica si había un guardia.'),
    razon: opcion(b.razon, ['sin_guardia', 'no_pidio', 'prisa', 'celular', 'otro'], 'Indica por qué no se registró la salida.'),
    en_poder: opcion(b.en_poder, ['si', 'no'], 'Indica si tu vehículo está en tu poder.'),
    descripcion: texto(b.descripcion, 600),
    telefono: texto(b.telefono, 15),
    declaro: b.declaro === true,
  };
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(r.fecha_salida)) fallar(400, 'Indica el día y la hora aproximada de tu salida.');
  if (r.fecha_salida.replace('T', ' ') > ahora().slice(0, 16)) fallar(400, 'La fecha de salida no puede ser en el futuro.');
  if (r.conductor === 'otra' && r.conductor_nombre.length < 5) fallar(400, 'Escribe el nombre completo de quien manejaba.');
  if (r.descripcion.length < 15) fallar(400, 'Describe brevemente lo que pasó (al menos 15 caracteres).');
  if (!/^\d{10}$/.test(r.telefono)) fallar(400, 'El teléfono debe tener 10 dígitos.');
  if (!r.declaro) fallar(400, 'Debes aceptar la declaración para enviar el formulario.');
  sql.run(`UPDATE aclaraciones SET respuestas = ?, enviada = ?, estado = 'pendiente' WHERE id = ?`, JSON.stringify(r), ahora(), c.id);
  return { ok: true };
});
ruta('GET', '/api/alumno/qr', (ctx) => {
  const u = exigir(ctx, 'alumno');
  const a = alumnoPorId(u.id);
  if (a.estado !== 'aprobado') fallar(403, 'Tu cuenta aún no está aprobada.');
  return { ...generarQR(u.id), servidor: Date.now(), ventana: VENTANA_QR, dentro: a.dentro };
});

// ── Guardia ──
ruta('POST', '/api/guardia/turno', (ctx) => {
  exigir(ctx, 'guardia', 'admin');
  const nombre = texto(ctx.cuerpo.nombre, 60);
  if (nombre.length < 3) fallar(400, 'Escribe tu nombre para iniciar el turno.');
  ctx.sesion.guardia = nombre;
  return { turno: nombre };
});
ruta('POST', '/api/guardia/escanear', (ctx) => {
  const u = exigir(ctx, 'guardia', 'admin');
  const guardia = ctx.sesion.guardia || u.nombre;
  const v = validarQR(ctx.cuerpo.codigo);
  const alumno = v.uid ? alumnoPorId(v.uid) : null;
  if (v.error) {
    if (alumno) registrar('denegado', alumno, guardia, v.error);
    fallar(400, v.error);
  }
  if (!alumno) fallar(404, 'El alumno de este código ya no existe.');
  if (alumno.estado !== 'aprobado') {
    const bloqueoSalida = alumno.estado === 'suspendido' && alumno.motivo === MOTIVO_BLOQUEO;
    registrar('denegado', alumno, guardia, bloqueoSalida ? 'Acceso bloqueado por salida no registrada' : `Cuenta ${alumno.estado}`);
    fallar(403, bloqueoSalida
      ? `Acceso bloqueado (${alumno.placas}): salió sin registrar su salida. Debe acudir a administración para reactivarlo.`
      : `La cuenta de este alumno está ${alumno.estado}. No tiene acceso.`);
  }
  ctx.sesion.escaneo = { uid: alumno.id, en: Date.now() };
  const alerta = alertaActivaDe(alumno.id);
  // Si sigue "dentro" desde hace mucho, probablemente salió sin registrar y ahora viene entrando
  const ultEntrada = alumno.dentro ? sql.get(`SELECT fecha_hora AS f FROM registros WHERE usuario_id = ? AND tipo = 'entrada' ORDER BY id DESC LIMIT 1`, alumno.id).f : null;
  return {
    alumno: conFolio(alumno), accion: alumno.dentro ? 'salida' : 'entrada', alerta: alerta ? conTiempos(alerta) : null,
    entradaAbierta: ultEntrada ? { fecha: ultEntrada, horas: Math.floor(minutosDesde(ultEntrada) / 60), otroDia: ultEntrada.slice(0, 10) !== hoy() } : null,
  };
});
ruta('POST', '/api/guardia/registrar', (ctx) => {
  const u = exigir(ctx, 'guardia', 'admin');
  const e = ctx.sesion.escaneo;
  if (!e || Date.now() - e.en > 120e3) fallar(400, 'Pasaron más de 2 minutos desde el escaneo. Vuelve a escanear el código.');
  const tipo = ctx.cuerpo.tipo;
  const alumno = alumnoPorId(e.uid);
  const guardia = ctx.sesion.guardia || u.nombre;
  if (tipo === 'denegado') {
    registrar('denegado', alumno, guardia, texto(ctx.cuerpo.nota, 200) || 'Rechazado por el guardia en la revisión visual');
    delete ctx.sesion.escaneo;
    return { ok: true, tipo };
  }
  if (!['entrada', 'salida'].includes(tipo)) fallar(400, 'Movimiento no válido.');
  if (tipo === 'entrada' && alumno.dentro) fallar(409, 'Este vehículo ya tiene una entrada sin salida registrada.');
  if (tipo === 'salida' && !alumno.dentro) fallar(409, 'Este vehículo no tiene una entrada registrada.');
  const fecha = registrar(tipo, alumno, guardia, null);
  delete ctx.sesion.escaneo;
  return { ok: true, tipo, fecha };
});
ruta('POST', '/api/guardia/salida-no-registrada', (ctx) => {
  const u = exigir(ctx, 'guardia', 'admin');
  const e = ctx.sesion.escaneo;
  if (!e || Date.now() - e.en > 120e3) fallar(400, 'Pasaron más de 2 minutos desde el escaneo. Vuelve a escanear el código.');
  const alumno = alumnoPorId(e.uid);
  if (!alumno.dentro) fallar(409, 'Este vehículo no tiene una entrada abierta.');
  const quien = ctx.sesion.guardia || u.nombre;
  bloquearPorSalidaNoRegistrada(alumno, { origen: 'caseta', quien,
    nota: 'Salida no registrada en caseta (detectada al intentar ingresar de nuevo)' });
  registrar('denegado', alumnoPorId(alumno.id), quien, 'Acceso bloqueado por salida no registrada');
  delete ctx.sesion.escaneo;
  return { ok: true };
});
ruta('GET', '/api/guardia/panel', (ctx) => {
  exigir(ctx, 'guardia', 'admin');
  return {
    dentro: vehiculosDentro(),
    recientes: sql.all(`${CONSULTA_REGISTROS} WHERE r.fecha_hora LIKE ? ORDER BY r.id DESC LIMIT 15`, `${hoy()}%`),
  };
});

// ── Alertas (caseta y administración) ──
ruta('GET', '/api/alertas', (ctx) => {
  exigir(ctx, 'guardia', 'admin');
  return {
    activas: sql.all(`${CONSULTA_ALERTAS} WHERE a.estado = 'activa' ORDER BY a.id`).map(conTiempos),
    pendientes: sql.all(`${CONSULTA_ALERTAS} WHERE a.estado = 'pendiente' ORDER BY a.id`).map(conTiempos),
    umbralMinutos: umbralMinutos(),
    reactivaciones: sql.get(`SELECT COUNT(*) AS n FROM aclaraciones WHERE estado IN ('sin_formulario','pendiente')`).n,
  };
});
ruta('POST', '/api/alertas/:id/atender', (ctx) => {
  const u = exigir(ctx, 'guardia', 'admin');
  const quien = ctx.sesion.guardia || u.nombre;
  const resolucion = ctx.cuerpo.resolucion;
  if (!RESOLUCIONES[resolucion]) fallar(400, 'Selecciona qué se encontró.');
  const a = sql.get(`SELECT * FROM alertas WHERE id = ?`, Number(ctx.params.id));
  if (!a) fallar(404, 'Alerta no encontrada.');
  if (a.estado !== 'activa') fallar(409, 'Esta alerta ya fue atendida.');
  const nota = texto(ctx.cuerpo.nota, 300) || null;
  sql.run(`UPDATE alertas SET estado = 'atendida', atendida_por = ?, atendida_en = ?, resolucion = ?, nota = ? WHERE id = ?`,
    quien, ahora(), resolucion, nota, a.id);
  // Si el vehículo ya no está en el campus, se registra su salida para que la bitácora quede correcta
  const alumno = alumnoPorId(a.usuario_id);
  if (resolucion === 'salio') {
    bloquearPorSalidaNoRegistrada(alumno, { origen: 'caseta', quien, alertaId: a.id,
      nota: 'Salida no registrada en caseta (detectada al atender una alerta de permanencia)' });
  } else if (resolucion === 'no_localizado' && alumno.dentro) {
    registrar('salida', alumno, quien, 'Vehículo no localizado durante alerta de posible robo');
  }
  return { ok: true };
});

// ── Administración ──
ruta('GET', '/api/admin/alertas', (ctx) => {
  exigir(ctx, 'admin');
  return sql.all(`${CONSULTA_ALERTAS} ORDER BY a.id DESC LIMIT 300`).map(conTiempos);
});
ruta('GET', '/api/admin/aclaraciones', (ctx) => {
  exigir(ctx, 'admin');
  return {
    abiertas: sql.all(`${CONSULTA_ACLARACIONES} WHERE c.estado IN ('sin_formulario','pendiente') ORDER BY c.estado = 'sin_formulario', c.id`).map(leerAclaracion),
    cerradas: sql.all(`${CONSULTA_ACLARACIONES} WHERE c.estado IN ('aprobada','rechazada') ORDER BY c.revisada_en DESC LIMIT 30`).map(leerAclaracion),
  };
});
ruta('POST', '/api/admin/aclaraciones/:id', (ctx) => {
  const u = exigir(ctx, 'admin');
  const decision = ctx.cuerpo.decision;
  if (!['aprobar', 'rechazar'].includes(decision)) fallar(400, 'Decisión no válida.');
  const comentario = texto(ctx.cuerpo.comentario, 400);
  if (comentario.length < 5) fallar(400, 'Anota un comentario de la plática con el alumno.');
  const c = sql.get(`SELECT * FROM aclaraciones WHERE id = ?`, Number(ctx.params.id));
  if (!c) fallar(404, 'Caso no encontrado.');
  if (!['sin_formulario', 'pendiente'].includes(c.estado)) fallar(409, 'Este caso ya fue resuelto.');
  sql.run(`UPDATE aclaraciones SET estado = ?, revisada_por = ?, revisada_en = ?, comentario = ? WHERE id = ?`,
    decision === 'aprobar' ? 'aprobada' : 'rechazada', u.nombre, ahora(), comentario, c.id);
  if (decision === 'aprobar') sql.run(`UPDATE usuarios SET estado = 'aprobado', motivo = NULL WHERE id = ?`, c.usuario_id);
  else sql.run(`UPDATE usuarios SET motivo = ? WHERE id = ?`, `Reactivación rechazada: ${comentario}`, c.usuario_id);
  return { ok: true };
});
ruta('GET', '/api/admin/config', (ctx) => { exigir(ctx, 'admin'); return { umbralMinutos: umbralMinutos() }; });
ruta('POST', '/api/admin/config', (ctx) => {
  exigir(ctx, 'admin');
  const minutos = Math.round(Number(ctx.cuerpo.umbralMinutos));
  if (!Number.isFinite(minutos) || minutos < 1 || minutos > 1440) fallar(400, 'El tiempo debe estar entre 1 minuto y 24 horas.');
  sql.run(`INSERT INTO config (clave, valor) VALUES ('umbral_minutos', ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor`, String(minutos));
  revisarPermanencia();
  return { umbralMinutos: minutos };
});
ruta('GET', '/api/admin/resumen', (ctx) => {
  exigir(ctx, 'admin');
  const d = `${hoy()}%`;
  const cuenta = (s, ...p) => sql.get(s, ...p).n;
  const porHora = Array.from({ length: 24 }, (_, h) => ({ hora: h, entradas: 0, salidas: 0 }));
  for (const r of sql.all(`SELECT CAST(substr(fecha_hora, 12, 2) AS INTEGER) AS h, tipo, COUNT(*) AS n FROM registros
      WHERE fecha_hora LIKE ? AND tipo IN ('entrada','salida') GROUP BY h, tipo`, d)) {
    porHora[r.h][r.tipo === 'entrada' ? 'entradas' : 'salidas'] = r.n;
  }
  return {
    aprobados: cuenta(`SELECT COUNT(*) AS n FROM usuarios WHERE rol='alumno' AND estado='aprobado'`),
    pendientes: cuenta(`SELECT COUNT(*) AS n FROM usuarios WHERE rol='alumno' AND estado='pendiente'`),
    dentroAhora: cuenta(`SELECT COUNT(*) AS n FROM usuarios WHERE dentro=1`),
    entradasHoy: cuenta(`SELECT COUNT(*) AS n FROM registros WHERE tipo='entrada' AND fecha_hora LIKE ?`, d),
    denegadosHoy: cuenta(`SELECT COUNT(*) AS n FROM registros WHERE tipo='denegado' AND fecha_hora LIKE ?`, d),
    alertasActivas: cuenta(`SELECT COUNT(*) AS n FROM alertas WHERE estado='activa'`),
    reactivaciones: cuenta(`SELECT COUNT(*) AS n FROM aclaraciones WHERE estado IN ('sin_formulario','pendiente')`),
    porHora,
    dentro: vehiculosDentro(),
    denegados: sql.all(`${CONSULTA_REGISTROS} WHERE r.tipo='denegado' ORDER BY r.id DESC LIMIT 6`),
  };
});
ruta('GET', '/api/admin/usuarios', (ctx) => {
  exigir(ctx, 'admin');
  const estado = ctx.query.get('estado');
  const q = `%${texto(ctx.query.get('q'), 60)}%`;
  return sql.all(`SELECT ${CAMPOS_ALUMNO} FROM usuarios u LEFT JOIN vehiculos v ON v.usuario_id = u.id
    WHERE u.rol='alumno' AND (? IS NULL OR u.estado = ?) AND (u.nombre LIKE ? OR u.codigo LIKE ? OR v.placas LIKE ?)
    ORDER BY CASE u.estado WHEN 'pendiente' THEN 0 ELSE 1 END, u.id DESC`, estado || null, estado || null, q, q, q).map(conFolio);
});
ruta('GET', '/api/admin/usuarios/:id', (ctx) => {
  exigir(ctx, 'admin');
  const a = alumnoPorId(Number(ctx.params.id));
  if (!a) fallar(404, 'Alumno no encontrado.');
  return { alumno: conFolio(a), historial: sql.all(`${CONSULTA_REGISTROS} WHERE r.usuario_id = ? ORDER BY r.id DESC LIMIT 20`, a.id) };
});
ruta('POST', '/api/admin/usuarios/:id/estado', (ctx) => {
  exigir(ctx, 'admin');
  const estado = ctx.cuerpo.estado;
  if (!['aprobado', 'rechazado', 'suspendido', 'pendiente'].includes(estado)) fallar(400, 'Estado no válido.');
  const motivo = texto(ctx.cuerpo.motivo, 200);
  if ((estado === 'rechazado' || estado === 'suspendido') && !motivo) fallar(400, 'Escribe el motivo para que el alumno sepa qué corregir.');
  const r = sql.run(`UPDATE usuarios SET estado = ?, motivo = ? WHERE id = ? AND rol = 'alumno'`, estado, estado === 'aprobado' ? null : motivo, Number(ctx.params.id));
  if (!r.changes) fallar(404, 'Alumno no encontrado.');
  if (estado === 'aprobado') {
    sql.run(`UPDATE aclaraciones SET estado = 'aprobada', revisada_por = ?, revisada_en = ?, comentario = 'Reactivado desde la ficha del alumno'
      WHERE usuario_id = ? AND estado IN ('sin_formulario','pendiente')`, ctx.sesion.usuario.nombre, ahora(), Number(ctx.params.id));
  }
  return { ok: true };
});
ruta('POST', '/api/admin/usuarios/:id/corregir-salida', (ctx) => {
  const u = exigir(ctx, 'admin');
  const a = alumnoPorId(Number(ctx.params.id));
  if (!a || !a.dentro) fallar(400, 'Este vehículo no aparece dentro del campus.');
  registrar('salida', a, u.nombre, 'Salida corregida manualmente por administración');
  return { ok: true };
});

function filtrarRegistros(ctx) {
  const desde = ctx.query.get('desde') || '0000-00-00';
  const hasta = ctx.query.get('hasta') || '9999-99-99';
  const tipo = ctx.query.get('tipo') || null;
  const q = `%${texto(ctx.query.get('q'), 60)}%`;
  return sql.all(`${CONSULTA_REGISTROS}
    WHERE substr(r.fecha_hora, 1, 10) BETWEEN ? AND ? AND (? IS NULL OR r.tipo = ?)
      AND (IFNULL(u.nombre,'') LIKE ? OR IFNULL(u.codigo,'') LIKE ? OR IFNULL(v.placas,'') LIKE ? OR IFNULL(r.guardia,'') LIKE ?)
    ORDER BY r.id DESC LIMIT 2000`, desde, hasta, tipo, tipo, q, q, q, q);
}
ruta('GET', '/api/admin/registros', (ctx) => { exigir(ctx, 'admin'); return filtrarRegistros(ctx); });
ruta('GET', '/api/admin/registros.csv', (ctx) => {
  exigir(ctx, 'admin');
  const filas = filtrarRegistros(ctx);
  const celda = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = ['Fecha y hora,Movimiento,Alumno,Código,Placas,Vehículo,Color,Guardia,Nota']
    .concat(filas.map((r) => [r.fecha_hora, r.tipo, r.nombre, r.codigo, r.placas, r.vehiculo_tipo, r.color, r.guardia, r.nota].map(celda).join(',')))
    .join('\r\n');
  ctx.res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="bitacora-${hoy()}.csv"`,
  });
  ctx.res.end('﻿' + csv); // BOM para que Excel respete los acentos
  return undefined;
});

// ── Documentos (solo los ve el dueño, la caseta o administración) ──
ruta('GET', '/archivos/:nombre', (ctx) => {
  const u = exigir(ctx);
  const nombre = path.basename(ctx.params.nombre);
  if (u.rol === 'alumno') {
    const propio = sql.get('SELECT 1 FROM vehiculos WHERE usuario_id = ? AND ? IN (foto_vehiculo, licencia, credencial, tarjeta)', u.id, nombre);
    if (!propio) fallar(403, 'No puedes ver este archivo.');
  }
  const rutaArchivo = path.join(DIR_ARCHIVOS, nombre);
  if (!fs.existsSync(rutaArchivo)) fallar(404, 'Archivo no encontrado.');
  ctx.res.writeHead(200, {
    'Content-Type': TIPOS_MIME[path.extname(nombre).slice(1)] || 'application/octet-stream',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'Cache-Control': 'private, max-age=3600',
  });
  fs.createReadStream(rutaArchivo).pipe(ctx.res);
  return undefined;
});

/* ───────────────────────── Servidor HTTP ───────────────────────── */

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8' };

function servirEstatico(req, res, ruta) {
  if (ruta === '/') ruta = '/index.html';
  const archivo = path.normalize(path.join(DIR_PUBLICO, decodeURIComponent(ruta)));
  if (!archivo.startsWith(DIR_PUBLICO + path.sep)) { res.writeHead(403).end(); return; }
  fs.stat(archivo, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Página no encontrada'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(archivo)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(archivo).pipe(res);
  });
}

function leerCuerpo(req) {
  return new Promise((resolve, reject) => {
    if (req.method === 'GET' || req.method === 'HEAD') return resolve({});
    const trozos = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > MAX_CUERPO) { reject(new ErrorHttp(413, 'Los archivos son demasiado grandes.')); req.destroy(); return; }
      trozos.push(c);
    });
    req.on('end', () => {
      if (!total) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(trozos).toString('utf8'))); } catch { reject(new ErrorHttp(400, 'Datos mal formados.')); }
    });
    req.on('error', reject);
  });
}

const servidor = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  const url = new URL(req.url, 'http://localhost');
  const encontrada = rutas.find((r) => r.metodo === req.method && r.re.test(url.pathname));
  if (!encontrada) {
    if (url.pathname.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"Ruta no encontrada"}'); return; }
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    servirEstatico(req, res, url.pathname);
    return;
  }
  try {
    const valores = encontrada.re.exec(url.pathname).slice(1);
    const ctx = {
      req, res, query: url.searchParams, sesion: obtenerSesion(req),
      params: Object.fromEntries(encontrada.claves.map((k, i) => [k, decodeURIComponent(valores[i])])),
      cuerpo: await leerCuerpo(req),
    };
    const resultado = await encontrada.manejador(ctx);
    if (resultado !== undefined) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(resultado));
    }
  } catch (e) {
    const estado = e instanceof ErrorHttp ? e.estado : 500;
    if (estado === 500) console.error(e);
    if (!res.headersSent) res.writeHead(estado, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: estado === 500 ? 'Error interno del servidor.' : e.message }));
  }
});

servidor.listen(PUERTO, '0.0.0.0', () => {
  const redes = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log('\n  AccesoCUT — prototipo de control de acceso vehicular\n');
  console.log(`  En esta computadora:   http://localhost:${PUERTO}`);
  for (const ip of redes) console.log(`  Desde un celular (misma red Wi-Fi):  http://${ip}:${PUERTO}`);
  console.log('\n  Cuentas de prueba:  admin / admin123   ·   guardia / guardia123   ·   219000001 / demo123 (alumno)');
  console.log('  Para detener el servidor: Ctrl + C\n');
});
