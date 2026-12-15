/**
 * Puente 2: Node.js Database / Web Bridge (MySQL <-> WebSockets + HTTP)
 * - HU-01 (Tarea #3): verificacion de la conexion MySQL.
 * - HU-05 (Tarea #26): servidor HTTP con index.html como ruta por defecto (/).
 * - HU-05 (Tarea #18): portal + 8 paginas HTML estaticas servidas por el modulo http.
 * - HU-06 (Tarea #19): servidor WebSocket con suscripciones por canal y multiples usuarios.
 * - HU-07 (Tarea #35): conmutacion de salidas por WebSocket con confirmacion del estado.
 *
 * HTTP y WebSocket comparten el mismo puerto (WEB_PORT, 3000 por defecto):
 *     http://localhost:3000/   ->  paginas
 *     ws://localhost:3000      ->  datos en vivo y conmutacion
 */

const path = require('path');
const {probarConexion, cerrarPool} = require('../config/db');
const {conReintentos} = require('../config/reintentos');
const {crearServidorHttp, verificarPaginas} = require('./servidorHttp');
const {ServidorWebSocket} = require('./servidorWebSocket');

const WEB_PORT = Number(process.env.WEB_PORT) || 3000;
const PERIODO_WS_MS = Number(process.env.WS_POLL_MS) || 250;
const CARPETA_PUBLICA = path.join(__dirname, 'public');

const servidor = crearServidorHttp({carpetaPublica: CARPETA_PUBLICA});
const servidorWs = new ServidorWebSocket({servidorHttp: servidor, periodoMs: PERIODO_WS_MS});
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

    // Tarea #18: avisar si falta alguna de las paginas del portal
    const faltantes = await verificarPaginas(CARPETA_PUBLICA);
    if (faltantes.length > 0) {
        console.warn(`[BRIDGE-WEB][AVISO] Faltan paginas en public/: ${faltantes.join(', ')}`);
    } else {
        console.log('[BRIDGE-WEB] Portal y 8 paginas del laboratorio encontrados en public/.');
    }

    servidor.on('error', async (error) => {
        if (error.code === 'EADDRINUSE') {
            console.error(
                    `[BRIDGE-WEB] El puerto ${WEB_PORT} ya esta en uso. Cambia WEB_PORT en .env ` +
                    'o cierra el otro programa.'
                    );
        } else {
            console.error('[BRIDGE-WEB] Error del servidor HTTP:', error.message);
        }
        await cerrarPool();
        process.exit(1);
    });

    servidor.listen(WEB_PORT, () => {
        servidorWs.iniciar();
        console.log(
                `[BRIDGE-WEB] Servidor web activo: http://localhost:${WEB_PORT}/  (sirve ${CARPETA_PUBLICA})`
                );
        console.log(
                `[BRIDGE-WEB] WebSocket activo:     ws://localhost:${WEB_PORT}  (consulta MySQL cada ${PERIODO_WS_MS} ms)`
                );
    });
}

async function apagarOrdenadamente(senal) {
    if (cerrando) {
        return;
    }
    cerrando = true;
    console.log(`\n[BRIDGE-WEB] Senal ${senal} recibida. Cerrando servidor...`);
    const stats = servidorWs.getEstadisticas();
    await servidorWs.detener();
    servidor.close();
    console.log(
            `[BRIDGE-WEB] Resumen WS -> Conexiones atendidas: ${stats.conexiones} | ` +
            `Mensajes enviados: ${stats.mensajesEnviados} | Conmutaciones: ${stats.conmutaciones}`
            );
    await cerrarPool();
    process.exit(0);
}

process.on('SIGINT', () => apagarOrdenadamente('SIGINT'));
process.on('SIGTERM', () => apagarOrdenadamente('SIGTERM'));

// Una promesa rechazada sin manejar se registra en lugar de cerrar el servidor
process.on('unhandledRejection', (razon) => {
    console.error('[BRIDGE-WEB][ERROR NO MANEJADO]', razon && razon.message ? razon.message : razon);
});

iniciarPuenteWeb();

module.exports = {
    servidor,
    servidorWs
};