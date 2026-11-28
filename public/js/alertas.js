// Alertas de posible robo: se usan en la caseta y en administración.
// Revisa el servidor cada 5 segundos, muestra las alarmas, hace sonar una sirena
// y permite registrar qué encontró el guardia.
const Alertas = (() => {
  let contenedor = null;
  let alCambiar = () => {};
  let activas = [];
  const silenciadas = new Set();
  const notificadas = new Set();
  let audio = null;
  let ultimaSirena = 0;
  let ultimasPendientes = [];
  const pasosHechos = new Map(); // id de alerta → pasos marcados (se conservan entre actualizaciones)

  /* ── Sonido ── */
  function contextoAudio() {
    try { audio = audio || new AudioContext(); } catch { audio = null; }
    return audio;
  }
  // Se habilita con el primer clic: los navegadores bloquean el audio hasta que el usuario interactúa
  // Solo se vuelve a dibujar si el sonido estaba bloqueado (para quitar el aviso); dibujar en cada clic
  // borraría la casilla que el guardia acaba de marcar en la lista de verificación
  document.addEventListener('click', () => {
    const a = contextoAudio();
    if (a && a.state === 'suspended') a.resume().then(() => pintar(ultimasPendientes)).catch(() => {});
  }, true);

  function sirena() {
    const a = contextoAudio();
    if (!a || a.state !== 'running') return;
    const t = a.currentTime;
    for (let i = 0; i < 3; i++) {
      const o = a.createOscillator(); const g = a.createGain();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(660, t + i * 0.5);
      o.frequency.linearRampToValueAtTime(1100, t + i * 0.5 + 0.25);
      o.frequency.linearRampToValueAtTime(660, t + i * 0.5 + 0.5);
      g.gain.setValueAtTime(0.12, t + i * 0.5);
      g.gain.linearRampToValueAtTime(0.001, t + i * 0.5 + 0.5);
      o.connect(g).connect(a.destination);
      o.start(t + i * 0.5); o.stop(t + i * 0.5 + 0.5);
    }
  }

  /* ── Notificación del sistema (si la pestaña no está a la vista) ── */
  function notificar(al) {
    if (notificadas.has(al.id)) return;
    notificadas.add(al.id);
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      new Notification('🚨 Alerta de posible robo', {
        body: `${al.placas} · ${al.marca} ${al.color}\n${al.nombre} reporta que ya no está en el CUT.`,
        tag: `alerta-${al.id}`, requireInteraction: true,
      });
    } catch { /* algunos navegadores no la permiten fuera de HTTPS */ }
  }

  /* ── Tarjetas ── */
  function tarjetaAlarma(al) {
    return `
      <article class="alarma" data-alerta="${al.id}">
        <div class="alarma-cabeza">
          <span>🚨 ALERTA DE POSIBLE ROBO</span>
          <span class="mono">Reportada ${hora(al.respondida)}</span>
        </div>
        <div class="alarma-cuerpo">
          <div class="alarma-foto">${al.foto_vehiculo ? `<img src="/archivos/${encodeURIComponent(al.foto_vehiculo)}" alt="Foto del vehículo">` : ''}</div>
          <div>
            <div style="margin-bottom:8px">${placa(al.placas, true)}</div>
            <p class="alarma-texto"><b>${esc(al.nombre)}</b> respondió que <b>ya no está en el CUT</b>, pero su vehículo sigue registrado dentro.</p>
            <dl class="datos">
              <dt>Vehículo</dt><dd>${esc(ETIQUETAS[al.vehiculo_tipo] || '')} · ${esc(al.marca)} ${esc(al.modelo || '')}</dd>
              <dt>Color</dt><dd>${esc(al.color)}</dd>
              <dt>Entró</dt><dd>${fechaLarga(al.entrada)} (${duracion(al.minutosDentro)})</dd>
              <dt>Teléfono</dt><dd>${al.telefono ? `<a href="tel:${esc(al.telefono)}">${esc(al.telefono)}</a>` : '—'}</dd>
              <dt>Código</dt><dd class="mono">${esc(al.codigo)}</dd>
            </dl>
          </div>
        </div>
        <ol class="lista-pasos">
          <li><label><input type="checkbox" data-paso="llamada" data-alerta-id="${al.id}" ${hechos(al.id).has('llamada') ? 'checked' : ''}>
            <span><b>Paso 1.</b> Llama al alumno${al.telefono ? ` al <b>${esc(al.telefono)}</b>` : ''} y pregúntale si sacó su vehículo.</span></label></li>
          <li><label><input type="checkbox" data-paso="recorrido" data-alerta-id="${al.id}" ${hechos(al.id).has('recorrido') ? 'checked' : ''}>
            <span><b>Paso 2.</b> Recorre el estacionamiento y busca el vehículo ${esc(al.color)} con placas ${esc(al.placas)}. <b>No permitas que salga</b> sin verificar la identidad de quien lo conduce.</span></label></li>
          <li><span><b>Paso 3.</b> Registra lo que encontraste.</span></li>
        </ol>
        <div class="alarma-acciones">
          <button class="boton rojo" data-atender="${al.id}" ${hechos(al.id).size < 2 ? 'disabled title="Completa los pasos 1 y 2"' : ''}>Registrar lo que se encontró</button>
          <button class="boton fantasma" data-silenciar="${al.id}">${silenciadas.has(al.id) ? '🔇 Silenciada' : '🔕 Silenciar sirena'}</button>
        </div>
      </article>`;
  }

  function hechos(id) {
    if (!pasosHechos.has(id)) pasosHechos.set(id, new Set());
    return pasosHechos.get(id);
  }

  function pintar(pendientes = []) {
    if (!contenedor) return;
    const bloqueado = audio && audio.state === 'suspended' && activas.some((a) => !silenciadas.has(a.id));
    const sinResp = pendientes.filter((p) => p.sinRespuesta);
    contenedor.innerHTML = `
      ${bloqueado ? '<div class="aviso error" style="margin-bottom:10px">🔊 Haz clic en cualquier parte de la página para activar el sonido de la alarma.</div>' : ''}
      ${activas.map(tarjetaAlarma).join('')}
      ${sinResp.length ? `<div class="aviso atencion"><h3>⏳ Verificaciones sin respuesta</h3>
        <p>Estos alumnos llevan más de 30 minutos sin contestar si siguen en el CUT. Conviene revisar su vehículo en el próximo recorrido.</p>
        <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:8px">${sinResp.map((p) => `<span title="${esc(p.nombre)}">${placa(p.placas)} <span class="tenue" style="font-size:12px">${esc(p.color)} · hace ${duracion(p.minutosEsperando)}</span></span>`).join('')}</div></div>` : ''}`;
  }

  async function revisar() {
    try {
      const r = await api('/api/alertas');
      activas = r.activas;
      ultimasPendientes = r.pendientes;
      pintar(r.pendientes);
      activas.forEach(notificar);
      alCambiar(activas.length, r);
      const suena = activas.some((a) => !silenciadas.has(a.id));
      if (suena && Date.now() - ultimaSirena > 4500) { sirena(); ultimaSirena = Date.now(); }
      document.title = activas.length ? `🚨 (${activas.length}) Alerta de robo · AccesoCUT` : document.title.replace(/^🚨 \(\d+\) Alerta de robo · /, '');
    } catch { /* se reintenta en el siguiente ciclo */ }
  }

  /* ── Atender ── */
  function abrirAtender(id) {
    const al = activas.find((a) => a.id === Number(id));
    if (!al) return;
    let modal = document.getElementById('modal-alerta');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'modal-alerta';
      modal.className = 'modal';
      document.body.appendChild(modal);
    }
    modal.classList.remove('oculto');
    modal.innerHTML = `
      <form class="caja chica" id="form-atender">
        <h2>¿Qué se encontró?</h2>
        <p class="tenue">${placa(al.placas)} · ${esc(al.marca)} ${esc(al.color)} · ${esc(al.nombre)}</p>
        <div class="campo">
          <label class="opcion-res"><input type="radio" name="res" value="localizado" required> <span><b>Vehículo localizado</b><br><small class="tenue">Sigue en el estacionamiento.</small></span></label>
          <label class="opcion-res"><input type="radio" name="res" value="salio"> <span><b>Ya había salido sin escanear</b><br><small class="tenue">Falsa alarma. Se registra su salida.</small></span></label>
          <label class="opcion-res"><input type="radio" name="res" value="no_localizado"> <span><b>No se encontró el vehículo</b><br><small class="tenue">Posible robo. Se registra la salida y queda el reporte.</small></span></label>
        </div>
        <div class="campo"><label for="nota-alerta">Observaciones</label><textarea id="nota-alerta" rows="3" placeholder="Ej. Se llamó al alumno, se revisó la zona B…"></textarea></div>
        <div style="display:flex; gap:8px"><button class="boton rojo">Guardar y cerrar alerta</button><button type="button" class="boton fantasma" id="cancelar-atender">Cancelar</button></div>
      </form>`;
    modal.querySelector('#cancelar-atender').onclick = () => modal.classList.add('oculto');
    modal.querySelector('#form-atender').onsubmit = async (e) => {
      e.preventDefault();
      const res = modal.querySelector('[name=res]:checked');
      if (!res) return;
      try {
        // La nota guarda qué pasos de la lista se completaron, para que quede constancia en la bitácora
        const marcados = hechos(al.id);
        const lista = `Lista: llamada ${marcados.has('llamada') ? 'hecha' : 'no hecha'}, recorrido ${marcados.has('recorrido') ? 'hecho' : 'no hecho'}.`;
        const nota = [lista, modal.querySelector('#nota-alerta').value.trim()].filter(Boolean).join(' ');
        await api(`/api/alertas/${al.id}/atender`, { body: { resolucion: res.value, nota } });
        pasosHechos.delete(al.id);
        modal.classList.add('oculto');
        aviso('Alerta atendida y registrada.', 'ok');
        revisar();
        if (typeof window.alAtenderAlerta === 'function') window.alAtenderAlerta();
      } catch (err) { aviso(err.message, 'error'); }
    };
  }

  document.addEventListener('change', (e) => {
    const c = e.target.closest('[data-paso]');
    if (!c) return;
    const marcados = hechos(Number(c.dataset.alertaId));
    if (c.checked) marcados.add(c.dataset.paso); else marcados.delete(c.dataset.paso);
    const boton = contenedor && contenedor.querySelector(`[data-atender="${c.dataset.alertaId}"]`);
    if (boton) { boton.disabled = marcados.size < 2; boton.title = marcados.size < 2 ? 'Completa los pasos 1 y 2' : ''; }
  });

  document.addEventListener('click', (e) => {
    const a = e.target.closest('[data-atender]:not([disabled])');
    if (a) abrirAtender(a.dataset.atender);
    const s = e.target.closest('[data-silenciar]');
    if (s) { const id = Number(s.dataset.silenciar); silenciadas.has(id) ? silenciadas.delete(id) : silenciadas.add(id); revisar(); }
  });

  return {
    iniciar(elemento, callback) {
      contenedor = elemento;
      if (callback) alCambiar = callback;
      if ('Notification' in window && Notification.permission === 'default') {
        document.addEventListener('click', () => Notification.requestPermission().catch(() => {}), { once: true });
      }
      revisar();
      setInterval(revisar, 5000);
    },
    revisar,
    tarjetaAlarma,
  };
})();

function duracion(minutos) {
  const m = Math.max(0, Math.round(minutos || 0));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}
