/**
 * Reintentos con espera exponencial para operaciones que pueden fallar por
 * causas pasajeras (MySQL reiniciando, XAMPP apagado unos segundos, conexion
 * cortada, bloqueo entre transacciones).
 *
 * Tarea #9 (HU-02)
 */

const ERRORES_TRANSITORIOS = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EPIPE',
    'EHOSTUNREACH',
    'PROTOCOL_CONNECTION_LOST',
    'PROTOCOL_SEQUENCE_TIMEOUT',
    'ER_CON_COUNT_ERROR',
    'ER_SERVER_SHUTDOWN',
    'ER_LOCK_DEADLOCK',
    'ER_LOCK_WAIT_TIMEOUT',
    'ER_CLIENT_INTERACTION_TIMEOUT'
]);

function esErrorTransitorio(error) {
    return Boolean(error) && (ERRORES_TRANSITORIOS.has(error.code) || error.fatal === true);
}

function esperar(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function conReintentos(operacion, opciones = {}) {
    const {
        intentos = 5,
        esperaInicialMs = 200,
        esperaMaximaMs = 5000,
        etiqueta = 'operacion',
        alReintentar = (error, intento, esperaMs) =>
            console.warn(
                    `[REINTENTO] ${etiqueta}: ${error.code || error.message} ` +
                    `(intento ${intento}). Nuevo intento en ${esperaMs} ms...`
                    )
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
