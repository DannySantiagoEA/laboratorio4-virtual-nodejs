/**
 * Capa de acceso a datos MySQL para el Puente 2 (bridge-db-web: MySQL <-> WebSockets).
 * Tarea #20 (HU-04):
 *   - Lectura de series temporales (Dato vs. Tiempo) para:
 *       * Canales analogicos 0..3 -> tabla `canales_analogicos` (ViewChannel0..3.html)
 *       * Canales digitales  0..1 -> tabla `canales_digitales`  (ViewDigital0..1.html)
 *   - Lectura incremental por `id > ultimoId` para streaming WebSocket sin reenviar todo el historial.
 *   - Consulta, conmutacion atomica (toggle) y actualizacion explicita para:
 *       * Salidas digitales  0..1 -> tabla `salidas_digitales`  (ToggleDigital0..1.html)
 *       * Historial de cambios    -> tabla `salidas_digitales_historial`
 */

const {queryConReintento, transaccionConReintento} = require('../config/db');

const CANALES_ANALOGICOS_VALIDOS = new Set([0, 1, 2, 3]);
const CANALES_DIGITALES_VALIDOS = new Set([0, 1]);
const CANALES_SALIDA_VALIDOS = new Set([0, 1]);

const LIMITE_SERIE_DEFECTO = 50;
const LIMITE_INCREMENTAL_DEFECTO = 100;
const LIMITE_HISTORIAL_DEFECTO = 20;
const LIMITE_MAXIMO_CONSULTA = 500;

/**
 * Valida y convierte el numero de canal analogico al rango entero [0..3].
 *
 * @param {number|string} canal
 * @returns {number}
 */
function validarCanalAnalogico(canal) {
    const num = Number(canal);
    if (!Number.isInteger(num) || !CANALES_ANALOGICOS_VALIDOS.has(num)) {
        throw new RangeError(
                `Canal analogico invalido: "${String(canal)}". Valores permitidos: 0, 1, 2 o 3.`
                );
    }
    return num;
}

/**
 * Valida y convierte el numero de canal digital de entrada al rango entero [0..1].
 *
 * @param {number|string} canal
 * @returns {number}
 */
function validarCanalDigital(canal) {
    const num = Number(canal);
    if (!Number.isInteger(num) || !CANALES_DIGITALES_VALIDOS.has(num)) {
        throw new RangeError(
                `Canal digital de entrada invalido: "${String(canal)}". Valores permitidos: 0 o 1.`
                );
    }
    return num;
}

/**
 * Valida y convierte el numero de salida digital al rango entero [0..1].
 *
 * @param {number|string} canal
 * @returns {number}
 */
function validarCanalSalida(canal) {
    const num = Number(canal);
    if (!Number.isInteger(num) || !CANALES_SALIDA_VALIDOS.has(num)) {
        throw new RangeError(
                `Canal de salida digital invalido: "${String(canal)}". Valores permitidos: 0 o 1.`
                );
    }
    return num;
}

/**
 * Normaliza un estado digital recibido desde WebSockets a 0 o 1.
 *
 * @param {number|boolean|string} estado
 * @returns {0|1}
 */
function validarEstadoSalida(estado) {
    if (estado === 0 || estado === false || estado === '0') {
        return 0;
    }
    if (estado === 1 || estado === true || estado === '1') {
        return 1;
    }
    throw new TypeError(
            `Estado de salida invalido: "${String(estado)}". Se esperaba 0, 1 o booleano.`
            );
}

/**
 * Sanitiza un limite de filas a un entero estricto dentro de [1 .. maximo].
 * Evita tanto consultas masivas como problemas de MariaDB con `LIMIT ?` en prepared statements.
 *
 * @param {number|string|undefined} limite
 * @param {number} defecto
 * @param {number} [maximo=500]
 * @returns {number}
 */
function normalizarLimite(limite, defecto, maximo = LIMITE_MAXIMO_CONSULTA) {
    if (limite === undefined || limite === null || limite === '') {
        return defecto;
    }
    const n = Number(limite);
    if (!Number.isFinite(n) || n < 1) {
        return defecto;
    }
    return Math.min(maximo, Math.trunc(n));
}

/**
 * Normaliza un cursor de ID incremental (>= 0).
 *
 * @param {number|string|undefined} ultimoId
 * @returns {number}
 */
function normalizarUltimoId(ultimoId) {
    if (ultimoId === undefined || ultimoId === null || ultimoId === '') {
        return 0;
    }
    const n = Number(ultimoId);
    if (!Number.isInteger(n) || n < 0) {
        throw new RangeError(
                `Cursor ultimoId invalido: "${String(ultimoId)}". Debe ser un entero mayor o igual a 0.`
                );
    }
    return n;
}

function mapearFilaAnalogica(fila) {
    return {
        id: Number(fila.id),
        tiempo: String(fila.tiempo),
        dato: Number(fila.valor),
        cuentaAdc: Number(fila.cuenta_adc)
    };
}

function mapearFilaDigital(fila) {
    return {
        id: Number(fila.id),
        tiempo: String(fila.tiempo),
        dato: Number(fila.valor) ? 1 : 0
    };
}

function mapearFilaSalida(fila) {
    return {
        canal: Number(fila.canal),
        estado: Number(fila.estado) ? 1 : 0,
        actualizado: String(fila.actualizado)
    };
}

// =============================================================================
// 1. CONSULTAS DE LECTURA DE SERIES (DATO vs. TIEMPO) - CANALES ANALOGICOS 0..3
// =============================================================================

/**
 * Obtiene las ultimas `limite` muestras (Dato vs. Tiempo) de un canal analogico (0..3),
 * ordenadas cronologicamente de la mas antigua a la mas reciente para graficas y tablas.
 *
 * @param {number} canal Canal analogico (0, 1, 2 o 3).
 * @param {number} [limite=50] Cantidad maxima de puntos recientes.
 * @returns {Promise<Object>}
 */
async function obtenerSerieAnalogica(canal, limite = LIMITE_SERIE_DEFECTO) {
    const canalValido = validarCanalAnalogico(canal);
    const lim = normalizarLimite(limite, LIMITE_SERIE_DEFECTO);

    const sql =
            'SELECT id, valor, cuenta_adc, tiempo ' +
            'FROM canales_analogicos ' +
            'WHERE canal = ? ' +
            `ORDER BY id DESC LIMIT ${lim}`;

    const filas = await queryConReintento(sql, [canalValido], {
        etiqueta: `serie analogica CH${canalValido}`
    });

    // Invertir a orden cronologico ascendente (t_antiguo -> t_reciente)
    const muestras = filas.reverse().map(mapearFilaAnalogica);
    const ultimoId = muestras.length > 0 ? muestras[muestras.length - 1].id : 0;

    return {
        tipo: 'analogico',
        canal: canalValido,
        unidad: 'V',
        ultimoId,
        muestras
    };
}

/**
 * Obtiene unicamente las muestras nuevas de un canal analogico cuyo `id > ultimoId`,
 * en orden cronologico ascendente (streaming en tiempo real para WebSockets).
 *
 * @param {number} canal Canal analogico (0..3).
 * @param {number} [ultimoId=0] Ultimo ID ya entregado al cliente WebSocket.
 * @param {number} [limite=100] Maximo de filas por ciclo.
 * @returns {Promise<Object>}
 */
async function obtenerMuestrasAnalogicasDesde(
        canal,
        ultimoId = 0,
        limite = LIMITE_INCREMENTAL_DEFECTO
        ) {
    const canalValido = validarCanalAnalogico(canal);
    const cursor = normalizarUltimoId(ultimoId);
    const lim = normalizarLimite(limite, LIMITE_INCREMENTAL_DEFECTO);

    const sql =
            'SELECT id, valor, cuenta_adc, tiempo ' +
            'FROM canales_analogicos ' +
            'WHERE canal = ? AND id > ? ' +
            `ORDER BY id ASC LIMIT ${lim}`;

    const filas = await queryConReintento(sql, [canalValido, cursor], {
        etiqueta: `incremental analogico CH${canalValido}`
    });

    const muestras = filas.map(mapearFilaAnalogica);
    const nuevoUltimoId = muestras.length > 0 ? muestras[muestras.length - 1].id : cursor;

    return {
        tipo: 'analogico',
        canal: canalValido,
        unidad: 'V',
        ultimoId: nuevoUltimoId,
        muestras
    };
}

// =============================================================================
// 2. CONSULTAS DE LECTURA DE SERIES (DATO vs. TIEMPO) - CANALES DIGITALES 0..1
// =============================================================================

/**
 * Obtiene las ultimas `limite` muestras (Dato vs. Tiempo) de una entrada digital (0..1),
 * ordenadas cronologicamente de la mas antigua a la mas reciente.
 *
 * @param {number} canal Canal digital de entrada (0 o 1).
 * @param {number} [limite=50] Cantidad maxima de puntos recientes.
 * @returns {Promise<Object>}
 */
async function obtenerSerieDigital(canal, limite = LIMITE_SERIE_DEFECTO) {
    const canalValido = validarCanalDigital(canal);
    const lim = normalizarLimite(limite, LIMITE_SERIE_DEFECTO);

    const sql =
            'SELECT id, valor, tiempo ' +
            'FROM canales_digitales ' +
            'WHERE canal = ? ' +
            `ORDER BY id DESC LIMIT ${lim}`;

    const filas = await queryConReintento(sql, [canalValido], {
        etiqueta: `serie digital D${canalValido}`
    });

    const muestras = filas.reverse().map(mapearFilaDigital);
    const ultimoId = muestras.length > 0 ? muestras[muestras.length - 1].id : 0;

    return {
        tipo: 'digital',
        canal: canalValido,
        unidad: 'estado',
        ultimoId,
        muestras
    };
}

/**
 * Obtiene unicamente las muestras nuevas de una entrada digital cuyo `id > ultimoId`,
 * en orden cronologico ascendente (streaming en tiempo real para WebSockets).
 *
 * @param {number} canal Canal digital de entrada (0 o 1).
 * @param {number} [ultimoId=0] Ultimo ID ya entregado al cliente WebSocket.
 * @param {number} [limite=100] Maximo de filas por ciclo.
 * @returns {Promise<Object>}
 */
async function obtenerMuestrasDigitalesDesde(
        canal,
        ultimoId = 0,
        limite = LIMITE_INCREMENTAL_DEFECTO
        ) {
    const canalValido = validarCanalDigital(canal);
    const cursor = normalizarUltimoId(ultimoId);
    const lim = normalizarLimite(limite, LIMITE_INCREMENTAL_DEFECTO);

    const sql =
            'SELECT id, valor, tiempo ' +
            'FROM canales_digitales ' +
            'WHERE canal = ? AND id > ? ' +
            `ORDER BY id ASC LIMIT ${lim}`;

    const filas = await queryConReintento(sql, [canalValido, cursor], {
        etiqueta: `incremental digital D${canalValido}`
    });

    const muestras = filas.map(mapearFilaDigital);
    const nuevoUltimoId = muestras.length > 0 ? muestras[muestras.length - 1].id : cursor;

    return {
        tipo: 'digital',
        canal: canalValido,
        unidad: 'estado',
        ultimoId: nuevoUltimoId,
        muestras
    };
}

/**
 * Despachador generico para el servidor WebSockets: obtiene serie inicial o
 * delta incremental segun `tipo` ('analogico' | 'digital'), `canal` y `desdeId`.
 *
 * @param {'analogico'|'digital'} tipo
 * @param {number} canal
 * @param {Object} [opciones]
 * @param {number} [opciones.desdeId] Si se especifica (> 0), consulta solo muestras nuevas.
 * @param {number} [opciones.limite] Limite de muestras a retornar.
 * @returns {Promise<Object>}
 */
async function obtenerSerieCanal(tipo, canal, opciones = {}) {
    const tipoNorm = String(tipo || '').trim().toLowerCase();
    const usarIncremental =
            opciones.desdeId !== undefined && opciones.desdeId !== null && Number(opciones.desdeId) > 0;

    if (tipoNorm === 'analogico') {
        return usarIncremental
                ? obtenerMuestrasAnalogicasDesde(canal, opciones.desdeId, opciones.limite)
                : obtenerSerieAnalogica(canal, opciones.limite);
    }

    if (tipoNorm === 'digital') {
        return usarIncremental
                ? obtenerMuestrasDigitalesDesde(canal, opciones.desdeId, opciones.limite)
                : obtenerSerieDigital(canal, opciones.limite);
    }

    throw new TypeError(
            `Tipo de canal invalido: "${String(tipo)}". Valores permitidos: "analogico" o "digital".`
            );
}

// =============================================================================
// 3. CONSULTA Y ACTUALIZACION DE ESTADO PARA ToggleDigital0 Y ToggleDigital1
// =============================================================================

/**
 * Consulta el estado actual de una salida digital (0 o 1) en `salidas_digitales`.
 *
 * @param {number} canal Salida digital (0 o 1).
 * @returns {Promise<{canal: number, estado: 0|1, actualizado: string}>}
 */
async function obtenerEstadoSalida(canal) {
    const canalValido = validarCanalSalida(canal);
    const sql = 'SELECT canal, estado, actualizado FROM salidas_digitales WHERE canal = ?';

    const filas = await queryConReintento(sql, [canalValido], {
        etiqueta: `consultar salida ${canalValido}`
    });

    if (filas.length === 0) {
        // Si la fila fue borrada manualmente, restaurarla en estado apagado (0)
        await queryConReintento(
                'INSERT IGNORE INTO salidas_digitales (canal, estado) VALUES (?, 0)',
                [canalValido],
                {etiqueta: `inicializar salida ${canalValido}`}
        );
        const reintento = await queryConReintento(sql, [canalValido], {
            etiqueta: `reconsultar salida ${canalValido}`
        });
        return mapearFilaSalida(reintento[0]);
    }

    return mapearFilaSalida(filas[0]);
}

/**
 * Consulta el estado actual de ambas salidas digitales (0 y 1).
 *
 * @returns {Promise<Array<{canal: number, estado: 0|1, actualizado: string}>>}
 */
async function obtenerTodasLasSalidas() {
    const sql =
            'SELECT canal, estado, actualizado FROM salidas_digitales WHERE canal IN (0, 1) ORDER BY canal ASC';
    const filas = await queryConReintento(sql, [], {
        etiqueta: 'consultar todas las salidas'
    });
    return filas.map(mapearFilaSalida);
}

/**
 * Conmuta (invierte 0 <-> 1) de forma atomica el estado de `ToggleDigital0` (canal 0)
 * o `ToggleDigital1` (canal 1) dentro de una transaccion con bloqueo de fila (`FOR UPDATE`).
 * Al cambiar `estado`, el trigger `trg_salidas_historial` registra automaticamente el evento
 * y el Puente 1 (`bridge-serial-db`) transmite el nuevo estado al microcontrolador.
 *
 * @param {number} canal Salida digital a conmutar (0 o 1).
 * @returns {Promise<{canal: number, estadoAnterior: 0|1, estado: 0|1, cambio: boolean, actualizado: string}>}
 */
async function conmutarSalidaDigital(canal) {
    const canalValido = validarCanalSalida(canal);

    return transaccionConReintento(
            async (conexion) => {
        let [filas] = await conexion.execute(
                'SELECT canal, estado, actualizado FROM salidas_digitales WHERE canal = ? FOR UPDATE',
                [canalValido]
                );

        if (filas.length === 0) {
            await conexion.execute(
                    'INSERT IGNORE INTO salidas_digitales (canal, estado) VALUES (?, 0)',
                    [canalValido]
                    );
            [filas] = await conexion.execute(
                    'SELECT canal, estado, actualizado FROM salidas_digitales WHERE canal = ? FOR UPDATE',
                    [canalValido]
                    );
        }

        const estadoAnterior = Number(filas[0].estado) ? 1 : 0;
        const estadoNuevo = estadoAnterior === 1 ? 0 : 1;

        await conexion.execute('UPDATE salidas_digitales SET estado = ? WHERE canal = ?', [
            estadoNuevo,
            canalValido
        ]);

        const [actualizadas] = await conexion.execute(
                'SELECT canal, estado, actualizado FROM salidas_digitales WHERE canal = ?',
                [canalValido]
                );

        return {
            canal: canalValido,
            estadoAnterior,
            estado: Number(actualizadas[0].estado) ? 1 : 0,
            cambio: true,
            actualizado: String(actualizadas[0].actualizado)
        };
    },
            {etiqueta: `conmutar salida digital ${canalValido}`}
    );
}

/**
 * Establece explicitamente el estado (0 o 1) de la salida digital 0 o 1 en una transaccion.
 * Si el estado ya coincide con el actual, evita escrituras innecesarias (`cambio: false`).
 *
 * @param {number} canal Salida digital (0 o 1).
 * @param {number|boolean|string} nuevoEstado Estado deseado (0/1 o booleano).
 * @returns {Promise<{canal: number, estadoAnterior: 0|1, estado: 0|1, cambio: boolean, actualizado: string}>}
 */
async function establecerEstadoSalida(canal, nuevoEstado) {
    const canalValido = validarCanalSalida(canal);
    const estadoDeseado = validarEstadoSalida(nuevoEstado);

    return transaccionConReintento(
            async (conexion) => {
        let [filas] = await conexion.execute(
                'SELECT canal, estado, actualizado FROM salidas_digitales WHERE canal = ? FOR UPDATE',
                [canalValido]
                );

        if (filas.length === 0) {
            await conexion.execute(
                    'INSERT IGNORE INTO salidas_digitales (canal, estado) VALUES (?, 0)',
                    [canalValido]
                    );
            [filas] = await conexion.execute(
                    'SELECT canal, estado, actualizado FROM salidas_digitales WHERE canal = ? FOR UPDATE',
                    [canalValido]
                    );
        }

        const estadoAnterior = Number(filas[0].estado) ? 1 : 0;

        if (estadoAnterior === estadoDeseado) {
            return {
                canal: canalValido,
                estadoAnterior,
                estado: estadoAnterior,
                cambio: false,
                actualizado: String(filas[0].actualizado)
            };
        }

        await conexion.execute('UPDATE salidas_digitales SET estado = ? WHERE canal = ?', [
            estadoDeseado,
            canalValido
        ]);

        const [actualizadas] = await conexion.execute(
                'SELECT canal, estado, actualizado FROM salidas_digitales WHERE canal = ?',
                [canalValido]
                );

        return {
            canal: canalValido,
            estadoAnterior,
            estado: Number(actualizadas[0].estado) ? 1 : 0,
            cambio: true,
            actualizado: String(actualizadas[0].actualizado)
        };
    },
            {etiqueta: `establecer salida digital ${canalValido}`}
    );
}

/**
 * Consulta los ultimos cambios registrados por el trigger `trg_salidas_historial`
 * para una salida digital (0 o 1), ordenados del mas reciente al mas antiguo.
 *
 * @param {number} canal Salida digital (0 o 1).
 * @param {number} [limite=20] Cantidad maxima de registros de historial.
 * @returns {Promise<Array<{id: number, canal: number, estado: 0|1, tiempo: string}>>}
 */
async function obtenerHistorialSalidas(canal, limite = LIMITE_HISTORIAL_DEFECTO) {
    const canalValido = validarCanalSalida(canal);
    const lim = normalizarLimite(limite, LIMITE_HISTORIAL_DEFECTO);

    const sql =
            'SELECT id, canal, estado, tiempo ' +
            'FROM salidas_digitales_historial ' +
            'WHERE canal = ? ' +
            `ORDER BY id DESC LIMIT ${lim}`;

    const filas = await queryConReintento(sql, [canalValido], {
        etiqueta: `historial salida ${canalValido}`
    });

    return filas.map((fila) => ({
            id: Number(fila.id),
            canal: Number(fila.canal),
            estado: Number(fila.estado) ? 1 : 0,
            tiempo: String(fila.tiempo)
        }));
}

module.exports = {
    validarCanalAnalogico,
    validarCanalDigital,
    validarCanalSalida,
    validarEstadoSalida,
    obtenerSerieAnalogica,
    obtenerMuestrasAnalogicasDesde,
    obtenerSerieDigital,
    obtenerMuestrasDigitalesDesde,
    obtenerSerieCanal,
    obtenerEstadoSalida,
    obtenerTodasLasSalidas,
    conmutarSalidaDigital,
    establecerEstadoSalida,
    obtenerHistorialSalidas
};