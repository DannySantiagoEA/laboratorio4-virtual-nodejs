/**
 * Acceso a las tablas del script database/lab4_virtual_db.sql (Tarea #2)
 * desde el puente serial.
 *
 *  - guardarTrama(): canales_analogicos (0-3) y canales_digitales (0-1).
 *  - leerEstadosSalidas(): estado actual de salidas_digitales (0-1).
 *
 */

const {transaccionConReintento, query} = require('../config/db');

const SQL_INSERT_ANALOGICOS =
        'INSERT INTO canales_analogicos (canal, valor, cuenta_adc, tiempo) VALUES ' +
        '(0, ?, ?, ?), (1, ?, ?, ?), (2, ?, ?, ?), (3, ?, ?, ?)';

const SQL_INSERT_DIGITALES =
        'INSERT INTO canales_digitales (canal, valor, tiempo) VALUES (0, ?, ?), (1, ?, ?)';

const SQL_SELECT_SALIDAS =
        'SELECT canal, estado FROM salidas_digitales WHERE canal IN (0, 1) ORDER BY canal';

/**
 * Guarda una trama decodificada por FrameParser: 4 filas analogicas y 2
 * digitales en una sola transaccion, con reintento si MySQL esta caido.
 *
 * @param {Object} trama Objeto emitido por FrameParser ('frame').
 * @returns {Promise<void>}
 */
async function guardarTrama(trama) {
    const t = trama.timestamp; // 'YYYY-MM-DD HH:MM:SS.mmm' -> DATETIME(3)
    const analogicos = [];
    for (let canal = 0; canal < 4; canal += 1) {
        analogicos.push(trama.analogChannels[canal], trama.analogCounts[canal], t);
    }
    const digitales = [trama.digitalChannels[0], t, trama.digitalChannels[1], t];

    await transaccionConReintento(async (conexion) => {
        await conexion.execute(SQL_INSERT_ANALOGICOS, analogicos);
        await conexion.execute(SQL_INSERT_DIGITALES, digitales);
    }, {
        intentos: 3,
        alReintentar: () => {} // los avisos de caida los da ColaEscritura, uno por caida
    });
}

/**
 * Lee el estado actual de las salidas digitales 0 y 1.
 *
 * @returns {Promise<number[]>} [estadoSalida0, estadoSalida1], cada uno 0 o 1.
 */
async function leerEstadosSalidas() {
    const filas = await query(SQL_SELECT_SALIDAS);
    const estados = [0, 0];
    for (const fila of filas) {
        estados[fila.canal] = fila.estado ? 1 : 0;
    }
    return estados;
}

module.exports = {
    guardarTrama,
    leerEstadosSalidas
};