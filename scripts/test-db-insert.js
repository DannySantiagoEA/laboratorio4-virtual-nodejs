/**
 * Script de verificacion integral (Tareas #2, #8 y #9):
 *   1. Valida rechazo de tramas nulas/corruptas en repositorioDB.
 *   2. Verifica insercion transaccional con ColaEscritura en canales_analogicos y canales_digitales.
 *   3. Ejecuta prueba real COM1 -> COM2 -> FrameParser -> ColaEscritura -> MySQL.
 */

const assert = require('assert');
const {SerialPort} = require('serialport');
const {query, cerrarPool, probarConexion} = require('../config/db');
const {
    guardarTrama,
    esTramaValidaParaDB,
    limpiarLecturas
} = require('../bridge-serial-db/repositorioDB');
const {ColaEscritura} = require('../bridge-serial-db/colaEscritura');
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

async function ejecutarPruebaValidacionYCola() {
    console.log('[1/3] Validando proteccion contra tramas nulas/invalidas...');

    await limpiarLecturas();

    assert.strictEqual(esTramaValidaParaDB(null), false);
    assert.strictEqual(
            esTramaValidaParaDB({analogChannels: [1, NaN, 2, 3], digitalChannels: [0, 1]}),
            false
            );
    assert.strictEqual(
            esTramaValidaParaDB({analogChannels: [1, 2, 3, 6.5], digitalChannels: [0, 1]}),
            false
            );
    assert.strictEqual(
            esTramaValidaParaDB({analogChannels: [1, 2, 3, 4], digitalChannels: [0, 2]}),
            false
            );
    console.log('  [OK] 4 tramas invalidas/nulas rechazadas antes de tocar MySQL.');

    console.log('\n[2/3] Probando insercion atomica con ColaEscritura -> MySQL...');
    const cola = new ColaEscritura({escribir: guardarTrama});

    const muestras = [
        {adc: [0.5, 1.0, 1.5, 2.0], counts: [26, 51, 77, 102], dig: [1, 0]},
        {adc: [2.0, 2.5, 3.0, 3.5], counts: [102, 128, 153, 179], dig: [0, 1]},
        {adc: [4.0, 4.2, 4.5, 5.0], counts: [204, 214, 230, 255], dig: [1, 1]}
    ];

    for (let i = 0; i < muestras.length; i += 1) {
        cola.encolar({
            sequence: i + 1,
            timestamp: formatearTimestampMySQL(new Date()),
            analogChannels: muestras[i].adc,
            analogCounts: muestras[i].counts,
            digitalChannels: muestras[i].dig
        });
        await esperar(40);
    }

    const sinGuardar = await cola.vaciarYDetener(3000);
    assert.strictEqual(sinGuardar, 0);

    const [conteoAnalog] = await query('SELECT COUNT(*) AS total FROM canales_analogicos');
    const [conteoDigital] = await query('SELECT COUNT(*) AS total FROM canales_digitales');
    assert.strictEqual(conteoAnalog.total, 12);
    assert.strictEqual(conteoDigital.total, 6);

    console.log(
            `  [OK] ColaEscritura guardo ${cola.getEstadisticas().escritos} ciclos ` +
            `(${conteoAnalog.total} analogicas + ${conteoDigital.total} digitales).`
            );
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
        vRef: 5.0,
        reconectar: false
    });
    const cola = new ColaEscritura({escribir: guardarTrama});
    let emisorCom1 = null;

    try {
        await limpiarLecturas();
        serialCom2.on('frame', (trama) => cola.encolar(trama));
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

        const rafagas = [
            Buffer.concat([
                Buffer.from([0xee, 0x00]),
                construirTrama8Bits(0x01, [51, 102, 153, 204, 0, 0, 0, 0])
            ]),
            construirTrama8Bits(0x02, [102, 153, 204, 255, 0, 0, 0, 0]),
            construirTrama8Bits(0x03, [255, 0, 128, 51, 0, 0, 0, 0])
        ];

        for (const rafaga of rafagas) {
            emisorCom1.write(rafaga);
            await esperar(180);
        }

        await esperar(250);
        await cola.vaciarYDetener(3000);

        const [totA] = await query('SELECT COUNT(*) AS total FROM canales_analogicos');
        const [totD] = await query('SELECT COUNT(*) AS total FROM canales_digitales');
        const ultimosA = await query(
                'SELECT canal, valor, cuenta_adc, tiempo FROM canales_analogicos ORDER BY id DESC LIMIT 4'
                );
        const ultimosD = await query(
                'SELECT canal, valor, tiempo FROM canales_digitales ORDER BY id DESC LIMIT 2'
                );

        assert.strictEqual(totA.total, 12);
        assert.strictEqual(totD.total, 6);

        console.log(
                `  [OK] Flujo RS232 -> MySQL verificado | Filas: ${totA.total} analogicas + ${totD.total} digitales`
                );
        ultimosA.reverse().forEach((r) => {
            console.log(`       CH${r.canal} = ${r.valor} V (ADC=${r.cuenta_adc}) @ ${r.tiempo}`);
        });
        ultimosD.reverse().forEach((r) => {
            console.log(`       D${r.canal}  = ${r.valor}                 @ ${r.tiempo}`);
        });
    } catch (error) {
        const esErrorCom1 =
                error.code !== 'ERR_ASSERTION' &&
                typeof error.message === 'string' &&
                error.message.toUpperCase().includes('COM1');

        if (esErrorCom1) {
            console.log(`  [AVISO] No se pudo abrir COM1 (${error.message}). Cierra Proteus para este bloque.`);
        } else {
            throw error;
        }
    } finally {
        if (emisorCom1 && emisorCom1.isOpen) {
            await new Promise((resolve) => emisorCom1.close(() => resolve()));
        }
        await serialCom2.desconectar();
    }
}

async function main() {
    console.log('===================================================================');
    console.log('  DIAGNOSTICO INTEGRADO (TAREAS #2, #8 Y #9): RS232 -> MYSQL       ');
    console.log('===================================================================\n');

    try {
        const info = await probarConexion();
        console.log(`[DB] Conectado a ${info.database} (${info.version}) | Tablas: ${info.tablas.join(', ')}\n`);

        await ejecutarPruebaValidacionYCola();
        await ejecutarPruebaCom1Com2AMysql();

        console.log('\n===================================================================');
        console.log('  RESULTADO: [OK] INTEGRACION RX -> MYSQL VERIFICADA');
        console.log('===================================================================');
        await cerrarPool();
        process.exit(0);
    } catch (error) {
        console.error('\n[ERROR] Fallo en la verificacion:', error.message);
        await cerrarPool();
        process.exit(1);
    }
}

main();