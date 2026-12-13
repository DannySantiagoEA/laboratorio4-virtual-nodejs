/**
 * Codificador de tramas de control RS232 (PC -> Microcontrolador) para el Lab 4.
 * Tarea #14 (HU-03):
 *   - Protocolo compatible con el firmware ATmega328P en Proteus:
 *       [0xAA, 0x01, MASCARA_LEDS, 0x55]
 *   - Bit 0 de MASCARA_LEDS -> Salida Digital 0 (LED 1 / PB0 / pin 8)
 *   - Bit 1 de MASCARA_LEDS -> Salida Digital 1 (LED 2 / PB1 / pin 9)
 */

const CMD_HEADER = 0xaa;
const CMD_TIPO_LEDS = 0x01;
const CMD_TAIL = 0x55;
const LAB4_OUTPUT_MASK = 0x03; // Solo 2 salidas digitales activas en Lab 4 (bits 0 y 1)

/**
 * Normaliza un valor booleano, numerico o textual ("0"/"1") al entero binario 0 o 1.
 * Lanza TypeError si recibe un valor invalido (evita transmision de estados corruptos).
 *
 * @param {number|boolean|string} valor
 * @param {string} [etiqueta='salida']
 * @returns {0|1}
 */
function normalizarEstadoDigital(valor, etiqueta = 'salida') {
    if (valor === 0 || valor === false || valor === '0') {
        return 0;
    }
    if (valor === 1 || valor === true || valor === '1') {
        return 1;
    }
    throw new TypeError(
            `Estado invalido para ${etiqueta}: se esperaba 0/1 o booleano, recibido "${String(valor)}".`
            );
}

/**
 * Calcula el byte de mascara para las salidas digitales 0 y 1:
 *   bit 0 = salida0, bit 1 = salida1 -> rango [0x00 .. 0x03]
 *
 * @param {number|boolean|string} salida0
 * @param {number|boolean|string} salida1
 * @returns {number}
 */
function construirMascaraSalidas(salida0, salida1) {
    const s0 = normalizarEstadoDigital(salida0, 'salida0');
    const s1 = normalizarEstadoDigital(salida1, 'salida1');
    return ((s1 << 1) | s0) & LAB4_OUTPUT_MASK;
}

/**
 * Construye la trama binaria de 4 bytes para conmutar las salidas digitales 0 y 1:
 *   [0xAA, 0x01, MASCARA_LEDS, 0x55]
 *
 * @param {number|boolean|string} salida0
 * @param {number|boolean|string} salida1
 * @returns {Buffer}
 */
function construirTramaControlSalidas(salida0, salida1) {
    const mascara = construirMascaraSalidas(salida0, salida1);
    return Buffer.from([CMD_HEADER, CMD_TIPO_LEDS, mascara, CMD_TAIL]);
}

/**
 * Construye la trama binaria de 4 bytes directamente desde una mascara de 4 bits (0x00..0x0F).
 *
 * @param {number} mascara
 * @returns {Buffer}
 */
function construirTramaMascaraLeds(mascara) {
    if (!Number.isInteger(mascara) || mascara < 0 || mascara > 0x0f) {
        throw new RangeError(
                `Mascara de LEDs fuera de rango: esperado entero entre 0x00 y 0x0F, recibido "${String(mascara)}".`
                );
    }
    return Buffer.from([CMD_HEADER, CMD_TIPO_LEDS, mascara & 0x0f, CMD_TAIL]);
}

/**
 * Convierte un Buffer o arreglo de bytes a texto hexadecimal legible.
 * Ejemplo: "[0xAA, 0x01, 0x03, 0x55]"
 *
 * @param {Buffer|Array<number>} bytes
 * @returns {string}
 */
function formatearTramaHex(bytes) {
    const arr = Array.from(bytes || []);
    return `[${arr.map((b) => `0x${(b & 0xff).toString(16).toUpperCase().padStart(2, '0')}`).join(', ')}]`;
}

module.exports = {
    CMD_HEADER,
    CMD_TIPO_LEDS,
    CMD_TAIL,
    LAB4_OUTPUT_MASK,
    normalizarEstadoDigital,
    construirMascaraSalidas,
    construirTramaControlSalidas,
    construirTramaMascaraLeds,
    formatearTramaHex
};