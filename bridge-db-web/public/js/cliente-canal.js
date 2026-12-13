/* ==========================================================================
 Cliente WebSocket en tiempo real para canales analogicos (0-3) y
 entradas digitales (0-1) — Dato vs. Tiempo.
 Tarea #31 (HU-06) - Practica de Laboratorio No. 4 (Interfaces, Univalle).
 
 Uso automatico en ViewChannel0..3.html y ViewDigital0..1.html:
 <script src="js/estado.js"></script>
 <script src="js/cliente-canal.js"></script>
 
 Resolucion del canal (en orden de prioridad):
 1. Parametros en la URL: ?tipo=analogico&canal=0  o  ?tipo=digital&canal=1
 2. Atributos HTML data-tipo / data-canal en [data-canal-monitor], <main> o <body>
 3. Nombre de la pagina: ViewChannel[0-3].html o ViewDigital[0-1].html
 ========================================================================== */
(function () {
    'use strict';

    var LIMITE_INICIAL_DEFECTO = 50;
    var MAX_FILAS_DEFECTO = 100;
    var REINTENTO_INICIAL_MS = 1000;
    var REINTENTO_MAX_MS = 10000;

    var estado = {
        config: null,
        ws: null,
        conectado: false,
        pausado: false,
        cerrando: false,
        ultimoId: 0,
        idsRenderizados: new Set(),
        totalRecibidas: 0,
        esperaReconexionMs: REINTENTO_INICIAL_MS,
        timerReconexion: null,
        nodos: {}
    };

    /* ---------- 1. Deteccion y normalizacion de configuracion ---------- */

    function normalizarTipo(valor) {
        var texto = String(valor || '').trim().toLowerCase();
        if (texto === 'analogico' || texto === 'analog' || texto === 'adc') {
            return 'analogico';
        }
        if (texto === 'digital' || texto === 'dig' || texto === 'entrada') {
            return 'digital';
        }
        return null;
    }

    function detectarDesdeNombreArchivo(pathname) {
        var nombre = String(pathname || '').split('/').pop() || '';
        var matchAnalog = /^ViewChannel([0-3])\.html$/i.exec(nombre);
        if (matchAnalog) {
            return {tipo: 'analogico', canal: Number(matchAnalog[1])};
        }
        var matchDigital = /^ViewDigital([0-1])\.html$/i.exec(nombre);
        if (matchDigital) {
            return {tipo: 'digital', canal: Number(matchDigital[1])};
        }
        return null;
    }

    function leerConfiguracionPagina() {
        var params = new URLSearchParams(window.location.search);
        var contenedor =
                document.querySelector('[data-canal-monitor]') ||
                document.querySelector('main') ||
                document.body;

        var tipo =
                normalizarTipo(params.get('tipo')) ||
                normalizarTipo(contenedor && contenedor.getAttribute('data-tipo'));

        var canalParam = params.get('canal');
        var canalAttr = contenedor && contenedor.getAttribute('data-canal');
        var canal =
                canalParam !== null && canalParam !== ''
                ? Number(canalParam)
                : canalAttr !== null && canalAttr !== ''
                ? Number(canalAttr)
                : NaN;

        if (!tipo || !Number.isInteger(canal)) {
            var detectado = detectarDesdeNombreArchivo(window.location.pathname);
            if (detectado) {
                tipo = tipo || detectado.tipo;
                if (!Number.isInteger(canal)) {
                    canal = detectado.canal;
                }
            }
        }

        if (!tipo || !Number.isInteger(canal)) {
            return null;
        }

        var limiteCanal = tipo === 'analogico' ? 3 : 1;
        if (canal < 0 || canal > limiteCanal) {
            return null;
        }

        var limiteInicial = Number(
                params.get('limite') ||
                (contenedor && contenedor.getAttribute('data-limite')) ||
                LIMITE_INICIAL_DEFECTO
                );
        var maxFilas = Number(
                params.get('maxFilas') ||
                (contenedor && contenedor.getAttribute('data-max-filas')) ||
                MAX_FILAS_DEFECTO
                );
        var orden = String(
                params.get('orden') ||
                (contenedor && contenedor.getAttribute('data-orden')) ||
                'desc'
                ).toLowerCase();

        var urlWsExplicita =
                params.get('ws') ||
                (contenedor && contenedor.getAttribute('data-ws-url')) ||
                window.LAB4_WS_URL ||
                null;

        return {
            tipo: tipo,
            canal: canal,
            unidad: tipo === 'analogico' ? 'V' : 'estado',
            limiteInicial: Number.isFinite(limiteInicial) && limiteInicial > 0 ? Math.trunc(limiteInicial) : LIMITE_INICIAL_DEFECTO,
            maxFilas: Number.isFinite(maxFilas) && maxFilas > 0 ? Math.trunc(maxFilas) : MAX_FILAS_DEFECTO,
            orden: orden === 'asc' ? 'asc' : 'desc',
            wsUrl: urlWsExplicita || construirUrlWebSocketPorDefecto()
        };
    }

    function construirUrlWebSocketPorDefecto() {
        var protocolo = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        var host = window.location.host || 'localhost:3000';
        return protocolo + '//' + host;
    }

    /* ---------- 2. Referencias al DOM y helpers de interfaz ---------- */

    function capturarNodosDOM() {
        estado.nodos = {
            tbody: document.getElementById('cuerpo-tabla'),
            contenedorTabla: document.querySelector('.tabla-contenedor'),
            valorActual: document.getElementById('valor-actual'),
            tiempoActual: document.getElementById('tiempo-actual'),
            contadorMuestras: document.getElementById('contador-muestras'),
            btnPausar: document.getElementById('btn-pausar'),
            btnLimpiar: document.getElementById('btn-limpiar'),
            tituloH1: document.querySelector('.modulo h1'),
            titular: document.querySelector('.modulo__titular'),
            iconoTitular: document.querySelector('.modulo__titular .insignia use')
        };
    }

    function actualizarEstadoVisual(nivel, texto) {
        if (window.EstadoConexion && typeof window.EstadoConexion.set === 'function') {
            window.EstadoConexion.set(nivel, texto);
        }
    }

    /**
     * Si la pagina se abrio directamente desde plantilla-base.html con parametros
     * ?tipo=...&canal=..., ajusta automaticamente el encabezado e icono.
     */
    function adaptarCabeceraSiEsPlantilla() {
        var cfg = estado.config;
        if (!cfg || !estado.nodos.tituloH1) {
            return;
        }
        if (estado.nodos.tituloH1.textContent.indexOf('CAMBIAR') === -1) {
            return;
        }

        var esAnalogico = cfg.tipo === 'analogico';
        var nombre = esAnalogico
                ? 'Canal analógico ' + cfg.canal
                : 'Entrada digital ' + cfg.canal;

        estado.nodos.tituloH1.textContent = nombre;
        document.title = nombre + ' | Laboratorio Virtual';

        if (estado.nodos.titular) {
            estado.nodos.titular.classList.toggle('modulo__titular--entrada', !esAnalogico);
        }
        if (estado.nodos.iconoTitular) {
            estado.nodos.iconoTitular.setAttribute('href', esAnalogico ? '#i-onda' : '#i-pulso');
        }
    }

    function mostrarFilaVacia(mensaje) {
        var tbody = estado.nodos.tbody;
        if (!tbody) {
            return;
        }
        tbody.textContent = '';
        var tr = document.createElement('tr');
        tr.className = 'fila-vacia';
        var td = document.createElement('td');
        td.colSpan = 2;
        td.textContent = mensaje;
        tr.appendChild(td);
        tbody.appendChild(tr);
    }

    function quitarFilaVacia() {
        var tbody = estado.nodos.tbody;
        if (!tbody) {
            return;
        }
        var vacia = tbody.querySelector('tr.fila-vacia');
        if (vacia) {
            vacia.remove();
        }
    }

    /* ---------- 3. Formateo y renderizado de filas Dato vs. Tiempo ---------- */

    function normalizarMuestra(raw) {
        if (!raw || typeof raw !== 'object') {
            return null;
        }
        var valorBruto = raw.dato !== undefined ? raw.dato : raw.valor;
        var numero = Number(valorBruto);
        if (!Number.isFinite(numero)) {
            return null;
        }
        var tiempo = raw.tiempo || raw.fecha_hora || raw.timestamp || '';
        if (!tiempo) {
            return null;
        }
        var idNum = raw.id !== undefined && raw.id !== null ? Number(raw.id) : null;
        return {
            id: Number.isFinite(idNum) ? idNum : null,
            tiempo: String(tiempo),
            dato: numero
        };
    }

    function formatearTextoDato(muestra, tipo) {
        if (tipo === 'analogico') {
            return muestra.dato.toFixed(3) + ' V';
        }
        return muestra.dato ? '1 (ALTO)' : '0 (BAJO)';
    }

    function crearFilaDOM(muestra, resaltar) {
        var cfg = estado.config;
        var tr = document.createElement('tr');
        if (muestra.id !== null) {
            tr.setAttribute('data-muestra-id', String(muestra.id));
        }
        if (resaltar) {
            tr.className = 'fila-nueva';
        }

        var tdTiempo = document.createElement('td');
        tdTiempo.textContent = muestra.tiempo;

        var tdDato = document.createElement('td');
        if (cfg.tipo === 'digital') {
            var badge = document.createElement('span');
            badge.className = muestra.dato ? 'badge-digital badge-digital--alto' : 'badge-digital badge-digital--bajo';
            badge.textContent = formatearTextoDato(muestra, 'digital');
            tdDato.appendChild(badge);
        } else {
            tdDato.textContent = formatearTextoDato(muestra, 'analogico');
        }

        tr.appendChild(tdTiempo);
        tr.appendChild(tdDato);
        return tr;
    }

    function actualizarResumenEnVivo(ultimaMuestra) {
        if (ultimaMuestra) {
            if (estado.nodos.valorActual) {
                estado.nodos.valorActual.textContent = formatearTextoDato(
                        ultimaMuestra,
                        estado.config.tipo
                        );
            }
            if (estado.nodos.tiempoActual) {
                estado.nodos.tiempoActual.textContent = ultimaMuestra.tiempo;
            }
        }
        if (estado.nodos.contadorMuestras) {
            var visibles = estado.nodos.tbody
                    ? estado.nodos.tbody.querySelectorAll('tr:not(.fila-vacia)').length
                    : 0;
            estado.nodos.contadorMuestras.textContent = String(visibles);
        }
    }

    function recortarFilasExcedentes() {
        var tbody = estado.nodos.tbody;
        var max = estado.config.maxFilas;
        if (!tbody) {
            return;
        }
        while (tbody.children.length > max) {
            var nodoAQuitar =
                    estado.config.orden === 'desc' ? tbody.lastElementChild : tbody.firstElementChild;
            if (!nodoAQuitar) {
                break;
            }
            var idEliminado = Number(nodoAQuitar.getAttribute('data-muestra-id'));
            if (Number.isFinite(idEliminado)) {
                estado.idsRenderizados.delete(idEliminado);
            }
            nodoAQuitar.remove();
        }
    }

    function renderizarLoteMuestras(listaCruda, opciones) {
        var tbody = estado.nodos.tbody;
        if (!tbody || !Array.isArray(listaCruda)) {
            return;
        }

        var reemplazar = Boolean(opciones && opciones.reemplazar);
        var resaltar = Boolean(opciones && opciones.resaltar);

        if (reemplazar) {
            tbody.textContent = '';
            estado.idsRenderizados.clear();
            estado.ultimoId = 0;
        }

        var muestrasValidas = [];
        for (var i = 0; i < listaCruda.length; i += 1) {
            var m = normalizarMuestra(listaCruda[i]);
            if (!m) {
                continue;
            }
            if (m.id !== null && estado.idsRenderizados.has(m.id)) {
                continue;
            }
            muestrasValidas.push(m);
        }

        if (muestrasValidas.length === 0) {
            if (tbody.children.length === 0) {
                mostrarFilaVacia('Sin lecturas registradas aún para este canal.');
            }
            return;
        }

        quitarFilaVacia();

        // Ordenar cronologicamente de mas antigua a mas reciente antes de insertar
        muestrasValidas.sort(function (a, b) {
            if (a.id !== null && b.id !== null) {
                return a.id - b.id;
            }
            return a.tiempo.localeCompare(b.tiempo);
        });

        for (var j = 0; j < muestrasValidas.length; j += 1) {
            var muestra = muestrasValidas[j];
            var fila = crearFilaDOM(muestra, resaltar);

            if (estado.config.orden === 'desc') {
                tbody.insertBefore(fila, tbody.firstChild);
            } else {
                tbody.appendChild(fila);
            }

            if (muestra.id !== null) {
                estado.idsRenderizados.add(muestra.id);
                if (muestra.id > estado.ultimoId) {
                    estado.ultimoId = muestra.id;
                }
            }
            estado.totalRecibidas += 1;
        }

        recortarFilasExcedentes();

        // Auto-scroll inferior si la tabla esta configurada en orden ascendente
        if (estado.config.orden === 'asc' && estado.nodos.contenedorTabla) {
            estado.nodos.contenedorTabla.scrollTop = estado.nodos.contenedorTabla.scrollHeight;
        }

        actualizarResumenEnVivo(muestrasValidas[muestrasValidas.length - 1]);
    }

    /* ---------- 4. Gestion de WebSocket y protocolo de suscripcion ---------- */

    function enviarJson(payload) {
        if (estado.ws && estado.ws.readyState === window.WebSocket.OPEN) {
            estado.ws.send(JSON.stringify(payload));
            return true;
        }
        return false;
    }

    function enviarSuscripcion(forzarHistorialCompleto) {
        var cfg = estado.config;
        var desdeId = forzarHistorialCompleto ? 0 : estado.ultimoId;
        enviarJson({
            accion: 'suscribir',
            tipo: cfg.tipo,
            canal: cfg.canal,
            limite: cfg.limiteInicial,
            desdeId: desdeId
        });
    }

    function mensajeCorrespondeACanal(msg) {
        var cfg = estado.config;
        if (msg.tipo !== undefined) {
            var tipoMsg = normalizarTipo(msg.tipo);
            if (tipoMsg && tipoMsg !== cfg.tipo) {
                return false;
            }
        }
        if (msg.canal !== undefined && Number(msg.canal) !== cfg.canal) {
            return false;
        }
        return true;
    }

    function procesarMensajeServidor(evento) {
        var msg;
        try {
            msg = JSON.parse(evento.data);
        } catch (_err) {
            return;
        }

        if (!msg || typeof msg !== 'object') {
            return;
        }

        var tipoEvento = String(msg.evento || msg.tipoMensaje || msg.type || '').toLowerCase();

        if (tipoEvento === 'error') {
            actualizarEstadoVisual('aviso', msg.mensaje || 'Error temporal en el servidor');
            return;
        }

        if (tipoEvento === 'pong' || tipoEvento === 'ping' || tipoEvento === 'estado_salida') {
            return;
        }

        if (!mensajeCorrespondeACanal(msg)) {
            return;
        }

        if (estado.pausado) {
            return;
        }

        var muestras = null;
        if (Array.isArray(msg.muestras)) {
            muestras = msg.muestras;
        } else if (Array.isArray(msg.datos)) {
            muestras = msg.datos;
        } else if (msg.muestra && typeof msg.muestra === 'object') {
            muestras = [msg.muestra];
        } else if (msg.tiempo !== undefined && (msg.dato !== undefined || msg.valor !== undefined)) {
            muestras = [msg];
        }

        if (!muestras) {
            return;
        }

        var esCargaInicial =
                (tipoEvento === 'serie' || tipoEvento === 'inicial' || tipoEvento === 'historial') &&
                estado.ultimoId === 0;

        renderizarLoteMuestras(muestras, {
            reemplazar: esCargaInicial,
            resaltar: !esCargaInicial
        });

        if (Number.isFinite(Number(msg.ultimoId)) && Number(msg.ultimoId) > estado.ultimoId) {
            estado.ultimoId = Number(msg.ultimoId);
        }

        var etiquetaCanal =
                estado.config.tipo === 'analogico'
                ? 'CH' + estado.config.canal
                : 'D' + estado.config.canal;
        actualizarEstadoVisual('ok', 'En vivo · ' + etiquetaCanal);
    }

    function programarReconexion() {
        if (estado.cerrando || estado.timerReconexion) {
            return;
        }
        var segundos = Math.round(estado.esperaReconexionMs / 1000);
        actualizarEstadoVisual('espera', 'Reconectando en ' + segundos + ' s…');

        estado.timerReconexion = setTimeout(function () {
            estado.timerReconexion = null;
            estado.esperaReconexionMs = Math.min(REINTENTO_MAX_MS, estado.esperaReconexionMs * 2);
            conectarWebSocket();
        }, estado.esperaReconexionMs);
    }

    function conectarWebSocket() {
        if (estado.cerrando || !estado.config) {
            return;
        }

        if (window.location.protocol === 'file:') {
            actualizarEstadoVisual('aviso', 'Abrir desde http://localhost:3000');
            mostrarFilaVacia('Abre esta página desde el servidor Node.js para recibir datos por WebSockets.');
            return;
        }

        if (!('WebSocket' in window)) {
            actualizarEstadoVisual('error', 'Navegador sin soporte WebSocket');
            return;
        }

        actualizarEstadoVisual('espera', 'Conectando…');

        var ws;
        try {
            ws = new window.WebSocket(estado.config.wsUrl);
        } catch (_err) {
            actualizarEstadoVisual('error', 'URL WebSocket inválida');
            programarReconexion();
            return;
        }

        estado.ws = ws;

        ws.onopen = function () {
            estado.conectado = true;
            estado.esperaReconexionMs = REINTENTO_INICIAL_MS;
            actualizarEstadoVisual('ok', 'Conectado · Suscribiendo…');
            enviarSuscripcion(estado.ultimoId === 0);
        };

        ws.onmessage = procesarMensajeServidor;

        ws.onerror = function () {
            actualizarEstadoVisual('error', 'Error de conexión WebSocket');
        };

        ws.onclose = function () {
            estado.conectado = false;
            estado.ws = null;
            if (!estado.cerrando) {
                actualizarEstadoVisual('error', 'Sin conexión');
                programarReconexion();
            }
        };
    }

    /* ---------- 5. Controles de usuario (Pausar / Reanudar / Limpiar) ---------- */

    function enlazarControles() {
        if (estado.nodos.btnPausar) {
            estado.nodos.btnPausar.addEventListener('click', function () {
                if (estado.pausado) {
                    reanudar();
                } else {
                    pausar();
                }
            });
        }

        if (estado.nodos.btnLimpiar) {
            estado.nodos.btnLimpiar.addEventListener('click', function () {
                limpiarTabla();
            });
        }

        window.addEventListener('beforeunload', function () {
            detener();
        });
    }

    function pausar() {
        estado.pausado = true;
        if (estado.nodos.btnPausar) {
            estado.nodos.btnPausar.textContent = 'Reanudar';
            estado.nodos.btnPausar.classList.remove('btn--apagado');
        }
        actualizarEstadoVisual('aviso', 'Visualización en pausa');
    }

    function reanudar() {
        estado.pausado = false;
        if (estado.nodos.btnPausar) {
            estado.nodos.btnPausar.textContent = 'Pausar';
            estado.nodos.btnPausar.classList.add('btn--apagado');
        }
        if (estado.conectado) {
            var etiqueta =
                    estado.config.tipo === 'analogico'
                    ? 'CH' + estado.config.canal
                    : 'D' + estado.config.canal;
            actualizarEstadoVisual('ok', 'En vivo · ' + etiqueta);
            enviarSuscripcion(false);
        }
    }

    function limpiarTabla() {
        estado.idsRenderizados.clear();
        mostrarFilaVacia('Vista limpiada. Esperando nuevas lecturas…');
        actualizarResumenEnVivo(null);
    }

    function detener() {
        estado.cerrando = true;
        if (estado.timerReconexion) {
            clearTimeout(estado.timerReconexion);
            estado.timerReconexion = null;
        }
        if (estado.ws) {
            try {
                if (estado.ws.readyState === window.WebSocket.OPEN && estado.config) {
                    enviarJson({
                        accion: 'desuscribir',
                        tipo: estado.config.tipo,
                        canal: estado.config.canal
                    });
                }
                estado.ws.close(1000, 'Cierre de pagina');
            } catch (_err) {
                // Ignorar error al cerrar socket durante salida
            }
            estado.ws = null;
        }
    }

    function iniciar() {
        capturarNodosDOM();
        estado.config = leerConfiguracionPagina();

        if (!estado.config) {
            actualizarEstadoVisual('aviso', 'Canal no especificado');
            mostrarFilaVacia('Define el canal en la página (ej. ViewChannel0.html o ?tipo=analogico&canal=0).');
            return;
        }

        adaptarCabeceraSiEsPlantilla();
        mostrarFilaVacia('Conectando al servidor WebSocket y cargando lecturas…');
        enlazarControles();
        conectarWebSocket();
    }

    window.ClienteCanalWS = {
        iniciar: iniciar,
        detener: detener,
        pausar: pausar,
        reanudar: reanudar,
        limpiar: limpiarTabla,
        getEstado: function () {
            return {
                config: estado.config,
                conectado: estado.conectado,
                pausado: estado.pausado,
                ultimoId: estado.ultimoId,
                totalRecibidas: estado.totalRecibidas
            };
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', iniciar);
    } else {
        iniciar();
    }
})();