/**
 * Puente 2: Node.js Database / Web Bridge (MySQL <-> WebSockets + HTTP)
 * - HU-01 (Tarea #3): verificacion de la conexion MySQL.
 * - HU-04 (Tarea #26): servidor HTTP con index.html como ruta por defecto (/).
 *
 * El servidor HTTP queda exportado para montar sobre el mismo puerto el
 * WebSocketServer de 'ws' (MySQL -> paginas):
 *     const {WebSocketServer} = require('ws');
 *     const wss = new WebSocketServer({server: servidor});
 */

const path = require('path');
const {probarConexion, cerrarPool} = require('../config/db');
const {conReintentos} = require('../config/reintentos');
const {crearServidorHttp} = require('./servidorHttp');

const WEB_PORT = Number(process.env.WEB_PORT) || 3000;
const CARPETA_PUBLICA = path.join(__dirname, 'public');

const servidor = crearServidorHttp({carpetaPublica: CARPETA_PUBLICA});
let cerrando = false;

async function iniciarPuenteWeb() {
    console.log('===============================================================');
    console.log('  BRIDGE 2: NODE.JS MYSQL <-> WEB (HTTP + WEBSOCKETS)          ');
    console.log('===============================================================');

    try {
        const info = await conReintentos(probarConexion, {
            intentos: 8,
            esperaInicialMs: 1000,
            etiqueta: 'conexion inicial a MySQL'
        });
        console.log(`[BRIDGE-WEB] Conexion MySQL activa en "${info.database}".`);
    } catch (error) {
        console.error('[BRIDGE-WEB] MySQL no disponible:', error.code || error.message);
        await cerrarPool();
        process.exit(1);
    }

    servidor.on('error', async (error) => {
        if (error.code === 'EADDRINUSE') {
            console.error(`[BRIDGE-WEB] El puerto ${WEB_PORT} ya esta en uso. Cambia WEB_PORT en .env ` +
                    'o cierra el otro programa.');
        } else {
            console.error('[BRIDGE-WEB] Error del servidor HTTP:', error.message);
        }
        await cerrarPool();
        process.exit(1);
    });

    servidor.listen(WEB_PORT, () => {
        console.log(`[BRIDGE-WEB] Servidor web activo: http://localhost:${WEB_PORT}/  (sirve ${CARPETA_PUBLICA})`);
    });
}

async function apagarOrdenadamente(senal) {
    if (cerrando) {
        return;
    }
    cerrando = true;
    console.log(`\n[BRIDGE-WEB] Senal ${senal} recibida. Cerrando servidor...`);
    servidor.close();
    await cerrarPool();
    process.exit(0);
}

process.on('SIGINT', () => apagarOrdenadamente('SIGINT'));
process.on('SIGTERM', () => apagarOrdenadamente('SIGTERM'));

iniciarPuenteWeb();

module.exports = {
    servidor
};