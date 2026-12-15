/**
 * Gestor asincrono del enlace RS232 sobre COM2 con la libreria serialport.
 * - HU-02 (Tarea #7): Apertura segura (9600 bps, 8-N-1) y parser de tramas RS232.
 * - HU-02 (Tarea #9): Reconexion automatica exponencial y proteccion ante errores del parser.
 * - HU-03 (Tarea #14): Cola secuencial TX no bloqueante, comando [0xAA, 0x01, MASK, 0x55]
 *                      y compatibilidad con controladores virtuales Windows (HHD).
 * - HU-01 (Tarea #4): Keepalive de lectura (SERIAL_KEEPALIVE_MS) para que el driver de HHD
 *                      entregue las tramas de forma continua y no en lotes.
 */

const {EventEmitter} = require('events');
const {SerialPort} = require('serialport');
const {FrameParser} = require('./frameParser');
const {
    normalizarEstadoDigital,
    construirMascaraSalidas,
    construirTramaControlSalidas,
    formatearTramaHex
} = require('./commandEncoder');

class SerialManager extends EventEmitter {
    constructor(options = {}) {
        super();

        this.portPath = (options.path || process.env.SERIAL_PORT || 'COM2').trim();
        this.baudRate = Number(options.baudRate || process.env.SERIAL_BAUDRATE) || 9600;
        this.dataBits = 8;
        this.stopBits = 1;
        this.parity = 'none';

        this.parser = new FrameParser({
            adcBits: options.adcBits || process.env.SERIAL_ADC_BITS || 8,
            frameAnalogChannels:
                    options.frameAnalogChannels || process.env.SERIAL_FRAME_ANALOG_CHANNELS || 8,
            vRef: options.vRef || process.env.SERIAL_VREF || 5.0
        });

        this.port = null;

        // Tarea #4: cada cuantos ms consultar las lineas de modem para despertar la lectura
        // (options.keepaliveMs o SERIAL_KEEPALIVE_MS; 20 por defecto; 0 = desactivado).
        const keepalive = options.keepaliveMs !== undefined ? options.keepaliveMs : process.env.SERIAL_KEEPALIVE_MS;
        this.keepaliveMs = keepalive === undefined || keepalive === '' ? 20 : Math.max(0, Number(keepalive) || 0);
        this.keepaliveTimer = null;
        this.keepalivePuerto = null;

        // Tarea #9: estado de reconexion automatica
        this.reconectar = options.reconectar !== false;
        this.esperaReconexionInicialMs = Number(options.esperaReconexionMs) || 2000;
        this.esperaReconexionMaxMs = Number(options.esperaReconexionMaxMs) || 15000;
        this.esperaReconexionMs = this.esperaReconexionInicialMs;
        this.temporizadorReconexion = null;
        this.cierreManual = false;

        // Tarea #14: cola secuencial de escritura TX y compatibilidad con drivers virtuales Windows
        this._writeQueue = Promise.resolve();
        this._drainSoportado = true;
        this.ultimoEstadoSalidas = null;

        this.statsTx = {
            commandsSent: 0,
            bytesSent: 0,
            txErrors: 0
        };

        this.parser.on('frame', (trama) => this.emit('frame', trama));
        this.parser.on('invalidFrame', (detalle) => this.emit('invalidFrame', detalle));
    }

    async listarPuertos() {
        return SerialPort.list();
    }

    /**
     * Tarea #9: intenta abrir el puerto y, si no existe aun o esta ocupado,
     * reintenta en segundo plano con espera exponencial sin detener el proceso.
     */
    async iniciar() {
        this.cierreManual = false;
        try {
            await this.conectar();
        } catch (error) {
            this.emit('error', error);
            this._programarReconexion();
        }
    }

    async conectar() {
        if (this.estaConectado()) {
            return;
        }

        this.cierreManual = false;

        const puertos = await this.listarPuertos();
        const encontrado = puertos.some(
                (p) => p.path.toUpperCase() === this.portPath.toUpperCase()
        );

        if (!encontrado) {
            const disponibles =
                    puertos.length > 0 ? puertos.map((p) => p.path).join(', ') : 'ninguno';
            throw new Error(
                    `El puerto "${this.portPath}" no esta disponible en el sistema (detectados: ${disponibles}). ` +
                    'Verifica que el puente COM1 <-> COM2 este activo en HHD Free Virtual Serial Ports.'
                    );
        }

        this.parser.reset();
        this.ultimoEstadoSalidas = null;
        this._drainSoportado = true;

        const puerto = new SerialPort({
            path: this.portPath,
            baudRate: this.baudRate,
            dataBits: this.dataBits,
            stopBits: this.stopBits,
            parity: this.parity,
            autoOpen: false
        });

        puerto.on('data', (chunk) => {
            try {
                this.parser.push(chunk);
            } catch (error) {
                this.parser.reset();
                this.emit('error', new Error(`Error procesando datos seriales: ${error.message}`));
            }
        });

        puerto.on('error', (err) => {
            this.emit('error', err);
        });

        puerto.on('close', () => {
            if (this.port === puerto) {
                this.port = null;
            }
            this._detenerKeepalive(puerto);
            this.emit('close', {path: this.portPath});
            if (!this.cierreManual) {
                this._programarReconexion();
            }
        });

        await new Promise((resolve, reject) => {
            puerto.open((err) => {
                if (err) {
                    return reject(
                            new Error(
                                    `No se pudo abrir ${this.portPath}: ${err.message}. ` +
                                    'Verifica que otro programa no este ocupando el puerto.'
                                    )
                            );
                }
                puerto.flush(() => resolve());
            });
        });

        this.port = puerto;
        this.esperaReconexionMs = this.esperaReconexionInicialMs;
        this._iniciarKeepalive(puerto);

        this.emit('open', {
            path: this.portPath,
            baudRate: this.baudRate,
            frameLength: this.parser.frameLength,
            adcBits: this.parser.adcBits
        });
    }

    _programarReconexion() {
        if (!this.reconectar || this.cierreManual || this.temporizadorReconexion) {
            return;
        }
        const esperaMs = this.esperaReconexionMs;
        this.emit('reconnecting', {path: this.portPath, esperaMs});

        this.temporizadorReconexion = setTimeout(async () => {
            this.temporizadorReconexion = null;
            if (this.cierreManual) {
                return;
            }
            try {
                await this.conectar();
            } catch (error) {
                this.esperaReconexionMs = Math.min(this.esperaReconexionMaxMs, esperaMs * 2);
                this.emit('error', error);
                this._programarReconexion();
            }
        }, esperaMs);
    }

    enviarBytes(bytes) {
        const payload = Buffer.isBuffer(bytes) ? Buffer.from(bytes) : Buffer.from(bytes);

        const tareaEscritura = this._writeQueue.then(async () => {
            if (!this.estaConectado()) {
                throw new Error(`El puerto ${this.portPath} no esta abierto para transmision.`);
            }

            if (payload.length === 0) {
                return 0;
            }

            await new Promise((resolve, reject) => {
                this.port.write(payload, (writeErr) => {
                    if (writeErr) {
                        return reject(writeErr);
                    }

                    if (!this._drainSoportado) {
                        return resolve();
                    }

                    this.port.drain((drainErr) => {
                        if (drainErr) {
                            const msg = String(drainErr.message || '');
                            const esFlushNoSoportado =
                                    msg.includes('FlushFileBuffers') ||
                                    msg.includes('error code 1') ||
                                    drainErr.errno === 1;

                            if (esFlushNoSoportado) {
                                this._drainSoportado = false;
                                return resolve();
                            }
                            return reject(drainErr);
                        }
                        resolve();
                    });
                });
            });

            this.statsTx.bytesSent += payload.length;
            return payload.length;
        });

        this._writeQueue = tareaEscritura.catch(() => {
        });
        return tareaEscritura;
    }

    async enviarComandoSalidas(salida0, salida1, options = {}) {
        const s0 = normalizarEstadoDigital(salida0, 'salida0');
        const s1 = normalizarEstadoDigital(salida1, 'salida1');
        const soloSiCambio = Boolean(options.soloSiCambio);

        if (
                soloSiCambio &&
                this.ultimoEstadoSalidas &&
                this.ultimoEstadoSalidas[0] === s0 &&
                this.ultimoEstadoSalidas[1] === s1
                ) {
            return {
                enviado: false,
                omitidoPorSinCambio: true,
                salida0: s0,
                salida1: s1
            };
        }

        const mascara = construirMascaraSalidas(s0, s1);
        const trama = construirTramaControlSalidas(s0, s1);
        const tramaHex = formatearTramaHex(trama);

        try {
            await this.enviarBytes(trama);

            this.statsTx.commandsSent += 1;
            this.ultimoEstadoSalidas = [s0, s1];

            const detalle = {
                enviado: true,
                omitidoPorSinCambio: false,
                secuenciaTx: this.statsTx.commandsSent,
                salida0: s0,
                salida1: s1,
                mascara,
                mascaraBinaria: mascara.toString(2).padStart(2, '0'),
                tramaHex,
                trama
            };

            this.emit('commandSent', detalle);
            return detalle;
        } catch (error) {
            this.statsTx.txErrors += 1;
            throw error;
    }
    }

    async desconectar() {
        this.cierreManual = true;
        clearTimeout(this.temporizadorReconexion);
        this.temporizadorReconexion = null;

        await this._writeQueue;

        if (!this.port) {
            return;
        }

        this._detenerKeepalive();
        const puertoACerrar = this.port;
        this.port = null;
        this.ultimoEstadoSalidas = null;

        if (!puertoACerrar.isOpen) {
            return;
        }

        await new Promise((resolve) => {
            puertoACerrar.close((err) => {
                if (err) {
                    console.error(`[SERIAL] Aviso al cerrar ${this.portPath}:`, err.message);
                }
                resolve();
            });
        });
    }

    /**
     * Con el driver de HHD Free Virtual Serial Ports se observo (Tarea #4) que la lectura pendiente
     * de Node en Windows no se completa cuando llegan datos: las tramas llegan en lotes de varios
     * segundos, todas con el mismo timestamp. Consultar las lineas de modem (GetCommModemStatus)
     * cada pocos ms "despierta" la lectura y los datos llegan continuos (medido: sin sondeo en lotes,
     * con sondeo de 20 ms continuo, mediana de 93 ms para Ts = 100 ms).
     * Es inofensivo con puertos reales. Se desactiva con SERIAL_KEEPALIVE_MS=0.
     * Se arranca en cada (re)conexion y se detiene al cerrar ese puerto.
     */
    _iniciarKeepalive(puerto) {
        this._detenerKeepalive();
        if (!this.keepaliveMs) {
            return;
        }
        this.keepalivePuerto = puerto;
        this.keepaliveTimer = setInterval(() => {
            if (puerto.isOpen) {
                puerto.get(() => {});
            }
        }, this.keepaliveMs);
        this.keepaliveTimer.unref();
    }

    _detenerKeepalive(puerto) {
        if (puerto && this.keepalivePuerto !== puerto) {
            return;
        }
        if (this.keepaliveTimer) {
            clearInterval(this.keepaliveTimer);
            this.keepaliveTimer = null;
        }
        this.keepalivePuerto = null;
    }

    estaConectado() {
        return Boolean(this.port && this.port.isOpen);
    }

    getEstadisticasParser() {
        return this.parser.getStats();
    }

    getEstadisticasTx() {
        return {
            ...this.statsTx,
            ultimoEstadoSalidas: this.ultimoEstadoSalidas ? [...this.ultimoEstadoSalidas] : null
        };
    }
}

module.exports = {
    SerialManager
};