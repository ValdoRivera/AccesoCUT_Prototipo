// Funciones compartidas por todas las pantallas
const PAGINAS = { alumno: '/alumno.html', guardia: '/guardia.html', admin: '/admin.html' };

async function api(url, opciones = {}) {
  const o = { credentials: 'same-origin', ...opciones };
  if (o.body !== undefined) {
    o.method = o.method || 'POST';
    o.headers = { 'Content-Type': 'application/json' };
    o.body = JSON.stringify(o.body);
  }
  const r = await fetch(url, o);
  let datos = {};
  try { datos = await r.json(); } catch { /* respuesta sin JSON */ }
  if (r.status === 401 && !['/', '/index.html', '/registro.html'].includes(location.pathname)) {
    location.href = '/';
    throw new Error(datos.error || 'Sesión terminada');
  }
  if (!r.ok) throw new Error(datos.error || 'Ocurrió un error inesperado.');
  return datos;
}

// Comprueba la sesión y que el rol corresponda a la pantalla
async function exigirSesion(...roles) {
  try {
    const yo = await api('/api/me');
    if (roles.length && !roles.includes(yo.rol)) { location.href = PAGINAS[yo.rol] || '/'; return null; }
    const quien = document.getElementById('quien');
    if (quien) quien.innerHTML = `<b>${esc(yo.nombre)}</b><span class="rol">${esc(yo.rol)}</span>`;
    return yo;
  } catch {
    location.href = '/';
    return null;
  }
}

async function salir() {
  try { await api('/api/logout', { method: 'POST' }); } finally { location.href = '/'; }
}

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const ETIQUETAS = {
  aprobado: 'Aprobado', pendiente: 'En revisión', rechazado: 'Rechazado', suspendido: 'Suspendido',
  entrada: 'Entrada', salida: 'Salida', denegado: 'Denegado', dentro: 'Dentro del campus', fuera: 'Fuera del campus',
  motocicleta: 'Motocicleta', automovil: 'Automóvil',
};
const insignia = (clave) => `<span class="insignia i-${esc(clave)}">${esc(ETIQUETAS[clave] || clave)}</span>`;
const placa = (p, grande = false) => (p ? `<span class="placa${grande ? ' grande' : ''}">${esc(p)}</span>` : '—');

function hora(fechaHora) { return fechaHora ? fechaHora.slice(11, 16) : ''; }
function fechaLarga(fechaHora) {
  if (!fechaHora) return '';
  const [f, h] = fechaHora.split(' ');
  const [a, m, d] = f.split('-');
  const meses = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  return `${Number(d)} ${meses[Number(m) - 1]} ${a}, ${h.slice(0, 5)}`;
}

let temporizadorToast;
function aviso(mensaje, tipo = '') {
  let t = document.querySelector('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
  t.textContent = mensaje;
  t.className = `toast visible ${tipo}`;
  clearTimeout(temporizadorToast);
  temporizadorToast = setTimeout(() => t.classList.remove('visible'), 3800);
}

// Miniatura de un documento (imagen o PDF) con enlace para abrirlo completo
function documento(archivo, titulo) {
  if (!archivo) return '';
  const url = `/archivos/${encodeURIComponent(archivo)}`;
  const vista = archivo.endsWith('.pdf') ? '<span class="tenue">PDF</span>' : `<img src="${url}" alt="${esc(titulo)}" loading="lazy">`;
  return `<a class="documento" href="${url}" target="_blank" rel="noopener"><div class="marco">${vista}</div>${esc(titulo)}</a>`;
}
function documentos(a) {
  return `<div class="documentos">
    ${documento(a.foto_vehiculo, 'Foto del vehículo')}${documento(a.licencia, 'Licencia')}
    ${documento(a.credencial, 'Credencial')}${documento(a.tarjeta, 'Tarjeta de circulación')}</div>`;
}
