/**
 * Puente 1: Node.js Serial / Database Bridge (RS232 <-> MySQL)
 * - HU-01 (Tarea #3): Conexion centralizada a MySQL via config/db.js
 * - HU-02 (Tarea #7): Apertura asincrona de COM2 y parser de tramas RS232
 * - HU-02 (Tarea #8): Punto de enganche listo para insertar en MySQL
 */

const {probarConexion, cerrarPool} = require('../config/db');
const {SerialManager} = require('./serialManager');

const serialManager = new SerialManager({
    path: process.env.SERIAL_PORT || 'COM2',
    baudRate: Number(process.env.SERIAL_BAUDRATE) || 9600,
    adcBits: Number(process.env.SERIAL_ADC_BITS) || 8,
    frameAnalogChannels: Number(process.env.SERIAL_FRAME_ANALOG_CHANNELS) || 8,
    vRef: Number(process.env.SERIAL_VREF) || 5.0
});

let cerrando = false;

/**
 * Manejador invocado por cada trama valida decodificada desde RS232.
 * En la siguiente tarea (Tarea #8) aqui se invocara la insercion en MySQL.
 */
function manejarTramaValida(trama) {
    const analogStr = trama.analogChannels
            .map((v, idx) => `CH${idx}=${v.toFixed(3)}V`)
            .join(' | ');
    const digitalStr = trama.digitalChannels
            .map((d, idx) => `D${idx}=${d}`)
            .join(' ');

    console.log(
            `[RX #${trama.sequence} | ${trama.timestamp}] ${analogStr} || ${digitalStr}`
            );
}

/**
 * Cierre ordenado ante Ctrl+C (SIGINT) o detencion del proceso (SIGTERM).
 */
async function apagarOrdenadamente(senal) {
    if (cerrando) {
        return;
    }
    cerrando = true;

    console.log(`\n[BRIDGE-SERIAL] Senal ${senal} recibida. Cerrando recursos...`);
    const stats = serialManager.getEstadisticasParser();
    console.log(
            `[BRIDGE-SERIAL] Resumen sesion -> Tramas validas: ${stats.validFrames} | ` +
            `Tramas corruptas: ${stats.corruptFrames} | Bytes ruido descartados: ${stats.discardedBytes}`
            );

    await serialManager.desconectar();
    await cerrarPool();
    process.exit(0);
}

async function iniciarPuenteSerial() {
    console.log('===============================================================');
    console.log('  BRIDGE 1: NODE.JS RS232 <-> MYSQL (HU-02 / TAREA #7)         ');
    console.log('===============================================================');

    try {
        // 1. Verificar conectividad con MySQL
        const infoDb = await probarConexion();
        console.log(
                `[BRIDGE-SERIAL] MySQL activo en ${infoDb.host}:${infoDb.port}/${infoDb.database} (${infoDb.version})`
                );

        // 2. Registrar listeners asincronos del enlace serial
        serialManager.on('open', (info) => {
            console.log(
                    `[BRIDGE-SERIAL] Puerto ${info.path} abierto (${info.baudRate} bps, 8-N-1) | ` +
                    `Trama esperada: ${info.frameLength} bytes (ADC ${info.adcBits} bits)`
                    );
            console.log('[BRIDGE-SERIAL] Esperando tramas del microcontrolador... (Ctrl+C para detener)\n');
        });

        serialManager.on('frame', manejarTramaValida);

        serialManager.on('invalidFrame', (detalle) => {
            console.warn(`[BRIDGE-SERIAL][DESCARTADA] ${detalle.reason}`);
        });

        serialManager.on('error', (err) => {
            console.error('[BRIDGE-SERIAL][ERROR SERIAL]', err.message);
        });

        serialManager.on('close', ({ path }) => {
            if (!cerrando) {
                console.warn(`[BRIDGE-SERIAL][AVISO] El puerto ${path} se cerro inesperadamente.`);
        }
        });

        // 3. Abrir COM2 de forma asincrona
        await serialManager.conectar();
    } catch (error) {
        console.error('[BRIDGE-SERIAL][ERROR FATAL]', error.message);
        await serialManager.desconectar();
        await cerrarPool();
        process.exit(1);
    }
}

process.on('SIGINT', () => apagarOrdenadamente('SIGINT'));
process.on('SIGTERM', () => apagarOrdenadamente('SIGTERM'));

iniciarPuenteSerial();