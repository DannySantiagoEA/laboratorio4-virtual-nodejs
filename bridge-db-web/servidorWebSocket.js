/**
 * Servidor WebSocket del Puente 2 (MySQL <-> usuarios web).
 *
 * Tarea #19 (HU-06): suscripciones independientes por canal y multiples usuarios.
 *   - Cada pagina (o cada usuario) se suscribe solo a los canales que necesita:
 *       analogico 0..3  -> ViewChannel0..3.html
 *       digital   0..1  -> ViewDigital0..1.html
 *       salida    0..1  -> ToggleDigital0..1.html
 *   - Un mismo cliente puede tener varias suscripciones a la vez.
 *   - Un solo ciclo de consulta por canal, sin importar cuantos usuarios lo
 *     miren: con 10 pestanas abiertas en el canal 0 se hace 1 consulta, no 10.
 *     Cada cliente guarda su propio cursor (ultimoId) y solo recibe las filas
 *     que aun no tiene.
 *
 * Tarea #35 (HU-07), lado servidor: recibe los eventos de conmutacion de las
 * paginas ToggleDigital, cambia el estado en MySQL y responde con una
 * confirmacion al que lo pidio y un aviso 'estado_salida' a todos los que
 * miran esa salida.
 *
 * Protocolo (JSON por mensaje):
 *   Cliente -> servidor
 *     {accion:'suscribir',   tipo:'analogico'|'digital'|'salida', canal, limite?, desdeId?}
 *     {accion:'desuscribir', tipo, canal}
 *     {accion:'conmutar',    canal, idSolicitud}
 *     {accion:'establecer',  canal, estado, idSolicitud}
 *     {accion:'ping'}
 *   Servidor -> cliente
 *     {evento:'serie',         tipo, canal, unidad, ultimoId, muestras:[{id,tiempo,dato}]}
 *     {evento:'actualizacion', tipo, canal, unidad, ultimoId, muestras:[...]}
 *     {evento:'estado_salida', tipo:'salida', canal, estado, actualizado, origen, historial?}
 *     {evento:'confirmacion',  idSolicitud, ok, canal, estado?, estadoAnterior?, cambio?, mensaje?}
 *     {evento:'error',         mensaje, tipo?, canal?}
 *     {evento:'pong'}
 *
 */

const {WebSocketServer, WebSocket} = require('ws');
const repo = require('./repositorioWebDB');

const TIPO_SALIDA = 'salida';
const MAX_SUSCRIPCIONES_POR_CLIENTE = 8; // las 8 paginas del portal
const TAMANO_MAXIMO_MENSAJE = 4 * 1024; // bytes: los mensajes del protocolo son muy cortos

/**
 * Nombre unico de un canal: 'analogico:0', 'digital:1', 'salida:0'...
 */
function claveCanal(tipo, canal) {
    return `${tipo}:${canal}`;
}

/**
 * Valida tipo y canal de una suscripcion. Lanza RangeError/TypeError si no son validos.
 *
 * @returns {{tipo: string, canal: number}}
 */
function validarCanal(tipo, canal) {
    const tipoNorm = String(tipo || '').trim().toLowerCase();
    if (tipoNorm === 'analogico') {
        return {tipo: tipoNorm, canal: repo.validarCanalAnalogico(canal)};
    }
    if (tipoNorm === 'digital') {
        return {tipo: tipoNorm, canal: repo.validarCanalDigital(canal)};
    }
    if (tipoNorm === TIPO_SALIDA) {
        return {tipo: tipoNorm, canal: repo.validarCanalSalida(canal)};
    }
    throw new TypeError(`Tipo de canal invalido: "${String(tipo)}". Use analogico, digital o salida.`);
}

function leerMuestrasDesde(tipo, canal, ultimoId, limite) {
    return tipo === 'analogico'
            ? repo.obtenerMuestrasAnalogicasDesde(canal, ultimoId, limite)
            : repo.obtenerMuestrasDigitalesDesde(canal, ultimoId, limite);
}

function leerSerieInicial(tipo, canal, limite) {
    return tipo === 'analogico'
            ? repo.obtenerSerieAnalogica(canal, limite)
            : repo.obtenerSerieDigital(canal, limite);
}

class ServidorWebSocket {
    /**
     * @param {Object} opciones
     * @param {import('http').Server} opciones.servidorHttp Servidor de servidorHttp.js (mismo puerto).
     * @param {number} [opciones.periodoMs=250] Tiempo entre consultas de datos nuevos.
     * @param {number} [opciones.latidoMs=30000] Cada cuanto se verifica que los clientes sigan vivos.
     * @param {number} [opciones.limiteLote=200] Filas maximas por canal y por ciclo.
     */
    constructor({servidorHttp, periodoMs = 250, latidoMs = 30000, limiteLote = 200}) {
        this.periodoMs = periodoMs;
        this.latidoMs = latidoMs;
        this.limiteLote = limiteLote;

        /** clave de canal -> Map(cliente -> {ultimoId}) */
        this.canales = new Map();
        /** canal de salida (0/1) -> ultimo estado conocido {estado, actualizado} */
        this.estadosSalida = new Map();

        this.siguienteIdCliente = 1;
        this.activo = false;
        this.temporizadorCiclo = null;
        this.temporizadorLatido = null;
        this.erroresCiclo = new Set();
        this.stats = {conexiones: 0, mensajesEnviados: 0, conmutaciones: 0};

        this.wss = new WebSocketServer({server: servidorHttp, maxPayload: TAMANO_MAXIMO_MENSAJE});
        this.wss.on('connection', (ws, req) => this._alConectar(ws, req));
        this.wss.on('error', (error) => console.error('[BRIDGE-WEB][WS] Error del servidor:', error.message));
    }

    iniciar() {
        if (this.activo) {
            return;
        }
        this.activo = true;
        this._programarCiclo();

        // Latido: un cliente que no responde al ping (wifi caido, portatil suspendido)
        // se cierra para no seguir consultando y enviando datos a nadie.
        this.temporizadorLatido = setInterval(() => {
            for (const ws of this.wss.clients) {
                if (ws.vivo === false) {
                    ws.terminate();
                    continue;
                }
                ws.vivo = false;
                ws.ping();
            }
        }, this.latidoMs);
    }

    async detener() {
        this.activo = false;
        clearTimeout(this.temporizadorCiclo);
        clearInterval(this.temporizadorLatido);
        for (const ws of this.wss.clients) {
            ws.close(1001, 'Servidor detenido');
        }
        await new Promise((resolve) => this.wss.close(() => resolve()));
    }

    getEstadisticas() {
        const suscripciones = {};
        for (const [clave, clientes] of this.canales) {
            suscripciones[clave] = clientes.size;
        }
        return {...this.stats, clientesConectados: this.wss.clients.size, suscripciones};
    }

    // ------------------------------------------------------------------
    // Conexion de clientes
    // ------------------------------------------------------------------

    _alConectar(ws, req) {
        ws.idCliente = this.siguienteIdCliente++;
        ws.vivo = true;
        ws.suscripciones = new Set();
        ws.conmutando = new Set(); // salidas con una conmutacion en curso para este cliente
        this.stats.conexiones += 1;

        const origen = req.socket.remoteAddress;
        console.log(`[BRIDGE-WEB][WS] Cliente #${ws.idCliente} conectado desde ${origen} ` +
                `(${this.wss.clients.size} conectados).`);

        ws.on('pong', () => {
            ws.vivo = true;
        });
        ws.on('message', (datos, esBinario) => this._alRecibir(ws, datos, esBinario));
        ws.on('close', () => {
            this._quitarCliente(ws);
            console.log(`[BRIDGE-WEB][WS] Cliente #${ws.idCliente} desconectado ` +
                    `(${this.wss.clients.size} conectados).`);
        });
        ws.on('error', (error) => {
            // Mensaje mayor a maxPayload u otro error del socket: ws cierra la conexion
            console.warn(`[BRIDGE-WEB][WS] Cliente #${ws.idCliente}: ${error.message}`);
        });
    }

    _quitarCliente(ws) {
        for (const clave of [...ws.suscripciones]) {
            this._quitarDeCanal(ws, clave);
        }
    }

    /**
     * Quita al cliente de un canal; si el canal queda sin nadie, deja de consultarse.
     */
    _quitarDeCanal(ws, clave) {
        const clientes = this.canales.get(clave);
        if (clientes) {
            clientes.delete(ws);
            if (clientes.size === 0) {
                this.canales.delete(clave);
            }
        }
        ws.suscripciones.delete(clave);
    }

    _enviar(ws, objeto) {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(objeto));
            this.stats.mensajesEnviados += 1;
        }
    }

    // ------------------------------------------------------------------
    // Mensajes de los clientes
    // ------------------------------------------------------------------

    async _alRecibir(ws, datos, esBinario) {
        if (esBinario) {
            return this._enviar(ws, {evento: 'error', mensaje: 'Solo se aceptan mensajes JSON de texto.'});
        }
        let msg;
        try {
            msg = JSON.parse(String(datos));
        } catch (_error) {
            return this._enviar(ws, {evento: 'error', mensaje: 'Mensaje con JSON invalido.'});
        }
        if (!msg || typeof msg !== 'object') {
            return this._enviar(ws, {evento: 'error', mensaje: 'Se esperaba un objeto JSON.'});
        }

        try {
            switch (msg.accion) {
                case 'suscribir':
                    return await this._suscribir(ws, msg);
                case 'desuscribir':
                    return this._desuscribir(ws, msg);
                case 'conmutar':
                case 'establecer':
                    return await this._cambiarSalida(ws, msg);
                case 'ping':
                    return this._enviar(ws, {evento: 'pong', hora: Date.now()});
                default:
                    return this._enviar(ws, {evento: 'error', mensaje: `Accion desconocida: "${String(msg.accion)}".`});
            }
        } catch (error) {
            // Errores de validacion (canal 7, estado 5...) o MySQL caido tras los reintentos
            const esDeValidacion = error instanceof RangeError || error instanceof TypeError;
            if (!esDeValidacion) {
                console.error(`[BRIDGE-WEB][WS] Error atendiendo "${msg.accion}" del cliente #${ws.idCliente}:`,
                        error.code || error.message);
            }
            const respuesta = {
                evento: 'error',
                mensaje: esDeValidacion ? error.message : 'La base de datos no esta disponible. Intenta de nuevo.',
                tipo: msg.tipo,
                canal: msg.canal
            };
            if (msg.idSolicitud !== undefined) {
                // Las paginas Toggle esperan una confirmacion; se le avisa que fallo
                this._enviar(ws, {evento: 'confirmacion', idSolicitud: msg.idSolicitud, ok: false,
                    canal: msg.canal, mensaje: respuesta.mensaje});
            } else {
                this._enviar(ws, respuesta);
            }
        }
    }

    async _suscribir(ws, msg) {
        const {tipo, canal} = validarCanal(msg.tipo, msg.canal);
        const clave = claveCanal(tipo, canal);

        // Volver a suscribirse al mismo canal (boton "Reanudar") reemplaza la anterior
        this._quitarDeCanal(ws, clave);

        if (ws.suscripciones.size >= MAX_SUSCRIPCIONES_POR_CLIENTE) {
            throw new RangeError(`Maximo ${MAX_SUSCRIPCIONES_POR_CLIENTE} suscripciones por conexion.`);
        }

        if (tipo === TIPO_SALIDA) {
            const actual = await repo.obtenerEstadoSalida(canal);
            const historial = await repo.obtenerHistorialSalidas(canal, msg.limite || 20);
            this.estadosSalida.set(canal, {estado: actual.estado, actualizado: actual.actualizado});
            this._registrar(ws, clave, {});
            return this._enviar(ws, {
                evento: 'estado_salida', tipo: TIPO_SALIDA, canal,
                estado: actual.estado, actualizado: actual.actualizado, origen: 'suscripcion', historial
            });
        }

        // Canales de datos: serie inicial o, si el cliente ya tenia datos
        // (reconexion o "Reanudar"), solo lo que le falta desde su ultimoId.
        const desdeId = Number(msg.desdeId) > 0 ? Number(msg.desdeId) : 0;
        const serie = desdeId > 0
                ? await leerMuestrasDesde(tipo, canal, desdeId, 500)
                : await leerSerieInicial(tipo, canal, msg.limite);

        // Se registra DESPUES de responder con su serie: asi el ciclo le envia
        // solo filas con id > serie.ultimoId (ni repetidas ni perdidas).
        this._enviar(ws, {evento: desdeId > 0 ? 'actualizacion' : 'serie', ...serie});
        this._registrar(ws, clave, {ultimoId: serie.ultimoId});
    }

    _registrar(ws, clave, datosCliente) {
        if (ws.readyState !== WebSocket.OPEN) {
            return; // se desconecto mientras se consultaba su serie inicial
        }
        if (!this.canales.has(clave)) {
            this.canales.set(clave, new Map());
        }
        this.canales.get(clave).set(ws, datosCliente);
        ws.suscripciones.add(clave);
    }

    _desuscribir(ws, msg) {
        const {tipo, canal} = validarCanal(msg.tipo, msg.canal);
        this._quitarDeCanal(ws, claveCanal(tipo, canal));
    }

    /**
     * Tarea #35 (servidor): conmuta o fija la salida, confirma al que lo pidio y
     * avisa a todos los suscritos a esa salida (otras pestanas, otros usuarios).
     */
    async _cambiarSalida(ws, msg) {
        const canal = repo.validarCanalSalida(msg.canal);
        const idSolicitud = msg.idSolicitud !== undefined ? msg.idSolicitud : null;

        if (ws.conmutando.has(canal)) {
            // Doble clic: la primera solicitud aun no termina; no se encola otra
            return this._enviar(ws, {evento: 'confirmacion', idSolicitud, ok: false, canal,
                mensaje: 'Ya hay un cambio en curso para esta salida.'});
        }

        ws.conmutando.add(canal);
        try {
            const resultado = msg.accion === 'conmutar'
                    ? await repo.conmutarSalidaDigital(canal)
                    : await repo.establecerEstadoSalida(canal, msg.estado);

            this.stats.conmutaciones += resultado.cambio ? 1 : 0;
            this.estadosSalida.set(canal, {estado: resultado.estado, actualizado: resultado.actualizado});

            this._enviar(ws, {evento: 'confirmacion', idSolicitud, ok: true, ...resultado});

            if (resultado.cambio) {
                console.log(`[BRIDGE-WEB][WS] Cliente #${ws.idCliente}: salida ${canal} ` +
                        `${resultado.estadoAnterior} -> ${resultado.estado}`);
                this._difundirEstadoSalida(canal, resultado.estado, resultado.actualizado, 'web');
            }
        } finally {
            ws.conmutando.delete(canal);
        }
    }

    _difundirEstadoSalida(canal, estado, actualizado, origen) {
        const clientes = this.canales.get(claveCanal(TIPO_SALIDA, canal));
        if (!clientes) {
            return;
        }
        const mensaje = {evento: 'estado_salida', tipo: TIPO_SALIDA, canal, estado, actualizado, origen};
        for (const ws of clientes.keys()) {
            this._enviar(ws, mensaje);
        }
    }

    // ------------------------------------------------------------------
    // Ciclo periodico: MySQL -> clientes suscritos
    // ------------------------------------------------------------------

    _programarCiclo() {
        if (this.activo) {
            this.temporizadorCiclo = setTimeout(() => this._ciclo(), this.periodoMs);
        }
    }

    async _ciclo() {
        const tareas = [];
        let haySalidas = false;

        for (const [clave, clientes] of this.canales) {
            const [tipo, canalTexto] = clave.split(':');
            if (tipo === TIPO_SALIDA) {
                haySalidas = true;
            } else if (clientes.size > 0) {
                tareas.push(this._actualizarCanal(tipo, Number(canalTexto), clientes));
            }
        }
        if (haySalidas) {
            tareas.push(this._revisarSalidas());
        }

        const resultados = await Promise.allSettled(tareas);
        const fallo = resultados.find((r) => r.status === 'rejected');
        if (fallo) {
            const codigo = fallo.reason.code || fallo.reason.message;
            if (!this.erroresCiclo.has(codigo)) { // un aviso por tipo de error
                this.erroresCiclo.add(codigo);
                console.error(`[BRIDGE-WEB][WS] Error consultando MySQL: ${codigo}. Se reintenta en el siguiente ciclo.`);
            }
        } else if (this.erroresCiclo.size > 0) {
            this.erroresCiclo.clear();
            console.log('[BRIDGE-WEB][WS] MySQL disponible de nuevo; se reanuda el envio en vivo.');
        }

        this._programarCiclo();
    }

    /**
     * Una sola consulta por canal desde el cursor mas atrasado de sus clientes;
     * a cada cliente se le envian solo las filas posteriores a su propio cursor.
     */
    async _actualizarCanal(tipo, canal, clientes) {
        let desde = Infinity;
        for (const datos of clientes.values()) {
            desde = Math.min(desde, datos.ultimoId);
        }
        if (!Number.isFinite(desde)) {
            return;
        }

        const lote = await leerMuestrasDesde(tipo, canal, desde, this.limiteLote);
        if (lote.muestras.length === 0) {
            return;
        }

        for (const [ws, datos] of clientes) {
            const nuevas = lote.muestras.filter((m) => m.id > datos.ultimoId);
            if (nuevas.length === 0) {
                continue;
            }
            datos.ultimoId = nuevas[nuevas.length - 1].id;
            this._enviar(ws, {
                evento: 'actualizacion', tipo: lote.tipo, canal: lote.canal, unidad: lote.unidad,
                ultimoId: datos.ultimoId, muestras: nuevas
            });
        }
    }

    /**
     * Detecta cambios de las salidas hechos por fuera de esta pagina
     * (phpMyAdmin, otro servidor) y los difunde.
     */
    async _revisarSalidas() {
        const salidas = await repo.obtenerTodasLasSalidas();
        for (const s of salidas) {
            const conocido = this.estadosSalida.get(s.canal);
            if (!conocido || conocido.estado !== s.estado) {
                this.estadosSalida.set(s.canal, {estado: s.estado, actualizado: s.actualizado});
                if (conocido) {
                    this._difundirEstadoSalida(s.canal, s.estado, s.actualizado, 'externo');
                }
            }
        }
    }
}

module.exports = {
    ServidorWebSocket
};