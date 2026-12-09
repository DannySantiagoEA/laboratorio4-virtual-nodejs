/**
 * Gestor asincrono del enlace RS232 sobre COM2 con la libreria serialport.
 * - HU-02 (Tarea #7): Apertura segura (9600 bps, 8-N-1), lectura orientada a eventos
 *   e integracion con FrameParser.
 * - HU-03 (Tarea #14): Transmision encolada no bloqueante de tramas de control
 *   [0xAA, 0x01, MASCARA_LEDS, 0x55] para las salidas digitales 0 y 1.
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
    /**
     * @param {Object} [options]
     * @param {string} [options.path='COM2'] Nombre del puerto serial (ej. COM2).
     * @param {number} [options.baudRate=9600] Velocidad en baudios.
     * @param {number} [options.adcBits=8] Resolucion ADC del microcontrolador (8 o 10).
     * @param {number} [options.frameAnalogChannels=8] Canales ADC incluidos en la trama entrante.
     * @param {number} [options.vRef=5.0] Voltaje de referencia del ADC.
     */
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

        // Cola secuencial de escritura TX para evitar solapamiento de bytes sin bloquear RX
        this._writeQueue = Promise.resolve();
        this._drainSoportado = true; // Se ajusta automaticamente si el driver virtual no soporta FlushFileBuffers
        this.ultimoEstadoSalidas = null; // [salida0, salida1] transmitido por ultima vez

        this.statsTx = {
            commandsSent: 0,
            bytesSent: 0,
            txErrors: 0
        };

        // Reenviar eventos del parser hacia quien consuma SerialManager
        this.parser.on('frame', (trama) => this.emit('frame', trama));
        this.parser.on('invalidFrame', (detalle) => this.emit('invalidFrame', detalle));
    }

    /**
     * Lista los puertos COM disponibles actualmente en el sistema operativo.
     */
    async listarPuertos() {
        return SerialPort.list();
    }

    /**
     * Verifica que el puerto exista y lo abre de manera asincrona en modo 8-N-1.
     */
    async conectar() {
        if (this.estaConectado()) {
            return;
        }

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

        this.port = new SerialPort({
            path: this.portPath,
            baudRate: this.baudRate,
            dataBits: this.dataBits,
            stopBits: this.stopBits,
            parity: this.parity,
            autoOpen: false
        });

        // Registrar eventos antes de invocar open()
        this.port.on('data', (chunk) => {
            this.parser.push(chunk);
        });

        this.port.on('error', (err) => {
            this.emit('error', err);
        });

        this.port.on('close', () => {
            this.emit('close', {path: this.portPath});
        });

        await new Promise((resolve, reject) => {
            this.port.open((err) => {
                if (err) {
                    this.port = null;
                    return reject(
                            new Error(
                                    `No se pudo abrir ${this.portPath}: ${err.message}. ` +
                                    'Verifica que otro programa no este ocupando el puerto.'
                                    )
                            );
                }

                // Limpiar cualquier residuo en el buffer del SO al iniciar la sesion
                this.port.flush(() => resolve());
            });
        });

        this.emit('open', {
            path: this.portPath,
            baudRate: this.baudRate,
            frameLength: this.parser.frameLength,
            adcBits: this.parser.adcBits
        });
    }

    /**
     * Transmite un Buffer de bytes por el puerto abierto de manera secuencial
     * y asincrona (no bloquea la recepcion continua de tramas entrantes).
     * Tolera drivers de puertos virtuales en Windows que no implementan FlushFileBuffers.
     *
     * @param {Buffer|Array<number>} bytes
     * @returns {Promise<number>} Cantidad de bytes transmitidos
     */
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
                                // Controladores virtuales en Windows (ej. HHD) no soportan FlushFileBuffers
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

        // Mantener la cola sana aunque una escritura individual falle
        this._writeQueue = tareaEscritura.catch(() => {
        });

        return tareaEscritura;
    }

    /**
     * Tarea #14 (HU-03): Codifica y envia por RS232 la trama de control de 4 bytes
     * [0xAA, 0x01, MASCARA_LEDS, 0x55] cuando cambia la salida digital 0 o 1.
     *
     * @param {number|boolean|string} salida0 Estado de salida digital 0 (0 o 1)
     * @param {number|boolean|string} salida1 Estado de salida digital 1 (0 o 1)
     * @param {Object} [options]
     * @param {boolean} [options.soloSiCambio=false] Si es true, omite el envio si el estado no cambio
     * @returns {Promise<Object>} Resumen del comando enviado o rechazado por duplicado
     */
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

    /**
     * Espera cualquier escritura pendiente y cierra el puerto serial de forma segura.
     */
    async desconectar() {
        await this._writeQueue;

        if (!this.port) {
            return;
        }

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