/**
 * Script de verificacion integral de la Tarea #20 (HU-04):
 *   1. Validacion defensiva de canales, estados y cursores invalidos.
 *   2. Lectura de series temporales Dato vs. Tiempo (ventana inicial + lectura incremental)
 *      para los 4 canales analogicos (0-3) y los 2 canales digitales (0-1).
 *   3. Conmutacion atomica (ToggleDigital0 y ToggleDigital1), actualizacion explicita,
 *      verificacion del trigger `trg_salidas_historial` y prueba de concurrencia.
 *   4. Limpieza selectiva de las filas de prueba (preserva datos previos de Proteus).
 */

const assert = require('assert');
const {query, probarConexion, cerrarPool} = require('../config/db');
const {guardarTrama} = require('../bridge-serial-db/repositorioDB');
const {formatearTimestampMySQL} = require('../bridge-serial-db/frameParser');
const {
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
} = require('../bridge-db-web/repositorioWebDB');

function esperar(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function obtenerMaxId(tabla) {
    const [fila] = await query(`SELECT COALESCE(MAX(id), 0) AS maxId FROM ${tabla}`);
    return Number(fila.maxId);
}

async function ejecutarPruebasValidacion() {
    console.log('[1/4] Probando validacion defensiva de parametros...');

    await assert.rejects(() => obtenerSerieAnalogica(-1), RangeError);
    await assert.rejects(() => obtenerSerieAnalogica(4), RangeError);
    await assert.rejects(() => obtenerSerieDigital(2), RangeError);
    await assert.rejects(() => conmutarSalidaDigital(2), RangeError);
    await assert.rejects(() => establecerEstadoSalida(0, 5), TypeError);
    await assert.rejects(() => obtenerSerieCanal('desconocido', 0), TypeError);
    await assert.rejects(() => obtenerMuestrasAnalogicasDesde(0, -10), RangeError);

    console.log('  [OK] 7 llamadas con parametros fuera de rango rechazadas correctamente.');
}

async function ejecutarPruebasSeriesDatoVsTiempo() {
    console.log('\n[2/4] Probando lectura de series (Dato vs. Tiempo) e incremental...');

    // Insertar 3 tramas iniciales espaciadas para validar orden cronologico
    const tramasIniciales = [
        {adc: [1.0, 2.0, 3.0, 4.0], counts: [51, 102, 153, 204], dig: [0, 1]},
        {adc: [1.5, 2.5, 3.5, 4.5], counts: [77, 128, 179, 230], dig: [1, 0]},
        {adc: [2.0, 3.0, 4.0, 5.0], counts: [102, 153, 204, 255], dig: [1, 1]}
    ];

    for (const t of tramasIniciales) {
        await guardarTrama({
            timestamp: formatearTimestampMySQL(new Date()),
            analogChannels: t.adc,
            analogCounts: t.counts,
            digitalChannels: t.dig
        });
        await esperar(25);
    }

    // Verificar ventana de las ultimas 3 muestras en los 4 canales analogicos (0..3)
    const cursoresAnalogicos = {};
    for (let ch = 0; ch < 4; ch += 1) {
        const serie = await obtenerSerieAnalogica(ch, 3);
        assert.strictEqual(serie.tipo, 'analogico');
        assert.strictEqual(serie.canal, ch);
        assert.strictEqual(serie.unidad, 'V');
        assert.strictEqual(serie.muestras.length, 3);
        assert.deepStrictEqual(
                serie.muestras.map((m) => m.dato),
                tramasIniciales.map((t) => t.adc[ch])
                );
        // Orden cronologico estricto (id creciente)
        assert.ok(serie.muestras[0].id < serie.muestras[1].id);
        assert.ok(serie.muestras[1].id < serie.muestras[2].id);
        cursoresAnalogicos[ch] = serie.ultimoId;
    }

    // Verificar ventana de las ultimas 3 muestras en los 2 canales digitales (0..1)
    const cursoresDigitales = {};
    for (let d = 0; d < 2; d += 1) {
        const serie = await obtenerSerieDigital(d, 3);
        assert.strictEqual(serie.tipo, 'digital');
        assert.strictEqual(serie.canal, d);
        assert.strictEqual(serie.muestras.length, 3);
        assert.deepStrictEqual(
                serie.muestras.map((m) => m.dato),
                tramasIniciales.map((t) => t.dig[d])
                );
        cursoresDigitales[d] = serie.ultimoId;
    }

    console.log(
            `  [OK] Ventana inicial Dato vs. Tiempo validada en CH0..CH3 y D0..D1 (ej. CH0 ultimo=${tramasIniciales[2].adc[0]}V).`
            );

    // Insertar 2 tramas adicionales y probar lectura incremental (id > ultimoId)
    const tramasNuevas = [
        {adc: [0.25, 0.5, 0.75, 1.0], counts: [13, 26, 38, 51], dig: [0, 0]},
        {adc: [4.75, 3.25, 2.25, 0.0], counts: [242, 166, 115, 0], dig: [1, 0]}
    ];

    for (const t of tramasNuevas) {
        await guardarTrama({
            timestamp: formatearTimestampMySQL(new Date()),
            analogChannels: t.adc,
            analogCounts: t.counts,
            digitalChannels: t.dig
        });
        await esperar(25);
    }

    const deltaCh2 = await obtenerMuestrasAnalogicasDesde(2, cursoresAnalogicos[2], 50);
    assert.strictEqual(deltaCh2.muestras.length, 2);
    assert.deepStrictEqual(
            deltaCh2.muestras.map((m) => m.dato),
            [0.75, 2.25]
            );

    // Si se vuelve a consultar con el nuevo cursor, no debe traer duplicados
    const deltaVacio = await obtenerSerieCanal('analogico', 2, {desdeId: deltaCh2.ultimoId});
    assert.strictEqual(deltaVacio.muestras.length, 0);

    const deltaDig0 = await obtenerMuestrasDigitalesDesde(0, cursoresDigitales[0], 50);
    assert.strictEqual(deltaDig0.muestras.length, 2);
    assert.deepStrictEqual(
            deltaDig0.muestras.map((m) => m.dato),
            [0, 1]
            );

    console.log(
            `  [OK] Lectura incremental (id > ultimoId) verificada: CH2 trajo ${deltaCh2.muestras.length} nuevas, ` +
            `D0 trajo ${deltaDig0.muestras.length} nuevas y re-consulta retorno 0 duplicados.`
            );
}

async function ejecutarPruebasToggleSalidas() {
    console.log('\n[3/4] Probando ToggleDigital0, ToggleDigital1, establecerEstado e historial...');

    // Fijar punto de partida conocido: Salida 0 = 0, Salida 1 = 0
    await establecerEstadoSalida(0, 0);
    await establecerEstadoSalida(1, 0);

    // Verificar estado inicial
    const inicio = await obtenerTodasLasSalidas();
    assert.strictEqual(inicio.length, 2);
    assert.strictEqual(inicio[0].estado, 0);
    assert.strictEqual(inicio[1].estado, 0);

    // ToggleDigital0: 0 -> 1 -> 0
    const t0a = await conmutarSalidaDigital(0);
    assert.strictEqual(t0a.estadoAnterior, 0);
    assert.strictEqual(t0a.estado, 1);
    assert.strictEqual((await obtenerEstadoSalida(0)).estado, 1);

    const t0b = await conmutarSalidaDigital(0);
    assert.strictEqual(t0b.estadoAnterior, 1);
    assert.strictEqual(t0b.estado, 0);

    // ToggleDigital1: 0 -> 1 -> 0
    const t1a = await conmutarSalidaDigital(1);
    assert.strictEqual(t1a.estadoAnterior, 0);
    assert.strictEqual(t1a.estado, 1);

    const t1b = await conmutarSalidaDigital(1);
    assert.strictEqual(t1b.estadoAnterior, 1);
    assert.strictEqual(t1b.estado, 0);

    // Establecer estado explicito + verificar idempotencia (cambio: false si no cambia)
    const setOn = await establecerEstadoSalida(1, true);
    assert.strictEqual(setOn.estado, 1);
    assert.strictEqual(setOn.cambio, true);

    const setRepetido = await establecerEstadoSalida(1, 1);
    assert.strictEqual(setRepetido.estado, 1);
    assert.strictEqual(setRepetido.cambio, false);

    await establecerEstadoSalida(1, 0);

    // Verificar historial generado por el trigger trg_salidas_historial
    const hist0 = await obtenerHistorialSalidas(0, 5);
    const hist1 = await obtenerHistorialSalidas(1, 5);
    assert.ok(hist0.length >= 2, 'Trigger debio registrar al menos 2 cambios en salida 0');
    assert.ok(hist1.length >= 4, 'Trigger debio registrar al menos 4 cambios en salida 1');

    console.log(
            `  [OK] ToggleDigital0 (0->1->0) y ToggleDigital1 (0->1->0) verificados en MySQL.`
            );
    console.log(
            `  [OK] Historial del trigger verificado: salida 0 (${hist0.length} eventos), salida 1 (${hist1.length} eventos).`
            );
}

async function ejecutarPruebaConcurrenciaToggle() {
    console.log('\n[4/4] Probando concurrencia (2 toggles simultaneos en ToggleDigital0)...');

    await establecerEstadoSalida(0, 0);
    const [res1, res2] = await Promise.all([
        conmutarSalidaDigital(0),
        conmutarSalidaDigital(0)
    ]);

    const final = await obtenerEstadoSalida(0);
    assert.strictEqual(
            final.estado,
            0,
            'Dos conmutaciones concurrentes desde 0 deben terminar exactamente en 0 (sin perder actualizaciones)'
            );
    assert.notStrictEqual(res1.estado, res2.estado);

    console.log(
            `  [OK] Concurrencia resuelta con FOR UPDATE: respuestas [${res1.estado}, ${res2.estado}] -> estado final=${final.estado}.`
            );
}

async function main() {
    console.log('===================================================================');
    console.log('  DIAGNOSTICO TAREA #20 (HU-04): CONSULTAS MYSQL PARA WEBSOCKETS   ');
    console.log('===================================================================\n');

    let maxIdAnalogPrevio = null;
    let maxIdDigitalPrevio = null;
    let maxIdHistPrevio = null;
    let estadosPrevios = null;

    try {
        const info = await probarConexion();
        console.log(`[DB] Conectado a ${info.database} (${info.version})\n`);

        // Guardar estado previo para no alterar datos reales de sesiones anteriores
        maxIdAnalogPrevio = await obtenerMaxId('canales_analogicos');
        maxIdDigitalPrevio = await obtenerMaxId('canales_digitales');
        maxIdHistPrevio = await obtenerMaxId('salidas_digitales_historial');
        estadosPrevios = await obtenerTodasLasSalidas();

        await ejecutarPruebasValidacion();
        await ejecutarPruebasSeriesDatoVsTiempo();
        await ejecutarPruebasToggleSalidas();
        await ejecutarPruebaConcurrenciaToggle();

        console.log('\n===================================================================');
        console.log('  RESULTADO: [OK] TAREA #20 VERIFICADA EXITOSAMENTE EN MYSQL');
        console.log('===================================================================');
    } catch (error) {
        console.error('\n[ERROR] Fallo en la verificacion de Tarea #20:', error.message);
        process.exitCode = 1;
    } finally {
        // Limpiar solo los registros creados por esta prueba y restaurar salidas_digitales
        try {
            if (maxIdAnalogPrevio !== null) {
                await query('DELETE FROM canales_analogicos WHERE id > ?', [maxIdAnalogPrevio]);
            }
            if (maxIdDigitalPrevio !== null) {
                await query('DELETE FROM canales_digitales WHERE id > ?', [maxIdDigitalPrevio]);
            }
            if (Array.isArray(estadosPrevios)) {
                for (const s of estadosPrevios) {
                    await query('UPDATE salidas_digitales SET estado = ? WHERE canal = ?', [
                        s.estado,
                        s.canal
                    ]);
                }
            }
            if (maxIdHistPrevio !== null) {
                await query('DELETE FROM salidas_digitales_historial WHERE id > ?', [maxIdHistPrevio]);
            }
        } catch (cleanupErr) {
            console.warn('[AVISO] No se pudo completar la limpieza posterior:', cleanupErr.message);
        }

        await cerrarPool();
    }
}

main();