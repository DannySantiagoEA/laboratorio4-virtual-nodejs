/**
 * Script de verificacion integral de la Tarea #8 (HU-02):
 *   1. Inicializa esquema y valida rechazo de tramas nulas/corruptas (sin insertar nulos).
 *   2. Verifica insercion periodica de 4 canales analogicos (0-3) y 2 digitales (0-1) en MySQL.
 *   3. Ejecuta prueba extremo a extremo COM1 -> COM2 -> FrameParser -> DbWriter -> MySQL
 *      (cuando el puente virtual HHD esta activo).
 */

const assert = require('assert');
const {SerialPort} = require('serialport');
const {query, cerrarPool, probarConexion} = require('../config/db');
const {DbWriter} = require('../bridge-serial-db/dbWriter');
const {SerialManager} = require('../bridge-serial-db/serialManager');
const {formatearTimestampMySQL} = require('../bridge-serial-db/frameParser');

function construirTrama8Bits(byteDigital, canales8) {
    return Buffer.from([
        0x7a,
        0x7b,
        byteDigital & 0xff,
        ...canales8.map((v) => v & 0xff),
        0x7c
    ]);
}

function esperar(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ejecutarPruebaValidacionYPeriodica() {
    console.log('[1/3] Preparando esquema en MySQL y validando proteccion contra nulos...');

    const writer = new DbWriter({intervalMs: 150, autoInitSchema: true});
    await writer.asegurarEsquema();
    await writer.limpiarLecturas();

    // Escenario 2: tramas invalidas deben ser rechazadas antes de llegar a MySQL
    assert.strictEqual(writer.registrarTrama(null), false);
    assert.strictEqual(
            writer.registrarTrama({analogChannels: [1, NaN, 2, 3], digitalChannels: [0, 1]}),
            false
            );
    assert.strictEqual(
            writer.registrarTrama({analogChannels: [1, 2, 3], digitalChannels: [0, 1]}),
            false
            );
    assert.strictEqual(
            writer.registrarTrama({analogChannels: [1, 2, 3, 4], digitalChannels: [0, 2]}),
            false
            );
    assert.strictEqual(writer.getEstadisticas().tramasRechazadas, 4);
    console.log('  [OK] 4 tramas invalidas/nulas rechazadas antes de tocar MySQL.');

    console.log('\n[2/3] Probando insercion periodica (intervalo = 150 ms) en MySQL...');
    await writer.iniciar();

    // Simular llegada continua de 6 tramas (cada 90 ms) durante ~540 ms
    const muestrasPrueba = [
        {adc: [0.5, 1.0, 1.5, 2.0], dig: [1, 0]},
        {adc: [1.0, 1.5, 2.0, 2.5], dig: [1, 0]},
        {adc: [2.0, 2.5, 3.0, 3.5], dig: [0, 1]},
        {adc: [3.0, 3.5, 4.0, 4.5], dig: [0, 1]},
        {adc: [4.0, 4.2, 4.5, 4.8], dig: [1, 1]},
        {adc: [4.5, 3.0, 2.0, 1.0], dig: [0, 0]}
    ];

    for (let i = 0; i < muestrasPrueba.length; i += 1) {
        const ahora = new Date();
        writer.registrarTrama({
            sequence: i + 1,
            timestamp: formatearTimestampMySQL(ahora),
            epochMs: ahora.getTime(),
            analogChannels: muestrasPrueba[i].adc,
            digitalChannels: muestrasPrueba[i].dig
        });
        await esperar(90);
    }

    await esperar(220);
    await writer.detener(true);

    const stats = writer.getEstadisticas();
    const [conteoAnalog] = await query('SELECT COUNT(*) AS total FROM lecturas_analogicas');
    const [conteoDigital] = await query('SELECT COUNT(*) AS total FROM lecturas_digitales');

    assert.ok(stats.ciclosInsertados >= 3, 'Debieron insertarse al menos 3 ciclos periodicos');
    assert.strictEqual(conteoAnalog.total, stats.ciclosInsertados * 4);
    assert.strictEqual(conteoDigital.total, stats.ciclosInsertados * 2);

    // Verificar que los 4 canales analogicos (0..3) y 2 digitales (0..1) tienen registros y timestamps
    const resumenAnalog = await query(
            'SELECT canal, COUNT(*) AS n, MAX(fecha_hora) AS ultimo_ts FROM lecturas_analogicas GROUP BY canal ORDER BY canal'
            );
    const resumenDigital = await query(
            'SELECT canal, COUNT(*) AS n, MAX(fecha_hora) AS ultimo_ts FROM lecturas_digitales GROUP BY canal ORDER BY canal'
            );

    assert.strictEqual(resumenAnalog.length, 4, 'Deben existir los 4 canales analogicos (0-3)');
    assert.strictEqual(resumenDigital.length, 2, 'Deben existir los 2 canales digitales (0-1)');

    console.log(
            `  [OK] Ciclos guardados: ${stats.ciclosInsertados} | ` +
            `Analogicas: ${conteoAnalog.total} filas (CH0..CH3) | ` +
            `Digitales: ${conteoDigital.total} filas (D0..D1) | ` +
            `Omitidas por periodo: ${stats.tramasOmitidasPorPeriodo}`
            );
    resumenAnalog.forEach((r) => {
        console.log(`       - Analogico CH${r.canal}: ${r.n} filas | Ultimo timestamp: ${r.ultimo_ts}`);
    });
    resumenDigital.forEach((r) => {
        console.log(`       - Digital   D${r.canal} : ${r.n} filas | Ultimo timestamp: ${r.ultimo_ts}`);
    });
}

async function ejecutarPruebaCom1Com2AMysql() {
    console.log('\n[3/3] Verificando flujo real COM1 -> COM2 -> FrameParser -> MySQL...');

    const puertos = await SerialPort.list();
    const nombres = puertos.map((p) => p.path.toUpperCase());

    if (!nombres.includes('COM1') || !nombres.includes('COM2')) {
        console.log('  [AVISO] Puertos COM1/COM2 no detectados. Enciende HHD Virtual Serial para esta prueba.');
        return;
    }

    const serialCom2 = new SerialManager({
        path: 'COM2',
        baudRate: 9600,
        adcBits: 8,
        frameAnalogChannels: 8,
        vRef: 5.0
    });
    const writer = new DbWriter({intervalMs: 120, autoInitSchema: true});
    let emisorCom1 = null;

    try {
        await writer.limpiarLecturas();
        await writer.iniciar();

        serialCom2.on('frame', (trama) => writer.registrarTrama(trama));
        await serialCom2.conectar();

        emisorCom1 = new SerialPort({
            path: 'COM1',
            baudRate: 9600,
            dataBits: 8,
            stopBits: 1,
            parity: 'none',
            autoOpen: false
        });

        await new Promise((resolve, reject) => {
            emisorCom1.open((err) => (err ? reject(err) : resolve()));
        });

        // Enviar 3 tramas espaciadas 180 ms (ruido inicial + valores distintos)
        const rafagas = [
            Buffer.concat([
                Buffer.from([0xee, 0x00]),
                construirTrama8Bits(0x01, [51, 102, 153, 204, 0, 0, 0, 0]) // [1V, 2V, 3V, 4V], D0=1 D1=0
            ]),
            construirTrama8Bits(0x02, [102, 153, 204, 255, 0, 0, 0, 0]), // [2V, 3V, 4V, 5V], D0=0 D1=1
            construirTrama8Bits(0x03, [255, 0, 128, 51, 0, 0, 0, 0])     // [5V, 0V, 2.51V, 1V], D0=1 D1=1
        ];

        for (const rafaga of rafagas) {
            emisorCom1.write(rafaga);
            await esperar(220);
        }

        await esperar(250);
        await writer.detener(true);

        const [totA] = await query('SELECT COUNT(*) AS total FROM lecturas_analogicas');
        const [totD] = await query('SELECT COUNT(*) AS total FROM lecturas_digitales');
        const ultimosA = await query(
                'SELECT canal, valor, tiempo_seg, fecha_hora FROM lecturas_analogicas ORDER BY id DESC LIMIT 4'
                );
        const ultimosD = await query(
                'SELECT canal, valor, tiempo_seg, fecha_hora FROM lecturas_digitales ORDER BY id DESC LIMIT 2'
                );

        assert.ok(totA.total >= 12, `Se esperaban >= 12 filas analogicas, encontradas: ${totA.total}`);
        assert.ok(totD.total >= 6, `Se esperaban >= 6 filas digitales, encontradas: ${totD.total}`);

        console.log(
                `  [OK] Flujo RS232 -> MySQL verificado | Filas guardadas: ${totA.total} analogicas + ${totD.total} digitales`
                );
        console.log('  [OK] Ultima muestra en MySQL (Dato Vs. Tiempo):');
        ultimosA.reverse().forEach((r) => {
            console.log(`       CH${r.canal} = ${r.valor} V  @ t=${r.tiempo_seg}s (${r.fecha_hora})`);
        });
        ultimosD.reverse().forEach((r) => {
            console.log(`       D${r.canal}  = ${r.valor}      @ t=${r.tiempo_seg}s (${r.fecha_hora})`);
        });
    } catch (error) {
        const esErrorCom1 =
                error.code !== 'ERR_ASSERTION' &&
                typeof error.message === 'string' &&
                error.message.toUpperCase().includes('COM1');

        if (esErrorCom1) {
            console.log(
                    `  [AVISO] No se pudo abrir COM1 (${error.message}). Cierra Proteus si deseas correr este bloque.`
                    );
        } else {
            throw error;
        }
    } finally {
        if (emisorCom1 && emisorCom1.isOpen) {
            await new Promise((resolve) => emisorCom1.close(() => resolve()));
        }
        await serialCom2.desconectar();
        await writer.detener(false);
    }
}

async function main() {
    console.log('===================================================================');
    console.log('  DIAGNOSTICO TAREA #8 (HU-02): INSERCION PERIODICA EN MYSQL       ');
    console.log('===================================================================\n');

    try {
        const info = await probarConexion();
        console.log(`[DB] Conectado a ${info.database} (${info.version})\n`);

        await ejecutarPruebaValidacionYPeriodica();
        await ejecutarPruebaCom1Com2AMysql();

        console.log('\n===================================================================');
        console.log('  RESULTADO: [OK] TAREA #8 VERIFICADA EXITOSAMENTE EN MYSQL');
        console.log('===================================================================');
        await cerrarPool();
        process.exit(0);
    } catch (error) {
        console.error('\n[ERROR] Fallo en la verificacion de Tarea #8:', error.message);
        await cerrarPool();
        process.exit(1);
    }
}

main();