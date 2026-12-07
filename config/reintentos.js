/**
 * Reintentos con espera exponencial para operaciones que pueden fallar por
 * causas pasajeras (MySQL reiniciando, XAMPP apagado unos segundos, conexion
 * cortada, bloqueo entre transacciones).
 *
 * Tarea #9 (HU-02)
 *
 * Solo se reintentan los errores transitorios. Un error de SQL (tabla que no
 * existe, sintaxis, restriccion CHECK) se lanza de inmediato porque repetirlo
 * daria el mismo resultado.
 */

/**
 * Codigos de error de red y de MySQL que suelen resolverse solos.
 */
const ERRORES_TRANSITORIOS = new Set([
    'ECONNREFUSED', // MySQL apagado o reiniciando
    'ECONNRESET', // conexion cortada por el servidor
    'ETIMEDOUT', // el servidor no responde a tiempo
    'EPIPE', // se escribio en una conexion ya cerrada
    'EHOSTUNREACH',
    'PROTOCOL_CONNECTION_LOST', // MySQL cerro la conexion (reinicio, wait_timeout)
    'PROTOCOL_SEQUENCE_TIMEOUT',
    'ER_CON_COUNT_ERROR', // demasiadas conexiones abiertas
    'ER_SERVER_SHUTDOWN', // MySQL se esta apagando
    'ER_LOCK_DEADLOCK', // interbloqueo entre transacciones: se puede repetir
    'ER_LOCK_WAIT_TIMEOUT',
    'ER_CLIENT_INTERACTION_TIMEOUT'
]);

/**
 * Indica si vale la pena repetir la operacion que lanzo este error.
 *
 * @param {Error} error
 * @returns {boolean}
 */
function esErrorTransitorio(error) {
    return Boolean(error) && (ERRORES_TRANSITORIOS.has(error.code) || error.fatal === true);
}

/**
 * Promesa que se resuelve despues de ms milisegundos.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
function esperar(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Ejecuta una operacion asincrona y la repite si falla con un error
 * transitorio. La espera entre intentos se duplica: 200, 400, 800... ms,
 * hasta esperaMaximaMs.
 *
 * @template T
 * @param {() => Promise<T>} operacion Funcion que hace el trabajo.
 * @param {Object} [opciones]
 * @param {number} [opciones.intentos=5] Intentos totales (Infinity = sin limite).
 * @param {number} [opciones.esperaInicialMs=200] Espera antes del segundo intento.
 * @param {number} [opciones.esperaMaximaMs=5000] Tope de la espera entre intentos.
 * @param {string} [opciones.etiqueta='operacion'] Nombre para los mensajes de consola.
 * @param {(error: Error, intento: number, esperaMs: number) => void} [opciones.alReintentar]
 *        Se llama antes de cada espera (por defecto imprime un aviso).
 * @returns {Promise<T>} El resultado de la operacion.
 * @throws El ultimo error si no es transitorio o si se agotan los intentos.
 */
async function conReintentos(operacion, opciones = {}) {
    const {
        intentos = 5,
        esperaInicialMs = 200,
        esperaMaximaMs = 5000,
        etiqueta = 'operacion',
        alReintentar = (error, intento, esperaMs) =>
            console.warn(`[REINTENTO] ${etiqueta}: ${error.code || error.message} ` +
                    `(intento ${intento}). Nuevo intento en ${esperaMs} ms...`)
    } = opciones;

    for (let intento = 1; ; intento += 1) {
        try {
            return await operacion();
        } catch (error) {
            if (!esErrorTransitorio(error) || intento >= intentos) {
                throw error;
            }
            const esperaMs = Math.min(esperaMaximaMs, esperaInicialMs * 2 ** (intento - 1));
            alReintentar(error, intento, esperaMs);
            await esperar(esperaMs);
        }
    }
}

module.exports = {
    ERRORES_TRANSITORIOS,
    esErrorTransitorio,
    esperar,
    conReintentos
};