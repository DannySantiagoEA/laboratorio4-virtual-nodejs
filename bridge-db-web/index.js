/**
 * Puente 2: Node.js Database / Web Bridge (MySQL <-> WebSockets + HTTP)
 * Punto de entrada base inicializado en HU-01 (Tarea #3).
 */

const {probarConexion, cerrarPool} = require('../config/db');

const WEB_PORT = Number(process.env.WEB_PORT) || 3000;

async function iniciarPuenteWeb() {
    console.log(`[BRIDGE-WEB] Preparando servidor HTTP/WebSockets en puerto ${WEB_PORT}...`);
    try {
        const info = await probarConexion();
        console.log(`[BRIDGE-WEB] Conexion MySQL activa en "${info.database}".`);
        console.log('[BRIDGE-WEB] Base lista para implementar servidor WebSockets (HU-04).');
    } catch (error) {
        console.error('[BRIDGE-WEB] Error de inicializacion:', error.message);
        process.exitCode = 1;
    } finally {
        await cerrarPool();
    }
}

iniciarPuenteWeb();