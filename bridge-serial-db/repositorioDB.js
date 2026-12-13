/**
 * Acceso a las tablas del esquema oficial database/lab4_virtual_db.sql (Tarea #2)
 * desde el Puente 1 (bridge-serial-db):
 *   - guardarTrama(): valida e inserta canales_analogicos (0-3) y canales_digitales (0-1)
 *                     en una sola transaccion con reintentos (Tareas #8 y #9).
 *   - leerEstadosSalidas(): consulta el estado actual de salidas_digitales (0-1) (Tarea #13).
 */

const {pool, transaccionConReintento, query} = require('../config/db');
const {
    LAB4_ANALOG_COUNT,
    LAB4_DIGITAL_COUNT,
    formatearTimestampMySQL
} = require('./frameParser');

const SQL_INSERT_ANALOGICOS =
        'INSERT INTO canales_analogicos (canal, valor, cuenta_adc, tiempo) VALUES ' +
        '(0, ?, ?, ?), (1, ?, ?, ?), (2, ?, ?, ?), (3, ?, ?, ?)';

const SQL_INSERT_DIGITALES =
        'INSERT INTO canales_digitales (canal, valor, tiempo) VALUES (0, ?, ?), (1, ?, ?)';

const SQL_SELECT_SALIDAS =
        'SELECT canal, estado FROM salidas_digitales WHERE canal IN (0, 1) ORDER BY canal';

/**
 * Valida estrictamente que la trama tenga 4 voltajes validos [0..5 V] y
 * 2 valores digitales en {0, 1} antes de tocar MySQL (Escenario 2 de HU-02).
 */
function esTramaValidaParaDB(trama) {
    if (!trama || typeof trama !== 'object') {
        return false;
    }
    if (
            !Array.isArray(trama.analogChannels) ||
            trama.analogChannels.length !== LAB4_ANALOG_COUNT
            ) {
        return false;
    }
    if (
            !Array.isArray(trama.digitalChannels) ||
            trama.digitalChannels.length !== LAB4_DIGITAL_COUNT
            ) {
        return false;
    }

    const analogOk = trama.analogChannels.every(
            (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 5
    );
    const digitalOk = trama.digitalChannels.every((d) => d === 0 || d === 1);

    return analogOk && digitalOk;
}

/**
 * Guarda una trama decodificada por FrameParser: 4 filas en canales_analogicos y
 * 2 filas en canales_digitales en una sola transaccion atomica.
 */
async function guardarTrama(trama) {
    if (!esTramaValidaParaDB(trama)) {
        throw new TypeError(
                'Trama invalida: se aborto la insercion para evitar nulos o valores fuera de rango en MySQL.'
                );
    }

    const t =
            typeof trama.timestamp === 'string' && trama.timestamp.length >= 19
            ? trama.timestamp
            : formatearTimestampMySQL(new Date());

    const analogicos = [];
    for (let canal = 0; canal < LAB4_ANALOG_COUNT; canal += 1) {
        const valor = Number(trama.analogChannels[canal].toFixed(3));
        const cuentaCruda =
                Array.isArray(trama.analogCounts) && Number.isInteger(trama.analogCounts[canal])
                ? trama.analogCounts[canal]
                : Math.round((valor / 5) * 255);
        analogicos.push(valor, cuentaCruda, t);
    }

    const digitales = [trama.digitalChannels[0], t, trama.digitalChannels[1], t];

    await transaccionConReintento(
            async (conexion) => {
        await conexion.execute(SQL_INSERT_ANALOGICOS, analogicos);
        await conexion.execute(SQL_INSERT_DIGITALES, digitales);
    },
            {
                intentos: 3,
                alReintentar: () => {
                } // ColaEscritura notifica una sola vez por caida
            }
    );
}

/**
 * Lee el estado actual de las salidas digitales 0 y 1 desde salidas_digitales.
 *
 * @returns {Promise<[0|1, 0|1]>}
 */
async function leerEstadosSalidas() {
    const filas = await query(SQL_SELECT_SALIDAS);
    const estados = [0, 0];
    for (const fila of filas) {
        const canal = Number(fila.canal);
        if (canal === 0 || canal === 1) {
            estados[canal] = fila.estado ? 1 : 0;
        }
    }
    return estados;
}

/**
 * Limpia las tablas de telemetria (util para ejecutar pruebas automatizadas limpias).
 */
async function limpiarLecturas() {
    await pool.query('TRUNCATE TABLE canales_analogicos');
    await pool.query('TRUNCATE TABLE canales_digitales');
}

module.exports = {
    esTramaValidaParaDB,
    guardarTrama,
    leerEstadosSalidas,
    limpiarLecturas
};