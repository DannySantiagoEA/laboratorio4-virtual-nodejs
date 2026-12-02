/**
 * Puente 1: Node.js Serial / Database Bridge (RS232 <-> MySQL)
 * Punto de entrada base inicializado en HU-01 (Tarea #3).
 */

const {probarConexion, cerrarPool} = require('../config/db');

const SERIAL_PORT = process.env.SERIAL_PORT || 'COM2';
const SERIAL_BAUDRATE = Number(process.env.SERIAL_BAUDRATE) || 9600;

async function iniciarPuenteSerial() {
    console.log(`[BRIDGE-SERIAL] Iniciando en ${SERIAL_PORT} @ ${SERIAL_BAUDRATE} bps...`);
    try {
        const info = await probarConexion();
        console.log(`[BRIDGE-SERIAL] Conexion MySQL activa en "${info.database}".`);
        console.log('[BRIDGE-SERIAL] Base lista para implementar lectura RS232 (HU-02) y telecontrol (HU-03).');
    } catch (error) {
        console.error('[BRIDGE-SERIAL] Error de inicializacion:', error.message);
        process.exitCode = 1;
    } finally {
        await cerrarPool();
    }
}

iniciarPuenteSerial();