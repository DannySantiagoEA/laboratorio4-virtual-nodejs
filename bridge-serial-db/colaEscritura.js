/**
 * Gestor asincrono del enlace RS232 sobre COM2 con la libreria serialport.
 * Tarea #7 (HU-02): apertura segura (9600 bps, 8-N-1), lectura orientada a eventos,
 * integracion con FrameParser y liberacion limpia del puerto.
 * Tarea #9 (HU-02): reconexion automatica con espera exponencial si el puerto
 * no se puede abrir o se cierra inesperadamente (Proteus detenido, puente
 * COM1 <-> COM2 apagado), y proteccion del proceso ante errores del parser.
 */

const {EventEmitter} = require('events');
const {SerialPort} = require('serialport');
const {FrameParser} = require('./frameParser');

class SerialManager extends EventEmitter {
    /**
     * @param {Object} [options]
     * @param {string} [options.path='COM2'] Nombre del puerto serial (ej. COM2).
     * @param {number} [options.baudRate=9600] Velocidad en baudios.
     * @param {number} [options.adcBits=8] Resolucion ADC del microcontrolador (8 o 10).
     * @param {number} [options.frameAnalogChannels=8] Canales ADC incluidos en la trama entrante.
     * @param {number} [options.vRef=5.0] Voltaje de referencia del ADC.
     * @param {boolean} [options.reconectar=true] Reabrir el puerto automaticamente si se pierde (Tarea #9).
     * @param {number} [options.esperaReconexionMs=2000] Primera espera antes de reintentar la apertura.
     * @param {number} [options.esperaReconexionMaxMs=15000] Espera maxima entre reintentos.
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

        // Tarea #9: estado de la reconexion automatica
        this.reconectar = options.reconectar !== false;
        this.esperaReconexionInicialMs = Number(options.esperaReconexionMs) || 2000;
        this.esperaReconexionMaxMs = Number(options.esperaReconexionMaxMs) || 15000;
        this.esperaReconexionMs = this.esperaReconexionInicialMs;
        this.temporizadorReconexion = null;
        this.cierreManual = false;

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
     * Tarea #9: intenta abrir el puerto y, si no se puede, sigue intentando
     * en segundo plano sin detener el proceso. Usar este metodo en lugar de
     * conectar() cuando el puente debe sobrevivir a que COM2 no exista aun.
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

        const puerto = new SerialPort({
            path: this.portPath,
            baudRate: this.baudRate,
            dataBits: this.dataBits,
            stopBits: this.stopBits,
            parity: this.parity,
            autoOpen: false
        });

        // Registrar eventos antes de invocar open()
        puerto.on('data', (chunk) => {
            try {
                this.parser.push(chunk);
            } catch (error) {
                // Tarea #9: un byte raro nunca debe tumbar el proceso; se limpia el buffer y se sigue
                this.parser.reset();
                this.emit('error', new Error(`Error procesando datos seriales: ${error.message}`));
            }
        });

        puerto.on('error', (err) => {
            // Emitir error controlado para que no tumbe el proceso Node.js si hay listener
            this.emit('error', err);
        });

        puerto.on('close', () => {
            if (this.port === puerto) {
                this.port = null;
            }
            this.emit('close', {path: this.portPath});
            if (!this.cierreManual) {
                this._programarReconexion(); // Tarea #9: el puerto se perdio sin que lo pidieramos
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

                // Limpiar cualquier residuo en el buffer del SO al iniciar la sesion
                puerto.flush(() => resolve());
            });
        });

        this.port = puerto;
        this.esperaReconexionMs = this.esperaReconexionInicialMs;

        this.emit('open', {
            path: this.portPath,
            baudRate: this.baudRate,
            frameLength: this.parser.frameLength,
            adcBits: this.parser.adcBits
        });
    }

    /**
     * Tarea #9: programa un nuevo intento de apertura con espera exponencial
     * (2 s, 4 s, 8 s... hasta esperaReconexionMaxMs).
     */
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

    /**
     * Transmite un Buffer de bytes por el puerto abierto (preparado para HU-03).
     *
     * @param {Buffer|Array<number>} bytes
     * @returns {Promise<void>}
     */
    async enviarBytes(bytes) {
        if (!this.estaConectado()) {
            throw new Error(`El puerto ${this.portPath} no esta abierto para transmision.`);
        }

        const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);

        await new Promise((resolve, reject) => {
            this.port.write(payload, (writeErr) => {
                if (writeErr) {
                    return reject(writeErr);
                }
                this.port.drain((drainErr) => {
                    if (drainErr) {
                        return reject(drainErr);
                    }
                    resolve();
                });
            });
        });
    }

    /**
     * Cierra y libera el puerto serial de forma segura (sin reconexion).
     */
    async desconectar() {
        this.cierreManual = true;
        clearTimeout(this.temporizadorReconexion);
        this.temporizadorReconexion = null;

        if (!this.port) {
            return;
        }

        const puertoACerrar = this.port;
        this.port = null;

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
}

module.exports = {
    SerialManager
};