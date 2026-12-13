/* ==========================================================================
   Indicador de estado de conexion (Practica 4 - Laboratorio Virtual).
   Lo usan index.html y la plantilla de los 8 modulos.

   Requiere en la pagina:
     <p class="estado estado--error" id="estado-conexion" role="status">
         <span class="estado__punto" aria-hidden="true"></span>
         <span class="estado__texto">Sin conexion</span>
     </p>

   API:
     EstadoConexion.set('ok' | 'error' | 'espera' | 'aviso', 'texto opcional')
         Cambia el color y el texto de la pastilla.

     EstadoConexion.vigilarServidor(intervaloMs)
         Solo para index.html. Comprueba cada intervaloMs (5000 por defecto)
         que el servidor web que entrego la pagina sigue respondiendo.
         OJO: informa del servidor web, NO de la base de datos ni del micro.
         El estado de los datos lo muestra cada modulo con su WebSocket
         (ver el ejemplo en plantilla-base.html).
   ========================================================================== */
(function () {
    'use strict';

    var TEXTOS = {
        ok: 'Conectado',
        error: 'Sin conexión',
        espera: 'Conectando…',
        aviso: 'Sin comprobar'
    };

    function set(estado, texto) {
        var nodo = document.getElementById('estado-conexion');
        if (!nodo) { return; }
        var mensaje = texto || TEXTOS[estado] || estado;
        var etiqueta = nodo.querySelector('.estado__texto');
        // No tocar el DOM si no cambio nada: evita que el lector de pantalla
        // repita el anuncio (la pastilla es role="status").
        if (nodo.getAttribute('data-estado') === estado && etiqueta && etiqueta.textContent === mensaje) { return; }
        nodo.className = 'estado estado--' + estado;
        nodo.setAttribute('data-estado', estado);
        if (etiqueta) { etiqueta.textContent = mensaje; }
    }

    function vigilarServidor(intervaloMs) {
        // Abierta con doble clic (file://) no hay servidor que vigilar.
        if (location.protocol === 'file:') {
            set('aviso', 'Abierto como archivo · sin servidor');
            return;
        }

        function revisar() {
            var control = new AbortController();
            var limite = setTimeout(function () { control.abort(); }, 3000);
            fetch(location.pathname, { method: 'HEAD', cache: 'no-store', signal: control.signal })
                .then(function (respuesta) {
                    clearTimeout(limite);
                    if (respuesta.ok) {
                        set('ok', 'Servidor web en línea');
                    } else {
                        set('error', 'El servidor respondió ' + respuesta.status);
                    }
                })
                .catch(function () {
                    clearTimeout(limite);
                    set('error', 'Sin conexión con el servidor');
                });
        }

        set('espera', 'Comprobando servidor…');
        revisar();
        setInterval(revisar, intervaloMs || 5000);
    }

    window.EstadoConexion = { set: set, vigilarServidor: vigilarServidor };
})();
