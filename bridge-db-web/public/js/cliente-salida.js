/* ==========================================================================
 Cliente WebSocket de las salidas digitales (ToggleDigital0 / ToggleDigital1).
 Tarea #35 (HU-07) - Practica de Laboratorio No. 4 (Interfaces, Univalle).

 1. Se suscribe a la salida:   {accion:'suscribir', tipo:'salida', canal}
 2. Envia la conmutacion:      {accion:'conmutar', canal, idSolicitud}
    o un estado fijo:          {accion:'establecer', canal, estado, idSolicitud}
 3. Espera la confirmacion:    {evento:'confirmacion', idSolicitud, ok, estado}
    El indicador NO cambia hasta que el servidor confirma el estado guardado
    en MySQL. Si no llega confirmacion en 5 s, se avisa y se reactiva el boton.
 4. Escucha 'estado_salida' para enterarse de cambios hechos por otros
    usuarios o directamente en la base de datos.

 Canal (en orden de prioridad): ?canal=N, data-canal en [data-salida-control],
 o el nombre de la pagina ToggleDigitalN.html.
 ========================================================================== */
(function () {
    'use strict';

    var TIEMPO_CONFIRMACION_MS = 5000;
    var REINTENTO_INICIAL_MS = 1000;
    var REINTENTO_MAX_MS = 10000;
    var MAX_FILAS_HISTORIAL = 20;

    var TEXTO_ORIGEN = {
        suscripcion: 'Base de datos',
        web: 'Página web',
        externo: 'Externo (DB)'
    };

    var estado = {
        canal: null,
        ws: null,
        conectado: false,
        cerrando: false,
        estadoActual: null,          // 0, 1 o null si aun no se conoce
        pendiente: null,             // {id, timer} mientras se espera la confirmacion
        ultimaConfirmada: null,      // 'actualizado' de la ultima confirmacion propia
        clavesHistorial: new Set(),  // evita filas repetidas en el historial
        contadorSolicitudes: 0,
        esperaReconexionMs: REINTENTO_INICIAL_MS,
        timerReconexion: null,
        nodos: {}
    };

    /* ---------- 1. Configuracion ---------- */

    function leerCanal() {
        var params = new URLSearchParams(window.location.search);
        var contenedor = document.querySelector('[data-salida-control]') || document.body;
        var texto = params.get('canal');
        if (texto === null || texto === '') {
            texto = contenedor.getAttribute('data-canal');
        }
        if (texto === null || texto === '') {
            var nombre = window.location.pathname.split('/').pop() || '';
            var coincidencia = /^ToggleDigital([01])(\.html)?$/i.exec(nombre);
            texto = coincidencia ? coincidencia[1] : null;
        }
        var canal = Number(texto);
        return canal === 0 || canal === 1 ? canal : null;
    }

    function urlWebSocket() {
        var protocolo = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        return window.LAB4_WS_URL || protocolo + '//' + (window.location.host || 'localhost:3000');
    }

    /* ---------- 2. Interfaz ---------- */

    function capturarNodos() {
        estado.nodos = {
            indicador: document.getElementById('indicador-salida'),
            textoEstado: document.getElementById('texto-estado'),
            btnConmutar: document.getElementById('btn-conmutar'),
            btnEncender: document.getElementById('btn-encender'),
            btnApagar: document.getElementById('btn-apagar'),
            mensaje: document.getElementById('mensaje-salida'),
            tiempoCambio: document.getElementById('tiempo-cambio'),
            origenCambio: document.getElementById('origen-cambio'),
            historial: document.getElementById('cuerpo-historial')
        };
    }

    function conexionVisual(nivel, texto) {
        if (window.EstadoConexion && typeof window.EstadoConexion.set === 'function') {
            window.EstadoConexion.set(nivel, texto);
        }
    }

    function mostrarMensaje(texto, nivel) {
        var nodo = estado.nodos.mensaje;
        if (!nodo) {
            return;
        }
        nodo.textContent = texto;
        nodo.className = 'mensaje-salida' + (nivel ? ' mensaje-salida--' + nivel : '');
    }

    function horaCorta(tiempo) {
        // 'YYYY-MM-DD HH:MM:SS.mmm' -> 'HH:MM:SS'
        var partes = String(tiempo || '').split(' ');
        return partes.length > 1 ? partes[1].slice(0, 8) : String(tiempo || '');
    }

    function textoDeEstado(valor) {
        return valor ? 'ENCENDIDA' : 'APAGADA';
    }

    function actualizarBotones() {
        var habilitar = estado.conectado && estado.estadoActual !== null && !estado.pendiente;
        var n = estado.nodos;
        if (n.btnConmutar) {
            n.btnConmutar.disabled = !habilitar;
            n.btnConmutar.textContent = estado.estadoActual === null
                    ? 'Conmutar salida'
                    : estado.estadoActual ? 'Apagar (conmutar)' : 'Encender (conmutar)';
        }
        if (n.btnEncender) {
            n.btnEncender.disabled = !habilitar || estado.estadoActual === 1;
        }
        if (n.btnApagar) {
            n.btnApagar.disabled = !habilitar || estado.estadoActual === 0;
        }
    }

    function pintarIndicador() {
        var n = estado.nodos;
        if (!n.indicador) {
            return;
        }
        var clase = estado.estadoActual === null
                ? 'indicador-salida--desconocido'
                : estado.estadoActual ? 'indicador-salida--encendida' : 'indicador-salida--apagada';
        n.indicador.className = 'control-salida__indicador indicador-salida ' + clase +
                (estado.pendiente ? ' indicador-salida--pendiente' : '');
        if (n.textoEstado) {
            n.textoEstado.textContent = estado.estadoActual === null
                    ? 'Desconocido'
                    : textoDeEstado(estado.estadoActual);
        }
        actualizarBotones();
    }

    function aplicarEstado(valor, actualizado, origen) {
        estado.estadoActual = valor ? 1 : 0;
        if (estado.nodos.tiempoCambio && actualizado) {
            estado.nodos.tiempoCambio.textContent = horaCorta(actualizado);
        }
        if (estado.nodos.origenCambio && origen) {
            estado.nodos.origenCambio.textContent = TEXTO_ORIGEN[origen] || origen;
        }
        pintarIndicador();
    }

    /* ---------- 3. Historial ---------- */

    function crearFilaHistorial(tiempo, valor) {
        var tr = document.createElement('tr');
        var tdTiempo = document.createElement('td');
        tdTiempo.textContent = tiempo;
        var tdEstado = document.createElement('td');
        var badge = document.createElement('span');
        badge.className = valor ? 'badge-digital badge-digital--alto' : 'badge-digital badge-digital--bajo';
        badge.textContent = valor ? '1 (ENCENDIDA)' : '0 (APAGADA)';
        tdEstado.appendChild(badge);
        tr.appendChild(tdTiempo);
        tr.appendChild(tdEstado);
        return tr;
    }

    function agregarAlHistorial(tiempo, valor, resaltar) {
        var tbody = estado.nodos.historial;
        var clave = tiempo + '|' + valor;
        if (!tbody || !tiempo || estado.clavesHistorial.has(clave)) {
            return;
        }
        var vacia = tbody.querySelector('tr.fila-vacia');
        if (vacia) {
            vacia.remove();
        }
        estado.clavesHistorial.add(clave);
        var fila = crearFilaHistorial(tiempo, valor);
        if (resaltar) {
            fila.className = 'fila-nueva';
        }
        tbody.insertBefore(fila, tbody.firstChild); // el mas reciente arriba
        while (tbody.children.length > MAX_FILAS_HISTORIAL) {
            tbody.lastElementChild.remove();
        }
    }

    function reemplazarHistorial(lista) {
        var tbody = estado.nodos.historial;
        if (!tbody) {
            return;
        }
        tbody.textContent = '';
        estado.clavesHistorial.clear();
        if (!Array.isArray(lista) || lista.length === 0) {
            var tr = document.createElement('tr');
            tr.className = 'fila-vacia';
            var td = document.createElement('td');
            td.colSpan = 2;
            td.textContent = 'Sin cambios registrados para esta salida.';
            tr.appendChild(td);
            tbody.appendChild(tr);
            return;
        }
        // El servidor la envia del mas reciente al mas antiguo; se inserta al reves
        for (var i = lista.length - 1; i >= 0; i -= 1) {
            agregarAlHistorial(String(lista[i].tiempo), lista[i].estado ? 1 : 0, false);
        }
    }

    /* ---------- 4. Envio de eventos de conmutacion ---------- */

    function enviar(objeto) {
        if (estado.ws && estado.ws.readyState === window.WebSocket.OPEN) {
            estado.ws.send(JSON.stringify(objeto));
            return true;
        }
        return false;
    }

    function solicitarCambio(accion, valorDeseado) {
        if (estado.pendiente || !estado.conectado) {
            return;
        }
        estado.contadorSolicitudes += 1;
        var id = 'S' + estado.canal + '-' + Date.now() + '-' + estado.contadorSolicitudes;
        var mensaje = {accion: accion, canal: estado.canal, idSolicitud: id};
        if (accion === 'establecer') {
            mensaje.estado = valorDeseado;
        }
        if (!enviar(mensaje)) {
            mostrarMensaje('No hay conexión con el servidor. Reintentando…', 'error');
            return;
        }

        estado.pendiente = {
            id: id,
            timer: setTimeout(function () {
                terminarPendiente();
                mostrarMensaje('El servidor no confirmó el cambio en ' +
                        (TIEMPO_CONFIRMACION_MS / 1000) + ' s. Verifica el estado antes de intentar de nuevo.', 'error');
                // Pedir de nuevo el estado real a la base de datos
                enviar({accion: 'suscribir', tipo: 'salida', canal: estado.canal, limite: MAX_FILAS_HISTORIAL});
            }, TIEMPO_CONFIRMACION_MS)
        };
        mostrarMensaje('Enviando cambio… esperando confirmación del servidor.', 'aviso');
        pintarIndicador();
    }

    function terminarPendiente() {
        if (estado.pendiente) {
            clearTimeout(estado.pendiente.timer);
            estado.pendiente = null;
        }
        pintarIndicador();
    }

    /* ---------- 5. Mensajes del servidor ---------- */

    function procesarConfirmacion(msg) {
        if (!estado.pendiente || msg.idSolicitud !== estado.pendiente.id) {
            return; // confirmacion vieja (ya vencio el tiempo) o de otra pestana
        }
        terminarPendiente();

        if (!msg.ok) {
            mostrarMensaje('No se pudo cambiar la salida: ' + (msg.mensaje || 'error desconocido') + '.', 'error');
            return;
        }

        aplicarEstado(msg.estado, msg.actualizado, 'web');
        estado.ultimaConfirmada = msg.actualizado;
        if (msg.cambio) {
            agregarAlHistorial(String(msg.actualizado), msg.estado ? 1 : 0, true);
            mostrarMensaje('Confirmado: salida ' + estado.canal + ' ' + textoDeEstado(msg.estado) +
                    ' a las ' + horaCorta(msg.actualizado) + '. El puente serial la envía al microcontrolador.', 'ok');
        } else {
            mostrarMensaje('La salida ya estaba ' + textoDeEstado(msg.estado) + '; no hubo cambio.', 'ok');
        }
    }

    function procesarEstadoSalida(msg) {
        if (Array.isArray(msg.historial)) {
            reemplazarHistorial(msg.historial);
        }
        var esMio = msg.actualizado && msg.actualizado === estado.ultimaConfirmada;
        aplicarEstado(msg.estado, msg.actualizado, esMio ? 'web' : msg.origen);

        if (msg.origen === 'suscripcion') {
            if (!estado.pendiente) {
                mostrarMensaje('Estado actual leído de la base de datos.', '');
            }
            return;
        }
        if (msg.actualizado) {
            agregarAlHistorial(String(msg.actualizado), msg.estado ? 1 : 0, true);
        }
        if (!esMio) {
            var quien = msg.origen === 'externo' ? 'directamente en la base de datos' : 'por otro usuario';
            mostrarMensaje('La salida fue cambiada ' + quien + ': ahora está ' + textoDeEstado(msg.estado) + '.', 'aviso');
        }
    }

    function alRecibir(evento) {
        var msg;
        try {
            msg = JSON.parse(evento.data);
        } catch (_error) {
            return;
        }
        if (!msg || typeof msg !== 'object') {
            return;
        }
        if (msg.canal !== undefined && Number(msg.canal) !== estado.canal) {
            return;
        }

        switch (msg.evento) {
            case 'confirmacion':
                procesarConfirmacion(msg);
                break;
            case 'estado_salida':
                procesarEstadoSalida(msg);
                conexionVisual('ok', 'En vivo · Salida ' + estado.canal);
                break;
            case 'error':
                mostrarMensaje(msg.mensaje || 'Error en el servidor.', 'error');
                break;
            default:
                break;
        }
    }

    /* ---------- 6. Conexion y reconexion ---------- */

    function programarReconexion() {
        if (estado.cerrando || estado.timerReconexion) {
            return;
        }
        conexionVisual('espera', 'Reconectando en ' + Math.round(estado.esperaReconexionMs / 1000) + ' s…');
        estado.timerReconexion = setTimeout(function () {
            estado.timerReconexion = null;
            estado.esperaReconexionMs = Math.min(REINTENTO_MAX_MS, estado.esperaReconexionMs * 2);
            conectar();
        }, estado.esperaReconexionMs);
    }

    function conectar() {
        if (estado.cerrando) {
            return;
        }
        if (window.location.protocol === 'file:') {
            conexionVisual('aviso', 'Abrir desde http://localhost:3000');
            mostrarMensaje('Abre esta página desde el servidor Node.js (http://localhost:3000).', 'aviso');
            return;
        }

        conexionVisual('espera', 'Conectando…');
        var ws;
        try {
            ws = new window.WebSocket(urlWebSocket());
        } catch (_error) {
            conexionVisual('error', 'URL WebSocket inválida');
            programarReconexion();
            return;
        }
        estado.ws = ws;

        ws.onopen = function () {
            estado.conectado = true;
            estado.esperaReconexionMs = REINTENTO_INICIAL_MS;
            conexionVisual('ok', 'Conectado · Consultando…');
            enviar({accion: 'suscribir', tipo: 'salida', canal: estado.canal, limite: MAX_FILAS_HISTORIAL});
        };

        ws.onmessage = alRecibir;

        ws.onerror = function () {
            conexionVisual('error', 'Error de conexión WebSocket');
        };

        ws.onclose = function () {
            estado.conectado = false;
            estado.ws = null;
            if (estado.pendiente) {
                terminarPendiente();
                mostrarMensaje('Se perdió la conexión antes de confirmar el cambio. Revisa el estado al reconectar.', 'error');
            }
            actualizarBotones();
            if (!estado.cerrando) {
                conexionVisual('error', 'Sin conexión');
                programarReconexion();
            }
        };
    }

    function iniciar() {
        capturarNodos();
        estado.canal = leerCanal();
        if (estado.canal === null) {
            conexionVisual('aviso', 'Salida no especificada');
            mostrarMensaje('Define la salida en la página (ToggleDigital0.html, ToggleDigital1.html o ?canal=0).', 'error');
            return;
        }

        var n = estado.nodos;
        if (n.btnConmutar) {
            n.btnConmutar.addEventListener('click', function () {
                solicitarCambio('conmutar');
            });
        }
        if (n.btnEncender) {
            n.btnEncender.addEventListener('click', function () {
                solicitarCambio('establecer', 1);
            });
        }
        if (n.btnApagar) {
            n.btnApagar.addEventListener('click', function () {
                solicitarCambio('establecer', 0);
            });
        }
        window.addEventListener('beforeunload', function () {
            estado.cerrando = true;
            if (estado.ws) {
                estado.ws.close(1000, 'Cierre de pagina');
            }
        });

        pintarIndicador();
        conectar();
    }

    window.ClienteSalidaWS = {
        iniciar: iniciar,
        conmutar: function () {
            solicitarCambio('conmutar');
        },
        getEstado: function () {
            return {
                canal: estado.canal,
                conectado: estado.conectado,
                estado: estado.estadoActual,
                esperandoConfirmacion: Boolean(estado.pendiente)
            };
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', iniciar);
    } else {
        iniciar();
    }
})();