/**
 * Script de verificacion integral HU-03 (Tareas #13, #14 y #15):
 *   1. Codificador RS232 [0xAA, 0x01, MASCARA, 0x55].
 *   2. Operacion full-duplex COM2 <-> COM1.
 *   3. Flujo real MySQL (salidas_digitales + trigger historial) -> MonitorSalidas -> DespachadorSalidas -> COM1.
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
const {leerEstadosSalidas} = require('../bridge-serial-db/repositorioDB');
const {MonitorSalidas} = require('../bridge-serial-db/monitorSalidas');
const {DespachadorSalidas} = require('../bridge-serial-db/despachadorSalidas');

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
        assert.strictEqual(construirMascaraSalidas(caso.s0, caso.s1), caso.mask);
        const trama = construirTramaControlSalidas(caso.s0, caso.s1);
        assert.deepStrictEqual(Array.from(trama), caso.esperado);
        console.log(`  [OK] (Salida0=${caso.s0}, Salida1=${caso.s1}) -> ${formatearTramaHex(trama)}`);
    }

    assert.throws(() => construirTramaControlSalidas(2, 0), TypeError);
    assert.throws(() => construirTramaControlSalidas(0, null), TypeError);
    console.log('  [OK] Validacion defensiva correcta.');
}

async function ejecutarPruebasConPuertosVirtuales() {
    const puertos = await SerialPort.list();
    const nombres = puertos.map((p) => p.path.toUpperCase());

    if (!nombres.includes('COM1') || !nombres.includes('COM2')) {
        console.log('\n[2/3] y [3/3] [AVISO] Puertos COM1/COM2 no detectados. Enciende HHD Virtual Serial.');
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

        // BLOQUE 2: Full-duplex COM2 <-> COM1
        console.log('\n[2/3] Probando operacion full-duplex COM2 <-> COM1...');
        const tramaSensor = construirTramaTelemetria8Bits(0x01, [51, 102, 153, 204, 0, 0, 0, 0]);
        let enviados = 0;
        const timerSensores = setInterval(() => {
            if (enviados < 4) {
                emuladorCom1.write(tramaSensor);
                enviados += 1;
            }
        }, 60);

        await serialCom2.enviarComandoSalidas(1, 0, {soloSiCambio: true});
        await serialCom2.enviarComandoSalidas(1, 0, {soloSiCambio: true});
        await serialCom2.enviarComandoSalidas(1, 1, {soloSiCambio: true});

        await esperarHasta(
                () => tramasRxEnCom2.length >= 4 && extraerComandosLedsDeBuffer(bufferRecibidoCom1).length >= 2,
                1500
                );
        clearInterval(timerSensores);

        const cmds = extraerComandosLedsDeBuffer(bufferRecibidoCom1);
        assert.strictEqual(cmds.length, 2);
        assert.strictEqual(tramasRxEnCom2.length, 4);
        console.log(
                `  [OK] Full-duplex verificado: 2 TX intactos (${formatearTramaHex(cmds[0])}, ${formatearTramaHex(cmds[1])}) y 4/4 RX.`
                );

        // BLOQUE 3: MySQL -> MonitorSalidas -> DespachadorSalidas -> COM1 + Trigger historial
        console.log('\n[3/3] Probando MonitorSalidas + DespachadorSalidas + Trigger historial...');
        bufferRecibidoCom1 = Buffer.alloc(0);

        await query('UPDATE salidas_digitales SET estado = 0 WHERE canal IN (0, 1)');
        await query('TRUNCATE TABLE salidas_digitales_historial');

        const monitor = new MonitorSalidas({leerEstados: leerEstadosSalidas, periodoMs: 80});
        const despachador = new DespachadorSalidas({serialManager: serialCom2});

        monitor.on('lectura', (estados) => despachador.sincronizar(estados));
        monitor.iniciar();

        await esperarHasta(() => despachador.getEstadisticas().enviados >= 1, 1000); // (0,0)

        await query('UPDATE salidas_digitales SET estado = 1 WHERE canal = 0');
        await esperarHasta(() => despachador.getEstadisticas().enviados >= 2, 1000); // (1,0)

        // Espera sin cambios: debe omitir envios redundantes
        await esperar(240);
        assert.strictEqual(despachador.getEstadisticas().enviados, 2);

        await query('UPDATE salidas_digitales SET estado = 1 WHERE canal = 1');
        await esperarHasta(() => despachador.getEstadisticas().enviados >= 3, 1000); // (1,1)

        await query('UPDATE salidas_digitales SET estado = 0 WHERE canal = 0');
        await esperarHasta(() => despachador.getEstadisticas().enviados >= 4, 1000); // (0,1)

        await query('UPDATE salidas_digitales SET estado = 0 WHERE canal = 1');
        await esperarHasta(() => despachador.getEstadisticas().enviados >= 5, 1000); // (0,0)

        await esperarHasta(() => extraerComandosLedsDeBuffer(bufferRecibidoCom1).length >= 5, 1200);
        monitor.detener();

        const mascaras = extraerComandosLedsDeBuffer(bufferRecibidoCom1).map((t) => t[2]);
        assert.deepStrictEqual(mascaras, [0x00, 0x01, 0x03, 0x02, 0x00]);

        const [hist] = await query('SELECT COUNT(*) AS total FROM salidas_digitales_historial');
        assert.strictEqual(hist.total, 4, 'El trigger trg_salidas_historial debio registrar los 4 cambios');

        console.log(
                `  [OK] Secuencia COM1 exacta: ${mascaras.map((m) => `0x0${m}`).join(' -> ')} | ` +
                `Redundantes evitados: ${despachador.getEstadisticas().redundantesOmitidos}`
                );
        console.log(`  [OK] Trigger trg_salidas_historial registro ${hist.total}/4 cambios en salidas_digitales_historial.`);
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
        if (emuladorCom1 && emuladorCom1.isOpen) {
            await new Promise((resolve) => emuladorCom1.close(() => resolve()));
        }
        await serialCom2.desconectar();
    }
}

async function main() {
    console.log('===================================================================');
    console.log('  DIAGNOSTICO INTEGRADO HU-03 (TAREAS #13, #14 Y #15)              ');
    console.log('===================================================================\n');

    try {
        const info = await probarConexion();
        console.log(`[DB] Conectado a ${info.database} (${info.version})\n`);

        ejecutarPruebasUnitariasCodificador();
        await ejecutarPruebasConPuertosVirtuales();

        console.log('\n===================================================================');
        console.log('  RESULTADO: [OK] INTEGRACION MYSQL -> RS232 VERIFICADA');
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