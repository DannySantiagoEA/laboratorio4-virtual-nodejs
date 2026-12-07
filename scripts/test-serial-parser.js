/**
 * Script de verificacion de la Tarea #7 (HU-02):
 *   1. Prueba unitaria del FrameParser (ruido, cabecera falsa, fragmentacion y decodificacion).
 *   2. Prueba de bucle real COM1 -> COM2 usando SerialManager (si HHD Virtual Serial esta activo).
 */

const assert = require('assert');
const {SerialPort} = require('serialport');
const {FrameParser} = require('../bridge-serial-db/frameParser');
const {SerialManager} = require('../bridge-serial-db/serialManager');

function construirTrama8Bits(byteDigital, canales8) {
    return Buffer.from([
        0x7a,
        0x7b,
        byteDigital & 0xff,
        ...canales8.map((v) => v & 0xff),
        0x7c
    ]);
}

function esperarHasta(condicion, timeoutMs = 1500, intervaloMs = 25) {
    return new Promise((resolve) => {
        const inicio = Date.now();
        const temporizador = setInterval(() => {
            if (condicion() || Date.now() - inicio >= timeoutMs) {
                clearInterval(temporizador);
                resolve();
            }
        }, intervaloMs);
    });
}

function ejecutarPruebaUnitariaParser() {
    console.log('[1/2] Ejecutando pruebas unitarias de FrameParser (Escenarios 1 y 2)...');

    const parser = new FrameParser({adcBits: 8, frameAnalogChannels: 8, vRef: 5.0});
    const recibidas = [];
    const invalidas = [];

    parser.on('frame', (trama) => recibidas.push(trama));
    parser.on('invalidFrame', (err) => invalidas.push(err));

    // Caso A: 3 bytes de ruido + Trama #1 valida
    // Digital: 0x01 (D0=1, D1=0)
    // Analogicos 0..3: 0 (0.000V), 51 (1.000V), 153 (3.000V), 255 (5.000V)
    const ruido = Buffer.from([0xff, 0x00, 0x13]);
    const trama1 = construirTrama8Bits(0x01, [0, 51, 153, 255, 10, 20, 30, 40]);
    parser.push(Buffer.concat([ruido, trama1]));

    // Caso B: Cabecera falsa (0x7A 0x7B con cola 0x99) + Trama #2 valida
    // Digital: 0x02 (D0=0, D1=1)
    // Analogicos 0..3: 255 (5.000V), 128 (2.510V), 102 (2.000V), 0 (0.000V)
    const cabeceraFalsa = Buffer.from([0x7a, 0x7b, 0x00, 1, 2, 3, 4, 5, 6, 7, 8, 0x99]);
    const trama2 = construirTrama8Bits(0x02, [255, 128, 102, 0, 0, 0, 0, 0]);
    parser.push(Buffer.concat([cabeceraFalsa, trama2]));

    // Caso C: Trama #3 fragmentada en 3 envios separados
    // Digital: 0x03 (D0=1, D1=1)
    // Analogicos 0..3: 204 (4.000V), 51 (1.000V), 255 (5.000V), 102 (2.000V)
    const trama3 = construirTrama8Bits(0x03, [204, 51, 255, 102, 99, 88, 77, 66]);
    parser.push(trama3.subarray(0, 4));
    parser.push(trama3.subarray(4, 9));
    parser.push(trama3.subarray(9));

    // Validaciones estrictas
    assert.strictEqual(recibidas.length, 3, 'Deben decodificarse exactamente 3 tramas validas');
    assert.ok(invalidas.length >= 1, 'Debe detectarse y descartarse la trama con cola invalida');

    assert.deepStrictEqual(recibidas[0].analogChannels, [0, 1, 3, 5]);
    assert.deepStrictEqual(recibidas[0].digitalChannels, [1, 0]);

    assert.deepStrictEqual(recibidas[1].analogChannels, [5, 2.51, 2, 0]);
    assert.deepStrictEqual(recibidas[1].digitalChannels, [0, 1]);

    assert.deepStrictEqual(recibidas[2].analogChannels, [4, 1, 5, 2]);
    assert.deepStrictEqual(recibidas[2].digitalChannels, [1, 1]);

    // Verificar ausencia de nulos o timestamps vacios
    recibidas.forEach((t) => {
        assert.ok(typeof t.timestamp === 'string' && t.timestamp.length >= 19);
        assert.strictEqual(t.analogChannels.length, 4);
        assert.strictEqual(t.digitalChannels.length, 2);
    });

    const stats = parser.getStats();
    console.log(`  [OK] Tramas validas decodificadas : ${stats.validFrames}`);
    console.log(`  [OK] Tramas corruptas descartadas : ${stats.corruptFrames}`);
    console.log(`  [OK] Bytes de ruido descartados   : ${stats.discardedBytes}`);
    console.log(
            `  [OK] Ejemplo Trama #1 -> ${recibidas[0].timestamp} | ADC=${JSON.stringify(
            recibidas[0].analogChannels
            )} | DIG=${JSON.stringify(recibidas[0].digitalChannels)}`
            );
}

async function ejecutarPruebaLoopbackCom1Com2() {
    console.log('\n[2/2] Verificando prueba real en puente virtual COM1 -> COM2...');

    const puertos = await SerialPort.list();
    const nombres = puertos.map((p) => p.path.toUpperCase());

    if (!nombres.includes('COM1') || !nombres.includes('COM2')) {
        console.log(
                `  [AVISO] Puertos detectados: ${nombres.length ? nombres.join(', ') : 'ninguno'}.`
                );
        console.log(
                '          Enciende el puente COM1 <-> COM2 en HHD Free Virtual Serial Ports para correr la prueba real.'
                );
        return;
    }

    const receptorCom2 = new SerialManager({
        path: 'COM2',
        baudRate: 9600,
        adcBits: 8,
        frameAnalogChannels: 8,
        vRef: 5.0
    });

    const tramasCom2 = [];
    receptorCom2.on('frame', (trama) => {
        tramasCom2.push(trama);
        console.log(
                `  [RX COM2 #${trama.sequence}] ${trama.timestamp} | ` +
                `CH0..3=${JSON.stringify(trama.analogChannels)}V | DIG0..1=${JSON.stringify(
                trama.digitalChannels
                )}`
                );
    });

    let emisorCom1 = null;

    try {
        await receptorCom2.conectar();
        console.log('  [OK] COM2 abierto en modo asincrono (9600 bps, 8-N-1).');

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
        console.log('  [OK] COM1 abierto como emulador del microcontrolador.');

        // Enviar ruido + Trama #1
        const rafaga1 = Buffer.concat([
            Buffer.from([0xaa, 0x00, 0xff]),
            construirTrama8Bits(0x01, [0, 51, 153, 255, 0, 0, 0, 0])
        ]);
        emisorCom1.write(rafaga1);

        await esperarHasta(() => tramasCom2.length >= 1, 1000);

        // Enviar Trama #2 fragmentada en dos partes
        const trama2 = construirTrama8Bits(0x03, [255, 204, 102, 51, 0, 0, 0, 0]);
        emisorCom1.write(trama2.subarray(0, 5));
        await new Promise((r) => setTimeout(r, 80));
        emisorCom1.write(trama2.subarray(5));

        // Esperar hasta recibir la segunda trama (con tope de 1500 ms)
        await esperarHasta(() => tramasCom2.length >= 2, 1500);

        assert.strictEqual(
                tramasCom2.length,
                2,
                'COM2 debio recibir y validar exactamente 2 tramas desde COM1'
                );
        assert.deepStrictEqual(tramasCom2[0].analogChannels, [0, 1, 3, 5]);
        assert.deepStrictEqual(tramasCom2[0].digitalChannels, [1, 0]);
        assert.deepStrictEqual(tramasCom2[1].analogChannels, [5, 4, 2, 1]);
        assert.deepStrictEqual(tramasCom2[1].digitalChannels, [1, 1]);

        const stats = receptorCom2.getEstadisticasParser();
        console.log(
                `  [OK] Loopback COM1 -> COM2 exitoso | Validas: ${stats.validFrames} | Ruido descartado: ${stats.discardedBytes} bytes`
                );
    } catch (error) {
        const esErrorAperturaCom1 =
                error.code !== 'ERR_ASSERTION' &&
                typeof error.message === 'string' &&
                error.message.toUpperCase().includes('COM1');

        if (esErrorAperturaCom1) {
            console.log(
                    `  [AVISO] No se pudo abrir COM1 (${error.message}). Si Proteus esta abierto, cierralo para esta prueba.`
                    );
        } else {
            throw error;
        }
    } finally {
        if (emisorCom1 && emisorCom1.isOpen) {
            await new Promise((resolve) => emisorCom1.close(() => resolve()));
        }
        await receptorCom2.desconectar();
    }
}

async function main() {
    console.log('===============================================================');
    console.log('  DIAGNOSTICO TAREA #7 (HU-02): APERTURA COM2 Y PARSER RS232   ');
    console.log('===============================================================\n');

    try {
        ejecutarPruebaUnitariaParser();
        await ejecutarPruebaLoopbackCom1Com2();

        console.log('\n===============================================================');
        console.log('  RESULTADO: [OK] TAREA #7 VERIFICADA EXITOSAMENTE');
        console.log('===============================================================');
        process.exit(0);
    } catch (error) {
        console.error('\n[ERROR] Fallo en la verificacion de Tarea #7:', error.message);
        process.exit(1);
    }
}

main();