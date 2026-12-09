/**
 * Puente 1: Node.js Serial / Database Bridge (RS232 <-> MySQL)
 * - HU-01 (Tarea #3): Conexion centralizada a MySQL via config/db.js
 * - HU-02 (Tareas #7 y #8): Lectura RS232 e insercion periodica en MySQL
 * - HU-03 (Tarea #14): Deteccion de cambios en salidas digitales 0/1 en MySQL
 *                      y envio de trama RS232 [0xAA, 0x01, MASCARA, 0x55]
 */

const {probarConexion, cerrarPool} = require('../config/db');
const {SerialManager} = require('./serialManager');
const {DbWriter} = require('./dbWriter');
const {OutputMonitor} = require('./outputMonitor');

const serialManager = new SerialManager({
    path: process.env.SERIAL_PORT || 'COM2',
    baudRate: Number(process.env.SERIAL_BAUDRATE) || 9600,
    adcBits: Number(process.env.SERIAL_ADC_BITS) || 8,
    frameAnalogChannels: Number(process.env.SERIAL_FRAME_ANALOG_CHANNELS) || 8,
    vRef: Number(process.env.SERIAL_VREF) || 5.0
});

const autoInitSchema = (process.env.DB_AUTO_INIT_SCHEMA || 'true').toLowerCase() !== 'false';

const dbWriter = new DbWriter({
    intervalMs: Number(process.env.DB_INSERT_INTERVAL_MS) || 200,
    autoInitSchema
});

const outputMonitor = new OutputMonitor(serialManager, {
    pollIntervalMs: Number(process.env.DB_OUTPUT_POLL_INTERVAL_MS) || 200,
    syncOnStart: true,
    autoInitSchema
});

let cerrando = false;

/**
 * Cierre ordenado ante Ctrl+C (SIGINT) o detencion del proceso (SIGTERM).
 */
async function apagarOrdenadamente(senal) {
    if (cerrando) {
        return;
    }
    cerrando = true;

    console.log(`\n[BRIDGE-SERIAL] Senal ${senal} recibida. Cerrando recursos...`);

    await outputMonitor.detener();
    await serialManager.desconectar();
    await dbWriter.detener(true);

    const statsSerial = serialManager.getEstadisticasParser();
    const statsTx = serialManager.getEstadisticasTx();
    const statsDb = dbWriter.getEstadisticas();
    const statsOut = outputMonitor.getEstadisticas();

    console.log(
            `[BRIDGE-SERIAL] Resumen RS232 RX -> Validas: ${statsSerial.validFrames} | ` +
            `Corruptas: ${statsSerial.corruptFrames} | Ruido descartado: ${statsSerial.discardedBytes} B`
            );
    console.log(
            `[BRIDGE-SERIAL] Resumen MySQL RX -> Ciclos guardados: ${statsDb.ciclosInsertados} ` +
            `(Analogicas: ${statsDb.filasAnalogicasInsertadas} filas, Digitales: ${statsDb.filasDigitalesInsertadas} filas) | ` +
            `Errores DB: ${statsDb.erroresDb}`
            );
    console.log(
            `[BRIDGE-SERIAL] Resumen RS232 TX -> Comandos enviados: ${statsTx.commandsSent} (${statsTx.bytesSent} B) | ` +
            `Consultas DB salidas: ${statsOut.consultasEjecutadas} (sin cambio: ${statsOut.consultasSinCambio}) | ` +
            `Errores TX: ${statsTx.txErrors}`
            );

    await cerrarPool();
    process.exit(0);
}

async function iniciarPuenteSerial() {
    console.log('===================================================================');
    console.log('  BRIDGE 1: NODE.JS RS232 <-> MYSQL (HU-02 + HU-03 / TAREA #14)    ');
    console.log('===================================================================');

    try {
        // 1. Verificar conectividad con MySQL
        const infoDb = await probarConexion();
        console.log(
                `[BRIDGE-SERIAL] MySQL activo en ${infoDb.host}:${infoDb.port}/${infoDb.database} (${infoDb.version})`
                );

        // 2. Iniciar escritor periodico de telemetria hacia MySQL (RX -> DB)
        dbWriter.on('inserted', (res) => {
            const analogStr = res.analogChannels
                    .map((v, idx) => `CH${idx}=${v.toFixed(3)}V`)
                    .join(' | ');
            const digitalStr = res.digitalChannels
                    .map((d, idx) => `D${idx}=${d}`)
                    .join(' ');

            console.log(
                    `[DB OK #${res.ciclo} | t=${res.tiempoSeg.toFixed(3)}s | ${res.fechaHora}] ` +
                    `${analogStr} || ${digitalStr} (+${res.filasInsertadas} filas)`
                    );
        });

        dbWriter.on('rejected', ({ reason }) => {
            console.warn(`[BRIDGE-SERIAL][TRAMA RECHAZADA DB] ${reason}`);
        });

        dbWriter.on('error', (err) => {
            console.error('[BRIDGE-SERIAL][ERROR MYSQL RX]', err.code || err.message);
        });

        await dbWriter.iniciar();
        console.log(
                `[BRIDGE-SERIAL] Insercion periodica RX activa cada ${dbWriter.intervalMs} ms ` +
                '(tablas: lecturas_analogicas, lecturas_digitales)'
                );

        // 3. Registrar listeners asincronos del enlace serial
        serialManager.on('open', (info) => {
            console.log(
                    `[BRIDGE-SERIAL] Puerto ${info.path} abierto (${info.baudRate} bps, 8-N-1) | ` +
                    `Trama RX: ${info.frameLength} bytes | Control TX: [0xAA, 0x01, MASK, 0x55]`
                    );
        });

        serialManager.on('frame', (trama) => {
            dbWriter.registrarTrama(trama);
        });

        serialManager.on('invalidFrame', (detalle) => {
            console.warn(`[BRIDGE-SERIAL][DESCARTADA RS232] ${detalle.reason}`);
        });

        serialManager.on('error', (err) => {
            console.error('[BRIDGE-SERIAL][ERROR SERIAL]', err.message);
        });

        serialManager.on('close', ({ path }) => {
            if (!cerrando) {
                console.warn(`[BRIDGE-SERIAL][AVISO] El puerto ${path} se cerro inesperadamente.`);
        }
        });

        // 4. Abrir COM2 de forma asincrona
        await serialManager.conectar();

        // 5. Iniciar monitor de salidas digitales (DB -> TX RS232)
        outputMonitor.on('dispatched', (evt) => {
            const etiqueta = evt.motivo === 'sincronizacion_inicial' ? 'SYNC INICIAL' : 'CAMBIO DB';
            console.log(
                    `[TX OK #${evt.secuenciaTx} | ${etiqueta}] Salida0=${evt.salida0}, Salida1=${evt.salida1} ` +
                    `-> Trama ${evt.tramaHex} (mascara 0b${evt.mascaraBinaria})`
                    );
        });

        outputMonitor.on('error', (err) => {
            console.error('[BRIDGE-SERIAL][ERROR MONITOR SALIDAS]', err.code || err.message);
        });

        await outputMonitor.iniciar();
        console.log(
                `[BRIDGE-SERIAL] Monitor de salidas digitales activo cada ${outputMonitor.pollIntervalMs} ms ` +
                '(tabla: salidas_digitales)'
                );
        console.log('[BRIDGE-SERIAL] Puente bidireccional operativo... (Ctrl+C para detener)\n');
    } catch (error) {
        console.error('[BRIDGE-SERIAL][ERROR FATAL]', error.message);
        await outputMonitor.detener();
        await serialManager.desconectar();
        await dbWriter.detener(false);
        await cerrarPool();
        process.exit(1);
    }
}

process.on('SIGINT', () => apagarOrdenadamente('SIGINT'));
process.on('SIGTERM', () => apagarOrdenadamente('SIGTERM'));

iniciarPuenteSerial();