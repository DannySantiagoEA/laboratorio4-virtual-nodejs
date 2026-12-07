/**
 * Gestor asincrono del enlace RS232 sobre COM2 con la libreria serialport.
 * Tarea #7 (HU-02): apertura segura (9600 bps, 8-N-1), lectura orientada a eventos,
 * integracion con FrameParser y liberacion limpia del puerto.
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
            // Emitir error controlado para que no tumbe el proceso Node.js si hay listener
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
     * Cierra y libera el puerto serial de forma segura.
     */
    async desconectar() {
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