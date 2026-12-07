/**
 * Parser binario asincrono para tramas RS232 del Laboratorio Virtual (Lab 4).
 * Tarea #7 (HU-02):
 *   - Sincroniza flujos fragmentados usando cabecera [0x7A, 0x7B] y cola [0x7C].
 *   - Extrae los 4 canales analogicos (0-3) y 2 canales digitales (0-1) con marca temporal.
 *   - Descarta ruido, cabeceras falsas o tramas corruptas sin detener Node.js ni emitir nulos.
 */

const {EventEmitter} = require('events');

const HEADER_BYTE_1 = 0x7a;
const HEADER_BYTE_2 = 0x7b;
const TAIL_BYTE = 0x7c;

const LAB4_ANALOG_COUNT = 4;  // Canales analogicos requeridos: 0, 1, 2, 3
const LAB4_DIGITAL_COUNT = 2; // Canales digitales requeridos: 0, 1

/**
 * Formatea una fecha en hora local con milisegundos compatible con DATETIME(3) de MySQL.
 * Ejemplo: "2026-12-06 21:45:12.348"
 *
 * @param {Date} fecha
 * @returns {string}
 */
function formatearTimestampMySQL(fecha = new Date()) {
    const pad2 = (n) => String(n).padStart(2, '0');
    const pad3 = (n) => String(n).padStart(3, '0');

    const anio = fecha.getFullYear();
    const mes = pad2(fecha.getMonth() + 1);
    const dia = pad2(fecha.getDate());
    const horas = pad2(fecha.getHours());
    const minutos = pad2(fecha.getMinutes());
    const segundos = pad2(fecha.getSeconds());
    const ms = pad3(fecha.getMilliseconds());

    return `${anio}-${mes}-${dia} ${horas}:${minutos}:${segundos}.${ms}`;
}

class FrameParser extends EventEmitter {
    /**
     * @param {Object} [options]
     * @param {number} [options.adcBits=8] Resolucion ADC (8 o 10 bits).
     * @param {number} [options.frameAnalogChannels=8] Cantidad de canales ADC que trae la trama del micro (8 en Lab 2/3, o 4 si se recorta el firmware).
     * @param {number} [options.vRef=5.0] Voltaje de referencia del ADC en voltios.
     */
    constructor(options = {}) {
        super();

        this.adcBits = Number(options.adcBits) === 10 ? 10 : 8;
        const canalesEnTrama = Number(options.frameAnalogChannels);
        this.frameAnalogChannels =
                Number.isInteger(canalesEnTrama) && canalesEnTrama >= LAB4_ANALOG_COUNT
                ? canalesEnTrama
                : 8;
        this.vRef = Number(options.vRef) > 0 ? Number(options.vRef) : 5.0;

        // Longitud total esperada de cada trama:
        // 2 (Header) + 1 (Digital) + (canalesEnTrama * bytesPorCanal) + 1 (Tail)
        // Por defecto (8 bits, 8 canales): 2 + 1 + 8 + 1 = 12 bytes
        this.bytesPerAnalogChannel = this.adcBits === 10 ? 2 : 1;
        this.maxAdcCount = this.adcBits === 10 ? 1023 : 255;
        this.frameLength = 2 + 1 + this.frameAnalogChannels * this.bytesPerAnalogChannel + 1;

        // Buffer acumulador para ensamblar tramas que lleguen partidas en multiples eventos 'data'
        this.buffer = Buffer.alloc(0);

        // Contadores de diagnostico
        this.stats = {
            validFrames: 0,
            corruptFrames: 0,
            discardedBytes: 0
        };
    }

    /**
     * Ingresa un nuevo bloque de bytes recibido desde serialport y procesa
     * todas las tramas completas disponibles sin bloquear el Event Loop.
     *
     * @param {Buffer} chunk
     */
    push(chunk) {
        if (!Buffer.isBuffer(chunk) || chunk.length === 0) {
            return;
        }

        this.buffer = Buffer.concat([this.buffer, chunk]);
        let cursor = 0;

        // Buscar cabeceras mientras haya bytes suficientes para una trama completa
        while (cursor <= this.buffer.length - this.frameLength) {
            if (this.buffer[cursor] === HEADER_BYTE_1 && this.buffer[cursor + 1] === HEADER_BYTE_2) {
                const tailIndex = cursor + this.frameLength - 1;

                if (this.buffer[tailIndex] === TAIL_BYTE) {
                    const rawFrame = this.buffer.subarray(cursor, cursor + this.frameLength);
                    const decoded = this._decodeFrame(rawFrame);

                    if (decoded) {
                        this.stats.validFrames += 1;
                        this.emit('frame', decoded);
                    } else {
                        this.stats.corruptFrames += 1;
                        this.emit('invalidFrame', {
                            reason: 'Error de validacion numerica al decodificar trama',
                            rawHex: rawFrame.toString('hex')
                        });
                    }

                    cursor += this.frameLength;
                } else {
                    // Cabecera falsa o trama truncada/corrupta: descartar 1 byte y resincronizar
                    this.stats.corruptFrames += 1;
                    this.stats.discardedBytes += 1;
                    this.emit('invalidFrame', {
                        reason: `Cola invalida: esperado 0x7C, recibido 0x${this.buffer[tailIndex]
                                .toString(16)
                                .padStart(2, '0')
                                .toUpperCase()}`,
                        discardedByte: this.buffer[cursor]
                    });
                    cursor += 1;
                }
            } else {
                // Byte de ruido fuera de sincronismo: descartar y seguir buscando 0x7A 0x7B
                this.stats.discardedBytes += 1;
                cursor += 1;
            }
        }

        // Conservar solo el remanente incompleto (siempre menor que this.frameLength)
        // Se usa Buffer.from para liberar de memoria el buffer anterior completo
        this.buffer =
                cursor < this.buffer.length
                ? Buffer.from(this.buffer.subarray(cursor))
                : Buffer.alloc(0);
    }

    /**
     * Decodifica una trama validada extrayendo los 4 canales analogicos (0-3)
     * y los 2 canales digitales (0-1) requeridos por el Laboratorio 4.
     *
     * @param {Buffer} frame
     * @returns {Object|null}
     */
    _decodeFrame(frame) {
        try {
            const now = new Date();
            const rawDigitalByte = frame[2];

            // Extraer las 2 entradas digitales requeridas (Canal Digital 0 y Canal Digital 1)
            const digitalChannels = [];
            for (let i = 0; i < LAB4_DIGITAL_COUNT; i += 1) {
                const bit = (rawDigitalByte >> i) & 0x01;
                if (bit !== 0 && bit !== 1) {
                    return null;
                }
                digitalChannels.push(bit);
            }

            // Extraer los 4 canales analogicos requeridos (Canal 0 a Canal 3)
            const analogCounts = [];
            const analogChannels = [];
            for (let ch = 0; ch < LAB4_ANALOG_COUNT; ch += 1) {
                let count;
                if (this.adcBits === 8) {
                    count = frame[3 + ch];
                } else {
                    const offset = 3 + ch * 2;
                    count = ((frame[offset] << 8) | frame[offset + 1]) & 0x03ff;
                }

                const voltage = Number(((count * this.vRef) / this.maxAdcCount).toFixed(3));
                if (!Number.isFinite(voltage) || voltage < 0 || voltage > this.vRef + 0.001) {
                    return null;
                }

                analogCounts.push(count);
                analogChannels.push(voltage);
            }

            return {
                sequence: this.stats.validFrames + 1,
                timestamp: formatearTimestampMySQL(now),
                timestampIso: now.toISOString(),
                epochMs: now.getTime(),
                analogChannels, // [ch0, ch1, ch2, ch3] en voltios (0.000 .. 5.000 V)
                analogCounts, // [adc0, adc1, adc2, adc3] en cuentas crudas
                digitalChannels, // [dig0, dig1] en {0, 1}
                rawDigitalByte
            };
        } catch (error) {
            return null;
        }
    }

    /**
     * Reinicia el acumulador interno (util tras reconexion del puerto serial).
     */
    reset() {
        this.buffer = Buffer.alloc(0);
    }

    /**
     * Retorna copia de las estadisticas acumuladas del parser.
     */
    getStats() {
        return {...this.stats, bufferedBytes: this.buffer.length};
    }
}

module.exports = {
    FrameParser,
    HEADER_BYTE_1,
    HEADER_BYTE_2,
    TAIL_BYTE,
    LAB4_ANALOG_COUNT,
    LAB4_DIGITAL_COUNT,
    formatearTimestampMySQL
};