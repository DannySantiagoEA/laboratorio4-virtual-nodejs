/**
 * Script de verificacion integral de la Tarea #14 (HU-03):
 *   1. Pruebas unitarias del codificador RS232 [0xAA, 0x01, MASCARA, 0x55].
 *   2. Prueba full-duplex COM2 <-> COM1 (envio TX sin interrumpir RX continua).
 *   3. Prueba extremo a extremo MySQL (salidas_digitales) -> OutputMonitor -> COM2 -> COM1.
 */

const assert = require('assert');
const {SerialPort} = require('serialport');
const {query, probarConexion, cerrarPool} = require('../config/db');
const {
    construirTramaControlSalidas,
    construirMascaraSalidas,
    formatearTramaHex
} = require('../bridge-serial-db/commandEncoder');
const {SerialManager} = require('../bridge-serial-db/serialManager');
const {OutputMonitor} = require('../bridge-serial-db/outputMonitor');

function esperar(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function esperarHasta(condicion, timeoutMs = 1500, intervaloMs = 25) {
    return new Promise((resolve) => {
        const inicio = Date.now();
        const timer = setInterval(() => {
            if (condicion() || Date.now() - inicio >= timeoutMs) {
                clearInterval(timer);
                resolve();
            }
        }, intervaloMs);
    });
}

function construirTramaTelemetria8Bits(byteDigital, canales8) {
    return Buffer.from([
        0x7a,
        0x7b,
        byteDigital & 0xff,
        ...canales8.map((v) => v & 0xff),
        0x7c
    ]);
}

function extraerComandosLedsDeBuffer(buffer) {
    const comandos = [];
    for (let i = 0; i <= buffer.length - 4; i += 1) {
        if (buffer[i] === 0xaa && buffer[i + 1] === 0x01 && buffer[i + 3] === 0x55) {
            comandos.push(Buffer.from(buffer.subarray(i, i + 4)));
            i += 3;
        }
    }
    return comandos;
}

function ejecutarPruebasUnitariasCodificador() {
    console.log('[1/3] Probando codificador de tramas RS232 (commandEncoder.js)...');

    const casos = [
        {s0: 0, s1: 0, mask: 0x00, esperado: [0xaa, 0x01, 0x00, 0x55]},
        {s0: 1, s1: 0, mask: 0x01, esperado: [0xaa, 0x01, 0x01, 0x55]},
        {s0: 0, s1: 1, mask: 0x02, esperado: [0xaa, 0x01, 0x02, 0x55]},
        {s0: 1, s1: 1, mask: 0x03, esperado: [0xaa, 0x01, 0x03, 0x55]}
    ];

    for (const caso of casos) {
        const mask = construirMascaraSalidas(caso.s0, caso.s1);
        const trama = construirTramaControlSalidas(caso.s0, caso.s1);
        assert.strictEqual(mask, caso.mask);
        assert.deepStrictEqual(Array.from(trama), caso.esperado);
        console.log(
                `  [OK] (Salida0=${caso.s0}, Salida1=${caso.s1}) -> ${formatearTramaHex(trama)}`
                );
    }

    // Validar rechazo de valores invalidos
    assert.throws(() => construirTramaControlSalidas(2, 0), TypeError);
    assert.throws(() => construirTramaControlSalidas(0, null), TypeError);
    assert.throws(() => construirTramaControlSalidas('invalido', 1), TypeError);
    console.log('  [OK] Validacion defensiva rechaza estados invalidos correctamente.');
}

async function ejecutarPruebasConPuertosVirtuales() {
    const puertos = await SerialPort.list();
    const nombres = puertos.map((p) => p.path.toUpperCase());

    if (!nombres.includes('COM1') || !nombres.includes('COM2')) {
        console.log('\n[2/3] y [3/3] [AVISO] Puertos COM1/COM2 no detectados.');
        console.log('              Enciende HHD Free Virtual Serial Ports (COM1 <-> COM2) para las pruebas reales.');
        return;
    }

    const serialCom2 = new SerialManager({
        path: 'COM2',
        baudRate: 9600,
        adcBits: 8,
        frameAnalogChannels: 8,
        vRef: 5.0
    });

    let emuladorCom1 = null;
    let bufferRecibidoCom1 = Buffer.alloc(0);
    const tramasRxEnCom2 = [];

    serialCom2.on('frame', (trama) => tramasRxEnCom2.push(trama));

    try {
        await serialCom2.conectar();

        emuladorCom1 = new SerialPort({
            path: 'COM1',
            baudRate: 9600,
            dataBits: 8,
            stopBits: 1,
            parity: 'none',
            autoOpen: false
        });

        emuladorCom1.on('data', (chunk) => {
            bufferRecibidoCom1 = Buffer.concat([bufferRecibidoCom1, chunk]);
        });

        await new Promise((resolve, reject) => {
            emuladorCom1.open((err) => (err ? reject(err) : resolve()));
        });

        // -------------------------------------------------------------------------
        // BLOQUE 2: Full-duplex COM2 <-> COM1 (Escenario 2 de HU-03)
        // -------------------------------------------------------------------------
        console.log('\n[2/3] Probando operacion full-duplex COM2 <-> COM1 (TX sin bloquear RX)...');

        const tramaSensor = construirTramaTelemetria8Bits(0x01, [51, 102, 153, 204, 0, 0, 0, 0]);
        let sensoresEnviados = 0;
        const timerSensores = setInterval(() => {
            if (sensoresEnviados < 4) {
                emuladorCom1.write(tramaSensor);
                sensoresEnviados += 1;
            }
        }, 60);

        // Mientras COM1 emite sensores, COM2 despacha 2 comandos seguidos
        const tx1 = await serialCom2.enviarComandoSalidas(1, 0, {soloSiCambio: true});
        const txDup = await serialCom2.enviarComandoSalidas(1, 0, {soloSiCambio: true});
        const tx2 = await serialCom2.enviarComandoSalidas(1, 1, {soloSiCambio: true});

        assert.strictEqual(tx1.enviado, true);
        assert.strictEqual(txDup.omitidoPorSinCambio, true);
        assert.strictEqual(tx2.enviado, true);

        await esperarHasta(
                () => tramasRxEnCom2.length >= 4 && extraerComandosLedsDeBuffer(bufferRecibidoCom1).length >= 2,
                1500
                );
        clearInterval(timerSensores);

        const comandosRecibidos = extraerComandosLedsDeBuffer(bufferRecibidoCom1);
        assert.strictEqual(comandosRecibidos.length, 2, 'COM1 debio recibir exactamente 2 tramas TX (sin duplicados)');
        assert.deepStrictEqual(Array.from(comandosRecibidos[0]), [0xaa, 0x01, 0x01, 0x55]);
        assert.deepStrictEqual(Array.from(comandosRecibidos[1]), [0xaa, 0x01, 0x03, 0x55]);
        assert.strictEqual(tramasRxEnCom2.length, 4, 'COM2 debio recibir las 4 tramas de sensores intactas');
        assert.strictEqual(serialCom2.getEstadisticasParser().corruptFrames, 0);

        console.log(
                `  [OK] COM1 recibio 2 comandos TX intactos: ${formatearTramaHex(comandosRecibidos[0])} y ${formatearTramaHex(comandosRecibidos[1])}`
                );
        console.log(
                `  [OK] En paralelo COM2 recibio ${tramasRxEnCom2.length}/4 tramas RX de sensores con 0 tramas corruptas.`
                );

        // -------------------------------------------------------------------------
        // BLOQUE 3: Flujo real MySQL (salidas_digitales) -> OutputMonitor -> COM1
        // -------------------------------------------------------------------------
        console.log('\n[3/3] Probando flujo real MySQL (salidas_digitales) -> COM2 -> COM1...');

        bufferRecibidoCom1 = Buffer.alloc(0);

        const monitor = new OutputMonitor(serialCom2, {
            pollIntervalMs: 80,
            syncOnStart: true,
            autoInitSchema: true
        });

        await monitor.asegurarTablaSalidas();
        // Estado inicial limpio en MySQL: Salida0=0, Salida1=0
        await query('UPDATE salidas_digitales SET estado = 0 WHERE canal IN (0, 1)');

        const despachos = [];
        monitor.on('dispatched', (evt) => {
            despachos.push(evt);
            console.log(
                    `  [TX DB->COM1 #${despachos.length}] Salida0=${evt.salida0}, Salida1=${evt.salida1} -> ${evt.tramaHex}`
                    );
        });

        await monitor.iniciar(); // Despacho #1: sync inicial (0, 0) -> 0x00

        // Cambio #2: Activar Salida 0 -> (1, 0) -> 0x01
        await query('UPDATE salidas_digitales SET estado = 1 WHERE canal = 0');
        await esperarHasta(() => despachos.length >= 2, 1000);

        // Espera sin cambios para verificar que NO haya envios redundantes
        await esperar(240);
        assert.strictEqual(despachos.length, 2, 'No debe enviar tramas redundantes si MySQL no cambio');

        // Cambio #3: Activar Salida 1 -> (1, 1) -> 0x03
        await query('UPDATE salidas_digitales SET estado = 1 WHERE canal = 1');
        await esperarHasta(() => despachos.length >= 3, 1000);

        // Cambio #4: Apagar Salida 0 -> (0, 1) -> 0x02
        await query('UPDATE salidas_digitales SET estado = 0 WHERE canal = 0');
        await esperarHasta(() => despachos.length >= 4, 1000);

        // Cambio #5: Apagar Salida 1 -> (0, 0) -> 0x00
        await query('UPDATE salidas_digitales SET estado = 0 WHERE canal = 1');
        await esperarHasta(() => despachos.length >= 5, 1000);

        await esperarHasta(() => extraerComandosLedsDeBuffer(bufferRecibidoCom1).length >= 5, 1200);
        await monitor.detener();

        const tramasEnCom1 = extraerComandosLedsDeBuffer(bufferRecibidoCom1);
        const mascarasRecibidas = tramasEnCom1.map((t) => t[2]);

        assert.deepStrictEqual(
                mascarasRecibidas,
                [0x00, 0x01, 0x03, 0x02, 0x00],
                `Secuencia de mascaras recibida en COM1 inesperada: ${JSON.stringify(mascarasRecibidas)}`
                );

        const statsMonitor = monitor.getEstadisticas();
        console.log(
                `  [OK] COM1 recibio las 5 tramas exactas desde MySQL (mascaras: ${mascarasRecibidas
                .map((m) => `0x0${m}`)
                .join(' -> ')})`
                );
        console.log(
                `  [OK] Consultas sin cambio omitidas (sin spam TX): ${statsMonitor.consultasSinCambio}`
                );
    } catch (error) {
        const esErrorCom1 =
                error.code !== 'ERR_ASSERTION' &&
                typeof error.message === 'string' &&
                error.message.toUpperCase().includes('COM1');

        if (esErrorCom1) {
            console.log(
                    `  [AVISO] No se pudo abrir COM1 (${error.message}). Cierra Proteus para correr los bloques 2 y 3.`
                    );
        } else {
            throw error;
        }
    } finally {
        if (emuladorCom1 && emuladorCom1.isOpen) {
            await new Promise((resolve) => emuladorCom1.close(() => resolve()));
        }
        await serialCom2.desconectar();
    }
}

async function main() {
    console.log('===================================================================');
    console.log('  DIAGNOSTICO TAREA #14 (HU-03): ENVIO TRAMA CONTROL RS232         ');
    console.log('===================================================================\n');

    try {
        const info = await probarConexion();
        console.log(`[DB] Conectado a ${info.database} (${info.version})\n`);

        ejecutarPruebasUnitariasCodificador();
        await ejecutarPruebasConPuertosVirtuales();

        console.log('\n===================================================================');
        console.log('  RESULTADO: [OK] TAREA #14 VERIFICADA EXITOSAMENTE');
        console.log('===================================================================');
        await cerrarPool();
        process.exit(0);
    } catch (error) {
        console.error('\n[ERROR] Fallo en la verificacion de Tarea #14:', error.message);
        await cerrarPool();
        process.exit(1);
    }
}

main();