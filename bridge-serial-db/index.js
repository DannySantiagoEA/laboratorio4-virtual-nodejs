/**
 * Puente 1: Node.js Serial / Database Bridge (RS232 <-> MySQL)
 * - HU-01 (Tarea #3): Conexion centralizada a MySQL via config/db.js
 * - HU-02 (Tarea #7): Apertura asincrona de COM2 y parser de tramas RS232
 * - HU-02 (Tarea #8): Insercion periodica en MySQL de 4 canales analogicos (0-3)
 *                     y 2 canales digitales (0-1) con timestamp
 */

const {probarConexion, cerrarPool} = require('../config/db');
const {SerialManager} = require('./serialManager');
const {DbWriter} = require('./dbWriter');

const serialManager = new SerialManager({
    path: process.env.SERIAL_PORT || 'COM2',
    baudRate: Number(process.env.SERIAL_BAUDRATE) || 9600,
    adcBits: Number(process.env.SERIAL_ADC_BITS) || 8,
    frameAnalogChannels: Number(process.env.SERIAL_FRAME_ANALOG_CHANNELS) || 8,
    vRef: Number(process.env.SERIAL_VREF) || 5.0
});

const dbWriter = new DbWriter({
    intervalMs: Number(process.env.DB_INSERT_INTERVAL_MS) || 200,
    autoInitSchema: (process.env.DB_AUTO_INIT_SCHEMA || 'true').toLowerCase() !== 'false'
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

    await serialManager.desconectar();
    await dbWriter.detener(true);

    const statsSerial = serialManager.getEstadisticasParser();
    const statsDb = dbWriter.getEstadisticas();

    console.log(
            `[BRIDGE-SERIAL] Resumen RS232 -> Validas: ${statsSerial.validFrames} | ` +
            `Corruptas: ${statsSerial.corruptFrames} | Ruido descartado: ${statsSerial.discardedBytes} B`
            );
    console.log(
            `[BRIDGE-SERIAL] Resumen MySQL -> Ciclos guardados: ${statsDb.ciclosInsertados} ` +
            `(Analogicas: ${statsDb.filasAnalogicasInsertadas} filas, Digitales: ${statsDb.filasDigitalesInsertadas} filas) | ` +
            `Omitidas por periodo: ${statsDb.tramasOmitidasPorPeriodo} | Errores DB: ${statsDb.erroresDb}`
            );

    await cerrarPool();
    process.exit(0);
}

async function iniciarPuenteSerial() {
    console.log('===================================================================');
    console.log('  BRIDGE 1: NODE.JS RS232 -> MYSQL (HU-02 / TAREAS #7 Y #8)        ');
    console.log('===================================================================');

    try {
        // 1. Verificar conectividad con MySQL
        const infoDb = await probarConexion();
        console.log(
                `[BRIDGE-SERIAL] MySQL activo en ${infoDb.host}:${infoDb.port}/${infoDb.database} (${infoDb.version})`
                );

        // 2. Iniciar escritor periodico de MySQL (crea tablas si no existen)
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
            console.error('[BRIDGE-SERIAL][ERROR MYSQL]', err.code || err.message);
        });

        await dbWriter.iniciar();
        console.log(
                `[BRIDGE-SERIAL] Insercion periodica activa cada ${dbWriter.intervalMs} ms ` +
                '(tablas: lecturas_analogicas, lecturas_digitales)'
                );

        // 3. Registrar listeners asincronos del enlace serial
        serialManager.on('open', (info) => {
            console.log(
                    `[BRIDGE-SERIAL] Puerto ${info.path} abierto (${info.baudRate} bps, 8-N-1) | ` +
                    `Trama esperada: ${info.frameLength} bytes (ADC ${info.adcBits} bits)`
                    );
            console.log('[BRIDGE-SERIAL] Recibiendo del microcontrolador y guardando en MySQL... (Ctrl+C para detener)\n');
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
    } catch (error) {
        console.error('[BRIDGE-SERIAL][ERROR FATAL]', error.message);
        await serialManager.desconectar();
        await dbWriter.detener(false);
        await cerrarPool();
        process.exit(1);
    }
}

process.on('SIGINT', () => apagarOrdenadamente('SIGINT'));
process.on('SIGTERM', () => apagarOrdenadamente('SIGTERM'));

iniciarPuenteSerial();